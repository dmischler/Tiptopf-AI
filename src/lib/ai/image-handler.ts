import { createGoogleGenerativeAI, type GoogleLanguageModelOptions } from '@ai-sdk/google'
import { NoObjectGeneratedError, type LanguageModel } from 'ai'
import { z } from 'zod'

import {
  resolveGeminiBaseUrl,
  resolveGeminiFallbackModelId,
  resolveGeminiModelId,
} from '@/lib/ai/client'
import { runStructuredExtraction } from '@/lib/ai/extractor'
import {
  classifyProviderError,
  providerErrorMessage,
  type ClassifiedProviderError,
} from '@/lib/ai/provider-errors'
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

async function runImageExtraction(imageDataUrl: string, model: LanguageModel) {
  const parsedImage = parseDataUrl(imageDataUrl)
  if (!parsedImage) {
    throw new Error('Ungültiges Bildformat.')
  }

  return runStructuredExtraction({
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
        safetySettings: [
          { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
          { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' },
          { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_NONE' },
          { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' },
        ],
      } satisfies GoogleLanguageModelOptions,
    },
    maxOutputTokens: 2000,
    temperature: 0.2,
  })
}

export async function extractRecipeFromImage(
  imageDataUrl: string,
  geminiApiKey: string,
  geminiBaseUrl?: string,
  geminiModelId?: string,
  geminiFallbackModelId?: string
): Promise<ParsedRecipe> {
  const sanitizedKey = geminiApiKey.trim()
  if (!sanitizedKey) {
    throw new Error('Gemini API-Key fehlt. Bitte im Profil hinterlegen.')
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
  const primaryModel = resolveGeminiModelId(geminiModelId)
  const fallbackModel = resolveGeminiFallbackModelId(geminiFallbackModelId)

  // Last-resort if the user's primary and fallback Gemini IDs are unavailable (retired/renamed).
  // gemini-2.0-flash was shut down on 2026-06-01; gemini-3.5-flash-lite is its current stable replacement.
  const hardcodedFallbacks = ['gemini-3.5-flash-lite']

  const modelsToTry = [
    primaryModel,
    ...(fallbackModel !== primaryModel ? [fallbackModel] : []),
    ...hardcodedFallbacks.filter((modelName) => modelName !== primaryModel && modelName !== fallbackModel),
  ]

  let lastAttemptedModel = primaryModel
  let lastError: unknown
  let lastClassified: ClassifiedProviderError | null = null

  for (const modelName of modelsToTry) {
    lastAttemptedModel = modelName
    try {
      const parsed = await runImageExtraction(imageDataUrl, google(modelName))
      return {
        ...toParsedRecipe(parsed, 'image'),
        image_url: null,
      }
    } catch (err) {
      const safetyError = mapSafetyFilterError(err)
      if (safetyError) {
        throw safetyError
      }
      lastError = err
      lastClassified = classifyProviderError('gemini', err)
      console.error(
        'AI image extraction - Gemini model failed:',
        modelName,
        '(' + lastClassified.kind + (lastClassified.statusCode ? ' ' + lastClassified.statusCode : '') + ')',
        formatSafeError(err)
      )
      if (lastClassified.keyLevel) {
        // The key/project itself is refused; other models with the same key fail the same way.
        break
      }
    }
  }

  if (lastError instanceof z.ZodError || NoObjectGeneratedError.isInstance(lastError)) {
    throw new Error(
      'Rezept konnte nicht vollständig erkannt werden. Bitte versuche es mit einem anderen Foto.'
    )
  }

  if (
    lastClassified &&
    ['access_denied', 'invalid_key', 'quota', 'model_unavailable'].includes(lastClassified.kind)
  ) {
    throw new Error(providerErrorMessage(lastClassified))
  }

  const modelHint = lastAttemptedModel ? ' (letzter Versuch: ' + lastAttemptedModel + ')' : ''
  throw new Error(
    'Keine Antwort von Gemini erhalten' + modelHint + '. Überprüfe API-Key und Modell-Einstellungen im Profil (z. B. gemini-3.5-flash-lite).'
  )
}
