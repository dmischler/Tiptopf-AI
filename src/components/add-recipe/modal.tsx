'use client'

import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Loader2 } from 'lucide-react'
import { toast } from 'sonner'

import {
  extractFromUrlAction,
  findRecipeImageAction,
} from '@/app/actions/extract-recipe'
import { discardScanJobAction, enqueueScanAction } from '@/app/actions/scan-queue'
import { saveRecipe } from '@/app/actions/add-recipe'
import { ImageUpload } from '@/components/add-recipe/image-upload'
import { ManualForm } from '@/components/add-recipe/manual-form'
import { RecipePreview, type EditableRecipePreview } from '@/components/add-recipe/preview'
import { StreamingProgress, type Stage } from '@/components/add-recipe/streaming-progress'
import { UrlInput } from '@/components/add-recipe/url-input'
import { parseRecipeFieldsForSave } from '@/components/recipe/recipe-fields'
import { ImageSelectionHost } from '@/components/recipe/image-picker'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { isCanonicalRecipeImageUrl } from '@/lib/recipe-image'
import type { ParsedRecipe, Recipe } from '@/types'

/** How long a single scan is awaited live before it just continues in the background. */
const LIVE_WAIT_MS = 60_000

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

type JobOutcome =
  | { kind: 'done'; recipe: ParsedRecipe }
  | { kind: 'failed'; error: string }
  | { kind: 'background'; message: string; isError: boolean }
  | { kind: 'cancelled' }

/** Client-side ceiling for one extraction (server attempts time out after 45 s each). */
const EXTRACT_CLIENT_TIMEOUT_MS = 100_000

class ExtractTimeoutError extends Error {
  constructor() {
    super('Zeitüberschreitung: Die Erkennung hat zu lange gedauert. Bitte versuche es erneut.')
    this.name = 'ExtractTimeoutError'
  }
}

function withClientTimeout<T>(promise: Promise<T>, ms = EXTRACT_CLIENT_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ExtractTimeoutError()), ms)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

function formatSeconds(ms: number) {
  return (ms / 1000).toFixed(1).replace('.', ',') + ' s'
}

type ModalPhase = 'input' | 'parsing' | 'preview' | 'saving'

type AddRecipeModalProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  onRecipeSaved?: (recipe: Recipe) => void
  initialUrl?: string
  initialMode?: 'image' | 'url' | 'manual'
  allTags?: string[]
  /** Open this scan draft straight in the review form. */
  draftId?: string | null
  /** A scan was queued, finished, saved or discarded: reload the drafts list. */
  onDraftsChanged?: () => void
}

type ExtractedRecipePayload = ParsedRecipe & {
  image_url?: string | null
  source_url?: string | null
  source_type: 'image' | 'url'
}

type ImageMeta = {
  creditName?: string
  creditUrl?: string
}

function buildEditableState(recipe: ExtractedRecipePayload): EditableRecipePreview {
  return {
    title: recipe.title,
    category: recipe.category,
    difficulty: recipe.difficulty,
    prepTime: recipe.prep_time,
    cookTime: recipe.cook_time,
    servings: recipe.servings,
    ingredientsText: recipe.ingredients.join('\n'),
    instructionsText: recipe.instructions,
    notes: '',
    tags: recipe.tags ?? [],
    imageUrl: recipe.image_url ?? null,
    sourceUrl: recipe.source_url ?? null,
    sourceType: recipe.source_type,
  }
}

