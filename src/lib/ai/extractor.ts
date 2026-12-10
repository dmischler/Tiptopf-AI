import {
  generateObject,
  NoObjectGeneratedError,
  type LanguageModel,
  type ModelMessage,
} from 'ai'
import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { z } from 'zod'

import {
  resolveAiBaseUrl,
  resolveAiModelId,
  resolveGeminiBaseUrl,
  resolveGeminiFallbackModelId,
  resolveGeminiModelId,
} from '@/lib/ai/client'
import { URL_EXTRACTION_PROMPT } from '@/lib/ai/prompts'
import {
  classifyProviderError,
  providerErrorMessage,
  type AiProvider,
} from '@/lib/ai/provider-errors'
import { aiRecipeSchema, toParsedRecipe, type AiRecipe } from '@/lib/ai/recipe-schema'
import { formatSafeError } from '@/lib/safe-error'
import type { ParsedRecipe } from '@/types'

type StructuredExtractionInput = {
  model: LanguageModel
  system?: string
  maxOutputTokens?: number
  temperature?: number
  providerOptions?: NonNullable<Parameters<typeof generateObject>[0]>['providerOptions']
} & ({ prompt: string; messages?: never } | { messages: ModelMessage[]; prompt?: never })

async function repairJsonFences({ text }: { text: string }): Promise<string | null> {
  let cleaned = text.trim()
  cleaned = cleaned.replace(/^```json\s*/i, '').replace(/```$/i, '').trim()
  cleaned = cleaned.replace(/^```\s*/i, '').replace(/```$/i, '').trim()
  if (!cleaned || cleaned === text.trim()) {
    return null
  }
  return cleaned
}

function logExtractionFailure(err: unknown) {
  if (NoObjectGeneratedError.isInstance(err)) {
    const text = err.text ?? ''
    console.error('AI extraction parse failed', {
      length: text.length,
      preview: text.slice(0, 200),
      finishReason: err.finishReason ?? null,
    })
    return
  }

  console.error('AI extraction failed:', formatSafeError(err))
}

export function isOpenCodeFreeTierRestriction(err: unknown): boolean {
  const message = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase()
  return (
    message.includes('free tier can only be used in opencode') ||
    message.includes('only be used in opencode')
  )
}

function mapProviderError(provider: AiProvider, err: unknown, parseFailureMessage: string): Error {
  if (NoObjectGeneratedError.isInstance(err) || err instanceof z.ZodError) {
    return new Error(parseFailureMessage)
  }

  const classified = classifyProviderError(provider, err)
  if (classified.kind === 'other') {
    return new Error(provider === 'opencode' ? 'AI-Extraktion fehlgeschlagen.' : 'Gemini-Extraktion fehlgeschlagen.')
  }
  return new Error(providerErrorMessage(classified))
}

function mapOpenCodeError(err: unknown): Error {
  return mapProviderError(
    'opencode',
    err,
    'Rezept konnte nicht aus der Seite erkannt werden. Bitte versuche eine andere URL.'
  )
}

function mapGeminiTextError(err: unknown): Error {
  return mapProviderError(
    'gemini',
    err,
    'Rezept konnte nicht aus der Seite erkannt werden. Bitte versuche eine andere URL.'
  )
}

export async function runStructuredExtraction(input: StructuredExtractionInput): Promise<AiRecipe> {
  const shared = {
    model: input.model,
    schema: aiRecipeSchema,
    system: input.system,
    maxOutputTokens: input.maxOutputTokens,
    temperature: input.temperature,
    providerOptions: input.providerOptions,
    experimental_repairText: repairJsonFences,
  }

  try {
    const result = input.messages
      ? await generateObject({
          ...shared,
          messages: input.messages,
        })
      : await generateObject({
          ...shared,
          prompt: input.prompt,
        })

    return result.object
  } catch (err) {
    logExtractionFailure(err)
    throw err
  }
}

export async function extractRecipeFromText(
  text: string,
  apiKey: string,
  baseUrl?: string,
  modelId?: string
): Promise<ParsedRecipe> {
  const content = text.trim()
  if (!content) {
    throw new Error('Auf der Seite wurde kein Rezeptinhalt gefunden.')
  }

  const resolvedBaseUrl = resolveAiBaseUrl(baseUrl)
  const resolvedModelId = resolveAiModelId(modelId)

  const provider = createOpenAICompatible({
    name: 'opencode',
    apiKey,
    baseURL: resolvedBaseUrl,
  })

  try {
    const parsed = await runStructuredExtraction({
      model: provider(resolvedModelId),
      system: URL_EXTRACTION_PROMPT,
      prompt: content,
    })
    return toParsedRecipe(parsed, 'url')
  } catch (err) {
    throw mapOpenCodeError(err)
  }
}

export async function extractRecipeFromTextWithGemini(
  text: string,
  apiKey: string,
  baseUrl?: string,
  modelId?: string,
  fallbackModelId?: string
): Promise<ParsedRecipe> {
  const content = text.trim()
  if (!content) {
    throw new Error('Auf der Seite wurde kein Rezeptinhalt gefunden.')
  }

  const sanitizedKey = apiKey.trim()
  if (!sanitizedKey) {
    throw new Error('Gemini API-Key fehlt. Bitte im Profil hinterlegen.')
  }

  const googleOptions: { apiKey: string; baseURL?: string } = { apiKey: sanitizedKey }
  const resolvedBaseUrl = resolveGeminiBaseUrl(baseUrl)
  if (resolvedBaseUrl) {
    googleOptions.baseURL = resolvedBaseUrl
  }

  const google = createGoogleGenerativeAI(googleOptions)
  const primaryModel = resolveGeminiModelId(modelId)
  const fallbackModel = resolveGeminiFallbackModelId(fallbackModelId)
  const modelsToTry = [primaryModel, ...(fallbackModel !== primaryModel ? [fallbackModel] : [])]

  let lastError: unknown
  for (const name of modelsToTry) {
    try {
      const parsed = await runStructuredExtraction({
        model: google(name),
        system: URL_EXTRACTION_PROMPT,
        prompt: content,
      })
      return toParsedRecipe(parsed, 'url')
    } catch (err) {
      lastError = err
      const classified = classifyProviderError('gemini', err)
      console.error(
        'Gemini URL extraction failed:',
        name,
        '(' + classified.kind + (classified.statusCode ? ' ' + classified.statusCode : '') + ')',
        formatSafeError(err)
      )
      if (classified.keyLevel) {
        break
      }
    }
  }

  throw mapGeminiTextError(lastError)
}
