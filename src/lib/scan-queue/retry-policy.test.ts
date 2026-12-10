import { APICallError } from 'ai'
import { describe, expect, it } from 'vitest'

import {
  BACKOFF_MS,
  JOB_DEADLINE_MS,
  MAX_RETRY_AFTER_MS,
  MINUTE_MS,
  backoffForStreak,
  nextDelayMs,
  parseRetryDelayMs,
} from '@/lib/scan-queue/retry-policy'

function apiError(opts: { status: number; body?: string; headers?: Record<string, string>; message?: string }) {
  return new APICallError({
    message: opts.message ?? 'error',
    url: 'https://generativelanguage.googleapis.com/v1beta/models/x:generateContent',
    requestBodyValues: {},
    statusCode: opts.status,
    responseBody: opts.body,
    responseHeaders: opts.headers,
  })
}

describe('backoff', () => {
  it('steps 1, 2, 5, 15, 30, 60 minutes and then stays at 60', () => {
    expect(BACKOFF_MS.map((ms) => ms / MINUTE_MS)).toEqual([1, 2, 5, 15, 30, 60])
    expect([1, 2, 3, 4, 5, 6, 7, 20].map((n) => backoffForStreak(n) / MINUTE_MS)).toEqual([1, 2, 5, 15, 30, 60, 60, 60])
  })

  it('never waits less than Google asked, and caps absurd hints', () => {
    expect(nextDelayMs(1, 10 * 60_000)).toBe(10 * 60_000)
    expect(nextDelayMs(3, 30_000)).toBe(5 * MINUTE_MS)
    expect(nextDelayMs(1, 999 * 60 * MINUTE_MS)).toBe(MAX_RETRY_AFTER_MS)
    expect(nextDelayMs(2, null)).toBe(2 * MINUTE_MS)
  })

  it('gives a job 24 hours', () => {
    expect(JOB_DEADLINE_MS).toBe(24 * 60 * MINUTE_MS)
  })
})

describe('parseRetryDelayMs', () => {
  it('reads the Retry-After header (seconds)', () => {
    expect(parseRetryDelayMs(apiError({ status: 429, headers: { 'retry-after': '42' } }))).toBe(42_000)
  })

  it('reads retryDelay from the Google 429 body', () => {
    const body = JSON.stringify({
      error: { code: 429, status: 'RESOURCE_EXHAUSTED', details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '34s' }] },
    })
    expect(parseRetryDelayMs(apiError({ status: 429, body }))).toBe(34_000)
  })

  it('reads "Please retry in 12.5s" from the message', () => {
    expect(parseRetryDelayMs(new Error('Quota exceeded. Please retry in 12.5s.'))).toBe(12_500)
  })

  it('returns null when there is no hint', () => {
    expect(parseRetryDelayMs(new Error('boom'))).toBeNull()
  })
})
