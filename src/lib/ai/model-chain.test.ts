import { APICallError } from 'ai'
import { beforeEach, describe, expect, it, vi } from 'vitest'

function apiError(statusCode: number, message: string) {
  return new APICallError({
    message,
    url: 'https://generativelanguage.googleapis.com/v1beta/models/x:generateContent',
    requestBodyValues: {},
    statusCode,
  })
}

describe('buildGeminiModelChain', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  it('uses current defaults: gemini-3.5-flash-lite then gemini-3.1-flash-lite-preview', async () => {
    const c = await import('@/lib/ai/client')
    expect(c.DEFAULT_GEMINI_MODEL_ID).toBe('gemini-3.5-flash-lite')
    expect(c.DEFAULT_GEMINI_FALLBACK_MODEL_ID).toBe('gemini-3.1-flash-lite-preview')
    expect(c.buildGeminiModelChain()).toEqual(['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite-preview'])
  })

  it('skips a saved retired model without changing settings', async () => {
    const c = await import('@/lib/ai/client')
    expect(c.buildGeminiModelChain('gemini-2.5-flash-lite', 'gemini-3.1-flash-lite-preview')).toEqual([
      'gemini-3.5-flash-lite',
      'gemini-3.1-flash-lite-preview',
    ])
    expect(c.buildGeminiModelChain('models/gemini-2.5-flash', 'gemini-2.0-flash')).toEqual([
      'gemini-3.5-flash-lite',
      'gemini-3.1-flash-lite-preview',
    ])
  })

  it('keeps a custom configured model first', async () => {
    const c = await import('@/lib/ai/client')
    expect(c.buildGeminiModelChain('gemini-3.8-flash', 'gemini-3.1-flash-lite-preview')).toEqual([
      'gemini-3.8-flash',
      'gemini-3.1-flash-lite-preview',
      'gemini-3.5-flash-lite',
    ])
  })

  it('skips models that returned 404 earlier in this process', async () => {
    const c = await import('@/lib/ai/client')
    c.markGeminiModelUnavailable('gemini-3.5-flash-lite')
    expect(c.buildGeminiModelChain()).toEqual(['gemini-3.1-flash-lite-preview'])
  })
})

describe('404 no longer available', () => {
  it('is classified as model_unavailable and not key-level', async () => {
    const { classifyProviderError } = await import('@/lib/ai/provider-errors')
    const err = apiError(
      404,
      'This model models/gemini-2.5-flash-lite is no longer available to new users. Please update your code to use models/gemini-3.5-flash-lite for the latest features and improvements.'
    )
    const c = classifyProviderError('gemini', err)
    expect(c.kind).toBe('model_unavailable')
    expect(c.keyLevel).toBe(false)
  })
})
