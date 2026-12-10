import { describe, expect, it } from 'vitest'

import {
  AllModelsFailedError,
  ModelHealth,
  cooldownForFailure,
  raceModels,
} from '@/lib/ai/model-race'

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(t)
      reject(signal.reason ?? new Error('aborted'))
    })
  })

const overloaded = Object.assign(new Error('This model is currently experiencing high demand.'), {
  statusCode: 503,
})

describe('raceModels (hedged fallback)', () => {
  it('starts the next model after the hedge delay when the first hangs; first good answer wins', async () => {
    const aborted: string[] = []
    const t0 = Date.now()
    const win = await raceModels(
      ['slow', 'fast'],
      async (m, signal) => {
        signal.addEventListener('abort', () => aborted.push(m))
        if (m === 'slow') {
          await sleep(5_000, signal)
          return 'slow-result'
        }
        await sleep(20, signal)
        return 'fast-result'
      },
      { hedgeAfterMs: 50, attemptTimeoutMs: 10_000 }
    )
    expect(win.modelId).toBe('fast')
    expect(win.started).toEqual(['slow', 'fast'])
    expect(win.slow).toEqual(['slow'])
    expect(aborted).toEqual(['slow'])
    expect(Date.now() - t0).toBeLessThan(1_000)
  })

  it('hands over immediately on a fast failure', async () => {
    const t0 = Date.now()
    const win = await raceModels(
      ['a', 'b', 'c'],
      async (m) => {
        if (m === 'a') throw overloaded
        if (m === 'b') throw new Error('models/b is no longer available to new users')
        return m
      },
      { hedgeAfterMs: 5_000, attemptTimeoutMs: 10_000 }
    )
    expect(win.modelId).toBe('c')
    expect(win.failures.length).toBe(2)
    expect(Date.now() - t0).toBeLessThan(1_000)
  })

  it('does not start extra models when the first answers before the hedge delay', async () => {
    const started: string[] = []
    const win = await raceModels(
      ['a', 'b'],
      async (m, signal) => {
        started.push(m)
        await sleep(10, signal)
        return m
      },
      { hedgeAfterMs: 200, attemptTimeoutMs: 1_000 }
    )
    expect(win.modelId).toBe('a')
    expect(started).toEqual(['a'])
  })

  it('rejects with all failures and applies the per-attempt timeout', async () => {
    let caught: unknown
    try {
      await raceModels(
        ['a', 'b'],
        async (m, signal) => {
          if (m === 'a') throw overloaded
          await sleep(10_000, signal)
          return m
        },
        { hedgeAfterMs: 5_000, attemptTimeoutMs: 50 }
      )
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(AllModelsFailedError)
    const failures = (caught as AllModelsFailedError).failures
    expect(failures.length).toBe(2)
    expect(failures[1].timedOut).toBe(true)
  })
})

describe('ModelHealth cooldowns', () => {
  it('moves cooling-down models to the back of the line until the cooldown ends', () => {
    let now = 1_000
    const health = new ModelHealth(() => now)
    health.markUnhealthy('gemini-3.5-flash', 60_000)
    expect(health.order(['gemini-3.5-flash', 'gemini-3.5-flash-lite'])).toEqual([
      'gemini-3.5-flash-lite',
      'gemini-3.5-flash',
    ])
    now += 60_001
    expect(health.order(['gemini-3.5-flash', 'gemini-3.5-flash-lite'])).toEqual([
      'gemini-3.5-flash',
      'gemini-3.5-flash-lite',
    ])
  })

  it('cools down overload, timeout, rate limit and no-longer-available; not other errors', () => {
    const f = (error: unknown, timedOut = false) => ({ modelId: 'm', error, ms: 1, timedOut })
    expect(cooldownForFailure(f(overloaded))).toBe(3 * 60_000)
    expect(cooldownForFailure(f(new Error('x'), true))).toBe(3 * 60_000)
    expect(cooldownForFailure(f(Object.assign(new Error('quota'), { statusCode: 429 })))).toBe(2 * 60_000)
    expect(
      cooldownForFailure(
        f(Object.assign(new Error('This model models/gemini-2.5-flash-lite is no longer available to new users.'), { statusCode: 404 }))
      )
    ).toBe(24 * 60 * 60_000)
    expect(cooldownForFailure(f(new Error('Invalid JSON response')))).toBe(0)
  })
})
