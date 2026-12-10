import { APICallError } from 'ai'
import { describe, expect, it } from 'vitest'

import { classifyProviderError, providerErrorMessage } from '@/lib/ai/provider-errors'

function apiError(statusCode: number, message: string, responseBody?: string) {
  return new APICallError({
    message,
    url: 'https://generativelanguage.googleapis.com/v1beta/models/x:generateContent',
    requestBodyValues: {},
    statusCode,
    responseBody,
  })
}

describe('classifyProviderError', () => {
  it('detects Google 403 "Permission denied on the service." as access denied', () => {
    const err = apiError(
      403,
      'Permission denied on the service.',
      '{"error":{"code":403,"message":"Permission denied on the service.","status":"PERMISSION_DENIED"}}'
    )
    const c = classifyProviderError('gemini', err)
    expect(c.kind).toBe('access_denied')
    expect(c.keyLevel).toBe(true)
    const msg = providerErrorMessage(c)
    expect(msg).toContain('Google verweigert den Zugriff')
    expect(msg).toContain('AI Studio')
    expect(msg).toContain('neuen Google-Projekt')
    expect(msg).not.toContain('ungültig')
  })

  it('treats an invalid Gemini key (400 API_KEY_INVALID) as invalid key', () => {
    const err = apiError(400, 'API key not valid. Please pass a valid API key.', '{"error":{"status":"INVALID_ARGUMENT","details":[{"reason":"API_KEY_INVALID"}]}}')
    expect(classifyProviderError('gemini', err).kind).toBe('invalid_key')
  })

  it('treats an expired OpenCode key as invalid key', () => {
    const err = apiError(401, 'This API key has expired.', '{"error":{"code":"api_key_expired"}}')
    const c = classifyProviderError('opencode', err)
    expect(c.kind).toBe('invalid_key')
    expect(providerErrorMessage(c)).toContain('ungültig oder abgelaufen')
  })

  it('detects quota errors', () => {
    const err = apiError(429, 'You exceeded your current quota', '{"error":{"status":"RESOURCE_EXHAUSTED"}}')
    const c = classifyProviderError('gemini', err)
    expect(c.kind).toBe('quota')
    expect(c.keyLevel).toBe(false)
  })

  it('detects unavailable models', () => {
    const err = apiError(404, 'models/gemini-2.0-flash is not found for API version v1beta')
    expect(classifyProviderError('gemini', err).kind).toBe('model_unavailable')
  })

  it('keeps the OpenCode free-tier restriction message', () => {
    const c = classifyProviderError('opencode', new Error("OpenCode's free tier can only be used in OpenCode"))
    expect(c.kind).toBe('opencode_free_tier')
    expect(providerErrorMessage(c)).toContain('OpenCode Free-Tier')
  })

  it('falls back to other for unknown errors', () => {
    expect(classifyProviderError('gemini', new Error('socket hang up')).kind).toBe('other')
  })
})
