import { createGoogleGenerativeAI, type GoogleLanguageModelOptions } from '@ai-sdk/google'
import { NoObjectGeneratedError, type LanguageModel } from 'ai'
import { z } from 'zod'

import { resolveGeminiBaseUrl } from '@/lib/ai/client'
import { runStructuredExtractionWithUsage } from '@/lib/ai/extractor'
import { maxOutputTokensForModel, thinkingConfigForModel } from '@/lib/ai/models'
import { GeminiRaceError, raceGeminiModels } from '@/lib/ai/gemini-race'
import { classifyProviderError, providerErrorMessage } from '@/lib/ai/provider-errors'
import { parseRetryDelayMs, type ScanFailureCategory } from '@/lib/scan-queue/retry-policy'
import { IMAGE_EXTRACTION_PROMPT } from '@/lib/ai/prompts'
import { toParsedRecipe } from '@/lib/ai/recipe-schema'
import { formatSafeError } from '@/lib/safe-error'
import type { ParsedRecipe } from '@/types'

const ALLOWED_IMAGE_DATA_URL_TYPES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp'])

function parseDataUrl(dataUrl: string): { mimeType: string; bytes: Uint8Array } | null {
  const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/)
  if (!match) return null
  const mimeType = match[1]?.trim().toLowerCase() || ''
  if (!ALLOWED_IMAGE_DATA_URL_TYPES.has(mimeType)) {
    return null
  }
  return {
    mimeType: mimeType === 'image/jpg' ? 'image/jpeg' : mimeType,
    bytes: Buffer.from(match[2], 'base64'),
  }
}


/**
 * An image extraction failure with a German message and a category the scan
 * queue acts on: transient (retry later), pause (key/model refused), parse
 * (unreadable answer) or permanent (blocked or invalid input).
 */
export class ImageScanError extends Error {
  readonly category: ScanFailureCategory
  readonly retryAfterMs: number | null
  readonly pauseKind?: 'access_denied' | 'invalid_key' | 'missing_key' | 'model_unavailable'
  constructor(
    message: string,
    category: ScanFailureCategory,
    opts: {
      retryAfterMs?: number | null
      pauseKind?: 'access_denied' | 'invalid_key' | 'missing_key' | 'model_unavailable'
    } = {}
  ) {
    super(message)
    this.name = 'ImageScanError'
    this.category = category
    this.retryAfterMs = opts.retryAfterMs ?? null
    this.pauseKind = opts.pauseKind
  }
}

function thinkingOptions(modelId: string) {
  const thinkingConfig = thinkingConfigForModel(modelId)
  return thinkingConfig ? { thinkingConfig } : {}
}

function mapSafetyFilterError(err: unknown): Error | null {
  const message = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase()
  const finishReason = NoObjectGeneratedError.isInstance(err) ? err.finishReason : undefined
  if (
    finishReason === 'content-filter' ||
    message.includes('safety') ||
    message.includes('content-filter') ||
    message.includes('blocked by')
  ) {
    return new Error(
      'Das Bild wurde von der Google-Sicherheitsfilterung blockiert. Bitte versuche ein anderes Foto.'
    )
  }
  return null
}

