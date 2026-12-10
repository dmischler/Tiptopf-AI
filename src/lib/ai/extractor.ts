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
} from '@/lib/ai/client'
import { maxOutputTokensForModel, thinkingConfigForModel } from '@/lib/ai/models'
import { GeminiRaceError, raceGeminiModels } from '@/lib/ai/gemini-race'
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
  abortSignal?: AbortSignal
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
  return (await runStructuredExtractionWithUsage(input)).recipe
}

export async function runStructuredExtractionWithUsage(
  input: StructuredExtractionInput
): Promise<{ recipe: AiRecipe; inputTokens: number | null; outputTokens: number | null }> {
  const shared = {
    model: input.model,
    schema: aiRecipeSchema,
    system: input.system,
    maxOutputTokens: input.maxOutputTokens,
    temperature: input.temperature,
    // Gemini 3.1 flash-lite models cut the JSON off after a few items when a
    // response schema is sent. Ask for JSON in the prompt only; the zod schema
    // below still validates the answer. Ignored by non-Google providers.
    providerOptions: {
      ...input.providerOptions,
      google: { ...(input.providerOptions?.google ?? {}), structuredOutputs: false },
    },
    experimental_repairText: repairJsonFences,
    abortSignal: input.abortSignal,
    // Do not burn SDK retries on one model; the hedged race moves on instead.
    maxRetries: 0,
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

    return {
      recipe: result.object,
      inputTokens: result.usage?.inputTokens ?? null,
      outputTokens: result.usage?.outputTokens ?? null,
    }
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
  modelId?: string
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

  try {
    const win = await raceGeminiModels(
      'AI URL extraction',
      modelId,
      async (name, signal) => {
        const thinkingConfig = thinkingConfigForModel(name)
        const out = await runStructuredExtractionWithUsage({
          model: google(name),
          system: URL_EXTRACTION_PROMPT,
          prompt: content,
          abortSignal: signal,
          maxOutputTokens: maxOutputTokensForModel(name),
          providerOptions: thinkingConfig ? { google: { thinkingConfig } } : undefined,
        })
        return out
      }
    )
    console.log(
      'AI URL extraction - tokens in ' + (win.result.inputTokens ?? '?') + ' / out ' + (win.result.outputTokens ?? '?')
    )
    return toParsedRecipe(win.result.recipe, 'url')
  } catch (err) {
    if (err instanceof GeminiRaceError && err.failures.length > 0) {
      throw mapGeminiTextError(err.failures[err.failures.length - 1].error)
    }
    throw mapGeminiTextError(err)
  }
}
