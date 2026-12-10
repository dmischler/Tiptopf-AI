import { APICallError } from 'ai'
import { describe, expect, it } from 'vitest'

import { buildGeminiModelChain } from '@/lib/ai/client'
import {
  DEFAULT_GEMINI_MODEL_ID,
  SELECTABLE_GEMINI_MODELS,
  buildModelFallbackList,
  maxOutputTokensForModel,
  resolveGeminiModelId,
  thinkingConfigForModel,
} from '@/lib/ai/models'
import { classifyProviderError } from '@/lib/ai/provider-errors'

const FULL_CHAIN = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.1-flash-lite-preview',
  'gemini-3-flash-preview',
  'gemini-3.5-flash',
]

function apiError(statusCode: number, message: string) {
  return new APICallError({
    message,
    url: 'https://generativelanguage.googleapis.com/v1beta/models/x:generateContent',
    requestBodyValues: {},
    statusCode,
  })
}

describe('model selection (mirrors InflaBasket v0.8.1)', () => {
  it('offers the four selectable models with the default first', () => {
    expect(SELECTABLE_GEMINI_MODELS.map((m) => m.label)).toEqual([
      'Gemini 3.5 Flash Lite',
      'Gemini 3.1 Flash Lite',
      'Gemini 3.5 Flash',
      'Gemini 4 Hydrogen',
    ])
    expect(DEFAULT_GEMINI_MODEL_ID).toBe('gemini-3.5-flash-lite')
  })

  it('uses the default fallback order when nothing is chosen', () => {
    expect(buildModelFallbackList()).toEqual(FULL_CHAIN)
    expect(buildGeminiModelChain()).toEqual(FULL_CHAIN)
  })

  it('puts the chosen model first and keeps the rest in order without duplicates', () => {
    expect(buildGeminiModelChain('gemini-3.5-flash')).toEqual([
      'gemini-3.5-flash',
      'gemini-3.5-flash-lite',
      'gemini-3.1-flash-lite',
      'gemini-3.1-flash-lite-preview',
      'gemini-3-flash-preview',
    ])
    expect(buildGeminiModelChain('gemini-4-hydrogen')[0]).toBe('gemini-4-hydrogen')
    expect(buildGeminiModelChain('gemini-4-hydrogen')).toHaveLength(6)
  })

  it('skips a saved retired 2.5 id at runtime and uses the default instead', () => {
    expect(resolveGeminiModelId('gemini-2.5-flash-lite')).toBe(DEFAULT_GEMINI_MODEL_ID)
    expect(resolveGeminiModelId('gemini-2.5-flash')).toBe(DEFAULT_GEMINI_MODEL_ID)
    expect(buildGeminiModelChain('gemini-2.5-flash-lite')).toEqual(FULL_CHAIN)
    expect(resolveGeminiModelId('some-unknown-model')).toBe(DEFAULT_GEMINI_MODEL_ID)
    expect(resolveGeminiModelId(null)).toBe(DEFAULT_GEMINI_MODEL_ID)
  })

  it('tunes thinking and output tokens per model family', () => {
    expect(thinkingConfigForModel('gemini-3.5-flash-lite')).toEqual({ thinkingLevel: 'minimal' })
    expect(thinkingConfigForModel('gemini-4-hydrogen')).toEqual({ thinkingLevel: 'low' })
    expect(thinkingConfigForModel('gemini-2.5-flash')).toEqual({ thinkingBudget: 0 })
    expect(maxOutputTokensForModel('gemini-3.1-flash-lite')).toBe(8192)
  })
})

describe('404 no longer available', () => {
  it('is classified as model_unavailable and not key-level', () => {
    const err = apiError(
      404,
      'This model models/gemini-2.5-flash-lite is no longer available to new users. Please update your code to use models/gemini-3.5-flash-lite for the latest features and improvements.'
    )
    const c = classifyProviderError('gemini', err)
    expect(c.kind).toBe('model_unavailable')
    expect(c.keyLevel).toBe(false)
  })
})
