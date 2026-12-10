import { APICallError } from 'ai'

export const MINUTE_MS = 60_000
/** Backoff steps for the whole queue after consecutive transient failures. */
export const BACKOFF_MS = [1, 2, 5, 15, 30, 60].map((m) => m * MINUTE_MS)
/** A job that is still not done after this long is given up. */
export const JOB_DEADLINE_MS = 24 * 60 * MINUTE_MS
/** Hard cap for a Retry-After / retryDelay hint from Google. */
export const MAX_RETRY_AFTER_MS = 6 * 60 * MINUTE_MS

/** streak = number of consecutive transient failures so far (>= 1). */
export function backoffForStreak(streak: number): number {
  const index = Math.min(Math.max(streak, 1), BACKOFF_MS.length) - 1
  return BACKOFF_MS[index]
}

/** The wait before the next attempt: our backoff, but never earlier than Google asked. */
export function nextDelayMs(streak: number, retryAfterMs?: number | null): number {
  const base = backoffForStreak(streak)
  if (retryAfterMs && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.min(Math.max(base, Math.ceil(retryAfterMs)), MAX_RETRY_AFTER_MS)
  }
  return base
}

function secondsToMs(value: string): number | null {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 1000) : null
}

/**
 * Reads a wait hint out of an error: the Retry-After header, the
 * "retryDelay": "34s" detail of Google's 429 body, or "Please retry in 12.3s".
 */
export function parseRetryDelayMs(err: unknown): number | null {
  const texts: string[] = []
  if (APICallError.isInstance(err)) {
    const headers = err.responseHeaders
    const header = headers?.['retry-after'] ?? headers?.['Retry-After']
    if (header) {
      const asSeconds = secondsToMs(header)
      if (asSeconds !== null) return asSeconds
      const asDate = Date.parse(header)
      if (!Number.isNaN(asDate)) return Math.max(0, asDate - Date.now())
    }
    if (err.responseBody) texts.push(err.responseBody)
  }
  texts.push(err instanceof Error ? err.message : String(err))
  for (const text of texts) {
    const detail = text.match(/"retryDelay"\s*:\s*"([0-9.]+)s"/i)
    if (detail) return secondsToMs(detail[1])
    const inline = text.match(/retry in ([0-9.]+)\s*s/i)
    if (inline) return secondsToMs(inline[1])
  }
  return null
}

export type ScanFailureCategory =
  /** Quota, rate limit, overload, network: try again later, same job. */
  | 'transient'
  /** Key refused / model gone: stop the whole queue until the settings change. */
  | 'pause'
  /** The answer could not be parsed: try once more, then give up on this job. */
  | 'parse'
  /** Content filter or bad input: give up on this job. */
  | 'permanent'

export type ScanFailure = {
  category: ScanFailureCategory
  message: string
  retryAfterMs: number | null
  pauseKind?: 'access_denied' | 'invalid_key' | 'missing_key' | 'model_unavailable'
}