export function AddRecipeModal({
  open,
  onOpenChange,
  onRecipeSaved,
  initialUrl,
  initialMode = 'image',
  allTags = [],
  draftId = null,
  onDraftsChanged,
}: AddRecipeModalProps) {
  const router = useRouter()
  const extractGenRef = useRef(0)
  const [activeTab, setActiveTab] = useState<'image' | 'url' | 'manual'>(initialMode)
  const [phase, setPhase] = useState<ModalPhase>('input')
  const [progressStage, setProgressStage] = useState<Stage>('fetching')
  const [streamText, setStreamText] = useState('')
  const [urlInput, setUrlInput] = useState('')
  const [extractedRecipe, setExtractedRecipe] = useState<ExtractedRecipePayload | null>(null)
  const [previewState, setPreviewState] = useState<EditableRecipePreview | null>(null)
  const [replacementImageFile, setReplacementImageFile] = useState<File | null>(null)
  const [imageMeta, setImageMeta] = useState<ImageMeta | null>(null)
  const [isManualSaving, setIsManualSaving] = useState(false)
  /** The scan job behind the recipe in the preview (a draft until it is saved). */
  const [activeJobId, setActiveJobId] = useState<string | null>(null)

  useEffect(() => {
    if (!open || !draftId) {
      return
    }
    const gen = ++extractGenRef.current
    setPhase('parsing')
    setProgressStage('structuring')
    setStreamText('Entwurf wird geladen...')
    void (async () => {
      try {
        const res = await fetch('/api/scan-queue/' + draftId, { cache: 'no-store' })
        if (!res.ok) throw new Error('Dieser Entwurf existiert nicht mehr.')
        const data = (await res.json()) as { job: { status: string; result: ParsedRecipe | null } }
        if (data.job.status !== 'done' || !data.job.result) {
          throw new Error('Dieser Entwurf ist noch nicht fertig.')
        }
        const base: ExtractedRecipePayload = { ...data.job.result, source_type: 'image' }
        const withImage = await runAutoImageFallback(base, gen)
        if (gen !== extractGenRef.current) return
        setExtractedRecipe(withImage)
        setPreviewState(buildEditableState(withImage))
        setActiveJobId(draftId)
        setProgressStage('complete')
        setPhase('preview')
      } catch (error) {
        if (gen !== extractGenRef.current) return
        toast.error(error instanceof Error ? error.message : 'Entwurf konnte nicht geladen werden.')
        onOpenChange(false)
        onDraftsChanged?.()
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, draftId])

  useEffect(() => {
    if (!open) {
      return
    }

    setActiveTab(initialMode)
    if (initialUrl) {
      setUrlInput(initialUrl)
      toast.success('URL aus der Zwischenablage erkannt', { duration: 2000 })
    }
  }, [open, initialUrl, initialMode])

  function resetState() {
    extractGenRef.current += 1
    setPhase('input')
    setProgressStage('fetching')
    setStreamText('')
    setUrlInput('')
    setExtractedRecipe(null)
    setPreviewState(null)
    setReplacementImageFile(null)
    setImageMeta(null)
    setIsManualSaving(false)
    setActiveJobId(null)
  }

  /** Polls the queued job until it is done, fails, or is better left to the background. */
  async function waitForJob(jobId: string, gen: number): Promise<JobOutcome> {
    const startedAt = Date.now()
    let first = true
    for (;;) {
      await sleep(first ? 700 : 1000)
      first = false
      if (gen !== extractGenRef.current) return { kind: 'cancelled' }

      type Poll = {
        job: { status: string; result: ParsedRecipe | null; last_error: string | null; next_attempt_at: string | null }
        paused: { reason: string } | null
      }
      let data: Poll | null = null
      let missing = false
      try {
        const res = await fetch('/api/scan-queue/' + jobId, { cache: 'no-store' })
        if (res.status === 404) missing = true
        else if (res.ok) data = (await res.json()) as Poll
      } catch {
        // network hiccup: keep polling
      }
      if (gen !== extractGenRef.current) return { kind: 'cancelled' }
      if (missing) return { kind: 'failed', error: 'Der Scan wurde auf dem Server nicht gefunden.' }

      if (data) {
        const { job, paused } = data
        if (job.status === 'done' && job.result) return { kind: 'done', recipe: job.result }
        if (job.status === 'failed') {
          return { kind: 'failed', error: job.last_error ?? 'Extrahieren vom Bild fehlgeschlagen.' }
        }
        if (paused) {
          return { kind: 'background', message: paused.reason, isError: true }
        }
        if (job.status === 'queued' && job.next_attempt_at) {
          return {
            kind: 'background',
            message:
              'Das Gemini-Kontingent ist gerade knapp. Der Scan wird im Hintergrund weiter versucht und erscheint unter «Entwürfe».',
            isError: false,
          }
        }
      }
      if (Date.now() - startedAt > LIVE_WAIT_MS) {
        return {
          kind: 'background',
          message: 'Der Scan dauert länger und läuft im Hintergrund weiter. Du findest ihn unter «Entwürfe».',
          isError: false,
        }
      }
    }
  }

  function continueInBackground() {
    extractGenRef.current += 1
    setPhase('input')
    setProgressStage('fetching')
    toast.success('Der Scan läuft im Hintergrund weiter. Du findest ihn unter «Entwürfe».')
    onDraftsChanged?.()
  }

  async function handleEnqueueMany(images: string[]) {
    let queued = 0
    let lastError: string | null = null
    for (const image of images) {
      const result = await enqueueScanAction(image)
      if (result.ok) queued++
      else {
        lastError = result.error
        break
      }
    }
    if (queued > 0) {
      toast.success(
        queued === 1
          ? '1 Foto in der Warteschlange. Es erscheint unter «Entwürfe».'
          : queued + ' Fotos in der Warteschlange. Sie erscheinen unter «Entwürfe».'
      )
    }
    if (lastError) toast.error(lastError)
    onDraftsChanged?.()
    if (queued > 0) {
      onOpenChange(false)
      resetState()
    }
  }

  async function handleDiscardDraft() {
    const id = activeJobId
    if (!id) return
    try {
      await discardScanJobAction(id)
      toast.success('Entwurf verworfen.')
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Entwurf konnte nicht verworfen werden.')
      return
    }
    onOpenChange(false)
    resetState()
    onDraftsChanged?.()
  }

  async function handleExtractFromUrl() {
    const url = urlInput.trim()
    if (!url) {
      toast.error('Bitte zuerst eine URL eingeben.')
      return
    }

    if (!/^https?:\/\//i.test(url)) {
      toast.error('URL muss mit http:// oder https:// beginnen.')
      return
    }

    const gen = ++extractGenRef.current
    setPhase('parsing')
    setProgressStage('fetching')
    setStreamText('Seite wird geladen...')

    try {
      const startedAt = performance.now()
      const result = await withClientTimeout(extractFromUrlAction(url))
      if (gen !== extractGenRef.current) return

      if (!result.ok) {
        setProgressStage('error')
        toast.error(result.error)
        setPhase('input')
        return
      }

      setProgressStage('structuring')
      setStreamText('Felder werden strukturiert...')

      const withImage = await runAutoImageFallback(result.recipe, gen)
      if (gen !== extractGenRef.current) return

      setExtractedRecipe(withImage)
      setPreviewState(buildEditableState(withImage))
      setProgressStage('complete')
      setPhase('preview')
      toast.success('Rezept erkannt in ' + formatSeconds(performance.now() - startedAt))
    } catch (error) {
      if (gen !== extractGenRef.current) return
      const message = error instanceof Error ? error.message : 'Extrahieren von der URL fehlgeschlagen.'
      setProgressStage('error')
      toast.error(message)
      setPhase('input')
    }
  }

  async function handleExtractFromImage(imageBase64: string) {
    const gen = ++extractGenRef.current
    setPhase('parsing')
    setProgressStage('parsing')
    setStreamText('Rezeptbild wird hochgeladen...')

    try {
      const startedAt = performance.now()
      const enqueued = await enqueueScanAction(imageBase64)
      if (gen !== extractGenRef.current) return

      if (!enqueued.ok) {
        setProgressStage('error')
        toast.error(enqueued.error)
        setPhase('input')
        return
      }

      onDraftsChanged?.()
      setStreamText('Rezeptbild wird analysiert...')
      const outcome = await waitForJob(enqueued.jobId, gen)
      if (outcome.kind === 'cancelled' || gen !== extractGenRef.current) return

      if (outcome.kind === 'failed') {
        // A scan that failed right away is not worth keeping around.
        await discardScanJobAction(enqueued.jobId).catch(() => undefined)
        onDraftsChanged?.()
        setProgressStage('error')
        toast.error(outcome.error)
        setPhase('input')
        return
      }

      if (outcome.kind === 'background') {
        if (outcome.isError) toast.error(outcome.message)
        else toast.message(outcome.message)
        onDraftsChanged?.()
        setPhase('input')
        return
      }

      setProgressStage('structuring')
      setStreamText('Zutaten und Anleitung werden strukturiert...')

      const withImage = await runAutoImageFallback({ ...outcome.recipe, source_type: 'image' }, gen)
      if (gen !== extractGenRef.current) return

      setExtractedRecipe(withImage)
      setPreviewState(buildEditableState(withImage))
      setActiveJobId(enqueued.jobId)
      setProgressStage('complete')
      setPhase('preview')
      onDraftsChanged?.()
      toast.success('Rezept erkannt in ' + formatSeconds(performance.now() - startedAt))
    } catch (error) {
      if (gen !== extractGenRef.current) return
      const message = error instanceof Error ? error.message : 'Extrahieren vom Bild fehlgeschlagen.'
      setProgressStage('error')
      toast.error(message)
      setPhase('input')
    }
  }

  async function runAutoImageFallback(recipe: ExtractedRecipePayload, gen: number) {
    if (recipe.image_url) {
      return recipe
    }

    if (gen !== extractGenRef.current) {
      return recipe
    }

    try {
      setProgressStage('finding_image')
      setStreamText('Kein Quellbild. Passende Fotos werden gesucht...')

      const resolved = await findRecipeImageAction({
        title: recipe.title,
        category: recipe.category,
        ingredients: recipe.ingredients,
      })

      if (gen !== extractGenRef.current) {
        return recipe
      }

      if (!resolved?.imageUrl) {
        return recipe
      }

      setImageMeta({
        creditName: resolved.creditName,
        creditUrl: resolved.creditUrl,
      })

      return {
        ...recipe,
        image_url: resolved.imageUrl,
      }
    } catch {
      return recipe
    }
  }

  async function handleSave() {
    if (!extractedRecipe || !previewState) {
      toast.error('Kein Rezept zum Speichern.')
      return
    }

    let parsed: ReturnType<typeof parseRecipeFieldsForSave>
    try {
      parsed = parseRecipeFieldsForSave(previewState)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Ungültiger Zahlenwert.'
      toast.error(message)
      return
    }

    setPhase('saving')

    try {
      const previewUrl = replacementImageFile ? null : parsed.imageUrl
      const isRemote = Boolean(previewUrl && /^https?:\/\//i.test(previewUrl))
      const canonicalImageUrl = previewUrl && isCanonicalRecipeImageUrl(previewUrl) ? previewUrl.split(/[?#]/)[0] : null
      const intendedImage = Boolean(replacementImageFile || isRemote || canonicalImageUrl)

      const saved = await saveRecipe(
        {
          title: parsed.title,
          ingredients: parsed.ingredients,
          instructions: parsed.instructions,
          prepTime: parsed.prepTime,
          cookTime: parsed.cookTime,
          servings: parsed.servings,
          category: parsed.category,
          difficulty: parsed.difficulty,
          imageUrl: canonicalImageUrl,
          remoteImageUrl: isRemote ? previewUrl : null,
          sourceUrl: previewState.sourceUrl,
          sourceType: previewState.sourceType,
          tags: parsed.tags,
          notes: parsed.notes,
          draftId: activeJobId ?? undefined,
        },
        replacementImageFile
      )

      onRecipeSaved?.(saved as Recipe)
      onDraftsChanged?.()

      if (intendedImage && !saved.image_url) {
        toast.error('Rezept gespeichert, Bild konnte nicht geladen werden.')
      } else {
        toast.success('Rezept gespeichert.')
      }
      onOpenChange(false)
      resetState()
      router.push(`/library/${saved.id}`)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Rezept konnte nicht gespeichert werden.'
      toast.error(message)
      setPhase('preview')
    }
  }

  async function handleSaveManual(
    recipe: import('@/components/add-recipe/manual-form').ManualRecipeInput,
    imageFile: File | null
  ) {
    setIsManualSaving(true)

    try {
      const isRemote = Boolean(recipe.imageUrl && /^https?:\/\//i.test(recipe.imageUrl))
      const intendedImage = Boolean(imageFile || isRemote)

      const saved = await saveRecipe(
        {
          title: recipe.title,
          ingredients: recipe.ingredients,
          instructions: recipe.instructions,
          prepTime: recipe.prepTime,
          cookTime: recipe.cookTime,
          servings: recipe.servings,
          category: recipe.category,
          difficulty: recipe.difficulty,
          imageUrl: null,
          remoteImageUrl: isRemote ? recipe.imageUrl : null,
          sourceUrl: null,
          sourceType: 'manual',
          tags: recipe.tags,
          notes: recipe.notes,
        },
        imageFile
      )

      onRecipeSaved?.(saved as Recipe)

      if (intendedImage && !saved.image_url) {
        toast.error('Rezept gespeichert, Bild konnte nicht geladen werden.')
      } else {
        toast.success('Rezept gespeichert.')
      }
      onOpenChange(false)
      resetState()
      router.push(`/library/${saved.id}`)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Rezept konnte nicht gespeichert werden.'
      toast.error(message)
    } finally {
      setIsManualSaving(false)
    }
  }

  return (
    <ImageSelectionHost>
      <Dialog
        open={open}
        onOpenChange={(nextOpen) => {
          onOpenChange(nextOpen)
          if (!nextOpen) {
            resetState()
          }
        }}
      >
        <DialogContent className="w-full p-0 nav-top:max-w-4xl">
          <DialogHeader className="border-b border-border/70 px-5 pb-4 pt-5 pr-12 sm:px-6 sm:pt-6">
            <DialogTitle>{draftId || activeJobId ? 'Entwurf prüfen' : 'Rezept hinzufügen'}</DialogTitle>
            <DialogDescription>
              Foto aufnehmen oder URL einfügen. Die KI strukturiert das Rezept.
            </DialogDescription>
          </DialogHeader>

          <div className="max-h-[min(calc(92svh-7.5rem),calc(1000px-7.5rem))] space-y-4 overflow-y-auto px-5 pb-5 pt-4 sm:px-6 sm:pb-6 nav-top:max-h-[calc(100vh-10rem)]">
            {phase === 'input' && (
              <Tabs value={activeTab} onValueChange={(value) => setActiveTab(value as 'image' | 'url' | 'manual')}>
                <TabsList className="grid w-full grid-cols-3 rounded-xl bg-muted/60 p-1">
                  <TabsTrigger value="image">Bild</TabsTrigger>
                  <TabsTrigger value="url">URL</TabsTrigger>
                  <TabsTrigger value="manual">Manuell</TabsTrigger>
                </TabsList>

                <TabsContent value="image" className="pt-4">
                  <ImageUpload
                    onSelect={handleExtractFromImage}
                    onSelectMany={handleEnqueueMany}
                    onError={(message) => toast.error(message)}
                  />
                </TabsContent>

                <TabsContent value="url" className="pt-4">
                  <UrlInput value={urlInput} onValueChange={setUrlInput} onExtract={handleExtractFromUrl} />
                </TabsContent>

                <TabsContent value="manual" className="pt-4">
                  <ManualForm
                    onSave={handleSaveManual}
                    onCancel={() => {
                      onOpenChange(false)
                      resetState()
                    }}
                    isSaving={isManualSaving}
                    allTags={allTags}
                  />
                </TabsContent>
              </Tabs>
            )}

            {phase === 'parsing' && (
              <StreamingProgress
                stage={progressStage}
                streamText={streamText}
                onBackground={activeTab === 'image' && !draftId ? continueInBackground : undefined}
              />
            )}

            {phase === 'preview' && extractedRecipe && previewState && (
              <RecipePreview
                parsedRecipe={extractedRecipe}
                value={previewState}
                disabled={false}
                imageCreditName={imageMeta?.creditName ?? null}
                imageCreditUrl={imageMeta?.creditUrl ?? null}
                allTags={allTags}
                onChange={setPreviewState}
                onSave={handleSave}
                onCancel={() => {
                  resetState()
                  onOpenChange(false)
                }}
                onImageFileChange={setReplacementImageFile}
                draft={
                  activeJobId
                    ? { photoUrl: '/api/scan-queue/' + activeJobId + '/image', onDiscard: () => void handleDiscardDraft() }
                    : undefined
                }
              />
            )}

            {phase === 'saving' && (
              <div className="flex items-center justify-center gap-2 rounded-xl border border-border bg-muted/40 p-8 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
                Rezept wird gespeichert...
              </div>
            )}

            {phase !== 'saving' && phase !== 'preview' && activeTab !== 'manual' && (
              <div className="flex justify-end">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    onOpenChange(false)
                    resetState()
                  }}
                >
                  Abbrechen
                </Button>
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </ImageSelectionHost>
  )
}
