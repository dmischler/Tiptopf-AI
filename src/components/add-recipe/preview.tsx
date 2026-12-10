'use client'

import { ImagePicker } from '@/components/recipe/image-picker'
import { RecipeFields, type RecipeFieldsValue } from '@/components/recipe/recipe-fields'
import { Button } from '@/components/ui/button'
import type { ParsedRecipe } from '@/types'

export type EditableRecipePreview = RecipeFieldsValue & {
  sourceUrl: string | null
  sourceType: 'image' | 'url'
}

type RecipePreviewProps = {
  parsedRecipe: ParsedRecipe
  value: EditableRecipePreview
  disabled?: boolean
  imageCreditName?: string | null
  imageCreditUrl?: string | null
  allTags?: string[]
  onChange: (next: EditableRecipePreview) => void
  onSave: () => Promise<void> | void
  onCancel: () => void
  onImageFileChange?: (file: File | null) => void
  /** Set when this recipe is a scan draft: it stays in "Entwürfe" until saved or discarded. */
  draft?: { photoUrl: string; onDiscard: () => void }
}

export function RecipePreview({
  parsedRecipe,
  value,
  disabled,
  imageCreditName,
  imageCreditUrl,
  allTags = [],
  onChange,
  onSave,
  onCancel,
  onImageFileChange,
  draft,
}: RecipePreviewProps) {
  function update(patch: Partial<RecipeFieldsValue>) {
    onChange({
      ...value,
      ...patch,
    })
  }

  return (
    <div className="space-y-5">
      {parsedRecipe.untranslated ? (
        <div
          role="status"
          className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-100"
        >
          {parsedRecipe.extractionNote ?? 'Nicht übersetzt — API-Key im Profil fehlt.'}
        </div>
      ) : null}

      {draft ? (
        <div
          role="status"
          data-testid="draft-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-primary/40 bg-primary/10 px-4 py-3 text-sm text-foreground"
        >
          <span>
            <strong>Entwurf.</strong> Noch nicht in der Bibliothek. Prüfe und ändere die Angaben, dann speichern.
          </span>
          <a
            href={draft.photoUrl}
            target="_blank"
            rel="noreferrer"
            className="text-xs underline underline-offset-2"
          >
            Originalfoto ansehen
          </a>
        </div>
      ) : null}

      <ImagePicker
        title={value.title}
        category={value.category}
        imageUrl={value.imageUrl}
        disabled={disabled}
        creditName={imageCreditName}
        creditUrl={imageCreditUrl}
        onImageUrlChange={(imageUrl) => update({ imageUrl })}
        onFileChange={onImageFileChange}
      />

      <RecipeFields
        value={value}
        onChange={update}
        allTags={allTags}
        disabled={disabled}
        showNotes={false}
      />

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
        <span>Quelle: {value.sourceType}</span>
        {value.sourceUrl ? (
          <a href={value.sourceUrl} target="_blank" rel="noreferrer" className="underline underline-offset-2">
            Quell-URL öffnen
          </a>
        ) : null}
      </div>

      <div className="flex flex-wrap justify-end gap-2">
        {draft ? (
          <Button type="button" variant="ghost" onClick={draft.onDiscard} disabled={disabled}>
            Entwurf verwerfen
          </Button>
        ) : null}
        <Button type="button" variant="outline" onClick={onCancel} disabled={disabled}>
          {draft ? 'Später' : 'Verwerfen'}
        </Button>
        <Button type="button" onClick={() => void onSave()} disabled={disabled || !value.title.trim()}>
          {draft ? 'Definitiv speichern' : 'In Bibliothek speichern'}
        </Button>
      </div>
    </div>
  )
}