async function runImageExtraction(
  imageDataUrl: string,
  model: LanguageModel,
  abortSignal: AbortSignal | undefined,
  modelId: string
) {
  const parsedImage = parseDataUrl(imageDataUrl)
  if (!parsedImage) {
    throw new ImageScanError('Ungültiges Bildformat.', 'permanent')
  }

  return runStructuredExtractionWithUsage({
    model,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: IMAGE_EXTRACTION_PROMPT,
          },
          {
            type: 'image',
            image: parsedImage.bytes,
            mediaType: parsedImage.mimeType,
          },
        ],
      },
    ],
    providerOptions: {
      google: {
        ...thinkingOptions(modelId),
        safetySettings: [
          { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
          { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' },
          { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_NONE' },
          { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' },
        ],
      } satisfies GoogleLanguageModelOptions,
    },
    // Thinking models spend output tokens on reasoning; leave room for the JSON.
    maxOutputTokens: maxOutputTokensForModel(modelId),
    temperature: 0.2,
    abortSignal,
  })
}

export async function extractRecipeFromImage(
  imageDataUrl: string,
  geminiApiKey: string,
  geminiBaseUrl?: string,
  geminiModelId?: string
): Promise<ParsedRecipe> {
  const sanitizedKey = geminiApiKey.trim()
  if (!sanitizedKey) {
    throw new ImageScanError('Gemini API-Key fehlt. Bitte im Profil hinterlegen.', 'pause', { pauseKind: 'missing_key' })
  }

  const googleOptions: { apiKey: string; baseURL?: string } = { apiKey: sanitizedKey }

  // Only set custom baseURL if user explicitly configured one (to use the exact same
  // API access point as inflabasket-web when no custom endpoint is desired)
  if (geminiBaseUrl && geminiBaseUrl.trim()) {
    const resolvedBaseUrl = resolveGeminiBaseUrl(geminiBaseUrl)
    if (resolvedBaseUrl) {
      googleOptions.baseURL = resolvedBaseUrl
    }
  }

  const google = createGoogleGenerativeAI(googleOptions)
  const imageBytes = Math.floor((imageDataUrl.length * 3) / 4)

  try {
    const win = await raceGeminiModels(
      'AI image extraction',
      geminiModelId,
      (modelName, signal) => runImageExtraction(imageDataUrl, google(modelName), signal, modelName)
    )
    console.log(
      'AI image extraction - ' + Math.round(imageBytes / 1024) + ' KB image, tokens in ' +
        (win.result.inputTokens ?? '?') + ' / out ' + (win.result.outputTokens ?? '?')
    )
    return {
      ...toParsedRecipe(win.result.recipe, 'image'),
      image_url: null,
    }
  } catch (err) {
    if (!(err instanceof GeminiRaceError)) {
      throw err
    }
    const failures = err.failures
    for (const f of failures) {
      const safetyError = mapSafetyFilterError(f.error)
      if (safetyError) {
        throw new ImageScanError(safetyError.message, 'permanent')
      }
    }

    const classified = failures.map((f) => classifyProviderError('gemini', f.error))
    const refused = classified.find((c) => c.kind === 'access_denied' || c.kind === 'invalid_key')
    if (refused) {
      throw new ImageScanError(providerErrorMessage(refused), 'pause', {
        pauseKind: refused.kind === 'invalid_key' ? 'invalid_key' : 'access_denied',
      })
    }
    if (failures.length > 0 && classified.every((c) => c.kind === 'model_unavailable')) {
      throw new ImageScanError(providerErrorMessage(classified[0]), 'pause', { pauseKind: 'model_unavailable' })
    }

    const last = failures[failures.length - 1]
    const lastError = last?.error
    const unreadable = failures.some(
      (f) => f.error instanceof z.ZodError || NoObjectGeneratedError.isInstance(f.error)
    )
    const retryHints = failures
      .map((f) => parseRetryDelayMs(f.error))
      .filter((n): n is number => typeof n === 'number')
    const retryAfterMs = retryHints.length > 0 ? Math.min(...retryHints) : null

    if (unreadable && (lastError instanceof z.ZodError || NoObjectGeneratedError.isInstance(lastError))) {
      throw new ImageScanError(
        'Rezept konnte nicht vollständig erkannt werden. Bitte versuche es mit einem anderen Foto.',
        'parse'
      )
    }
    if (classified.some((c) => c.kind === 'quota')) {
      throw new ImageScanError(providerErrorMessage({ ...classified.find((c) => c.kind === 'quota')! }), 'transient', {
        retryAfterMs,
      })
    }
    const lastModel = last?.modelId
    const modelHint = lastModel ? ' (letzter Versuch: ' + lastModel + ')' : ''
    throw new ImageScanError(
      'Keine Antwort von Gemini erhalten' + modelHint + '. Überprüfe API-Key und Modell-Einstellungen im Profil (z. B. gemini-3.5-flash-lite).',
      'transient',
      { retryAfterMs }
    )
  }
}
