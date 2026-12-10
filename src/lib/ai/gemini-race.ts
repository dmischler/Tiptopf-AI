import {
  AllModelsFailedError,
  ModelHealth,
  cooldownForFailure,
  raceModels,
  type RaceFailure,
} from '@/lib/ai/model-race'
import { buildGeminiModelChain } from '@/lib/ai/client'
import { classifyProviderError } from '@/lib/ai/provider-errors'

/** Start the next model when nothing has answered after this long. */
export const HEDGE_AFTER_MS = 12_000
/** Abort a single model attempt after this long. */
export const ATTEMPT_TIMEOUT_MS = 45_000
/** A model that was still running when a later model won is skipped this long. */
const SLOW_MODEL_COOLDOWN_MS = 3 * 60_000

const geminiHealth = new ModelHealth()

/** For tests. */
export function resetGeminiHealth() {
  geminiHealth.clear()
}

export type GeminiRaceOutcome<T> = {
  modelId: string
  result: T
  ms: number
  started: string[]
}

export class GeminiRaceError extends Error {
  readonly failures: RaceFailure[]
  /** Set when the key/project itself is refused; trying more models cannot help. */
  readonly keyLevel: boolean
  constructor(failures: RaceFailure[], keyLevel: boolean) {
    super(failures.map((f) => f.modelId + ': ' + (f.timedOut ? 'timed out' : messageOf(f.error))).join(' | '))
    this.name = 'GeminiRaceError'
    this.failures = failures
    this.keyLevel = keyLevel
  }
}

function messageOf(err: unknown) {
  return err instanceof Error ? err.message : String(err)
}

function logFailure(label: string, f: RaceFailure) {
  const cooldown = cooldownForFailure(f)
  if (cooldown > 0) geminiHealth.markUnhealthy(f.modelId, cooldown)
  const classified = classifyProviderError('gemini', f.error)
  console.error(
    label + ' - Gemini model failed: ' + f.modelId + ' after ' + f.ms + ' ms' +
      ' (' + (f.timedOut ? 'timeout' : classified.kind) + ')' +
      (cooldown > 0 ? ' - skipping it for ' + Math.round(cooldown / 60_000) + ' min' : ''),
    '-',
    f.timedOut ? '' : messageOf(f.error).slice(0, 300)
  )
}

/**
 * Hedged Gemini fallback (same logic as InflaBasket v0.8.0): start the first
 * model, start the next one if nothing answered after HEDGE_AFTER_MS, hand over
 * at once on a fast failure, and let the first good answer win. Models that
 * failed with overload, timeout, rate limit or not-found are moved to the back
 * of the line for 2-60 minutes.
 */
export async function raceGeminiModels<T>(
  label: string,
  primaryModelId: string | undefined,
  fallbackModelId: string | undefined,
  run: (modelId: string, signal: AbortSignal) => Promise<T>
): Promise<GeminiRaceOutcome<T>> {
  const chain = buildGeminiModelChain(primaryModelId, fallbackModelId)
  const models = geminiHealth.order(chain)
  const t0 = Date.now()
  console.log(label + ' - Gemini model order:', models.join(', '))

  try {
    const win = await raceModels(models, run, {
      hedgeAfterMs: HEDGE_AFTER_MS,
      attemptTimeoutMs: ATTEMPT_TIMEOUT_MS,
    })
    for (const f of win.failures) logFailure(label, f)
    geminiHealth.markHealthy(win.modelId)
    for (const m of win.slow) {
      geminiHealth.markUnhealthy(m, SLOW_MODEL_COOLDOWN_MS)
      console.warn(label + ' - ' + m + ' was too slow; skipping it for a few minutes')
    }
    console.log(
      label + ' - model: ' + win.modelId + ' success in ' + win.ms + ' ms' +
        (win.started.length > 1 ? ' (started: ' + win.started.join(', ') + ')' : '')
    )
    return { modelId: win.modelId, result: win.result, ms: win.ms, started: win.started }
  } catch (err) {
    const failures = err instanceof AllModelsFailedError ? err.failures : []
    for (const f of failures) logFailure(label, f)
    const keyLevel = failures.some((f) => classifyProviderError('gemini', f.error).keyLevel)
    console.error(label + ' - all Gemini models failed after ' + (Date.now() - t0) + ' ms')
    throw new GeminiRaceError(failures, keyLevel)
  }
}
