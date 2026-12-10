import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

import { extractRecipeFromImage, ImageScanError } from '@/lib/ai/image-handler'
import { getSettings } from '@/lib/local/store'
import { nextDelayMs, type ScanFailure } from '@/lib/scan-queue/retry-policy'
import {
  getScanQueueDir,
  logTransition,
  mutateQueue,
  readJobImage,
  readQueue,
  recoverQueue,
} from '@/lib/scan-queue/store'
import type { ScanJob, ScanQueuePause } from '@/lib/scan-queue/types'
import { formatSafeError } from '@/lib/safe-error'
import type { ParsedRecipe } from '@/types'

/** Poll interval while idle or paused (also how soon a changed key is noticed). */
export const IDLE_POLL_MS = 15_000
const PARSE_RETRY_MS = 60_000
const MAX_SOFT_FAILURES = 2

export type WorkerDeps = {
  now: () => number
  /** Fingerprint of the saved Gemini key, or null when none is saved. */
  keyFingerprint: () => Promise<string | null>
  /** Runs one extraction attempt for this job's photo. Throws ImageScanError / Error. */
  extract: (job: ScanJob) => Promise<ParsedRecipe>
}

export type TickResult = {
  /** A job was attempted in this tick. */
  ran: boolean
  /** Milliseconds until something may be due (null = nothing planned). */
  nextWakeMs: number | null
}

export function fingerprintKey(key: string | null | undefined): string | null {
  const trimmed = key?.trim()
  if (!trimmed) return null
  return createHash('sha256').update(trimmed, 'utf8').digest('hex').slice(0, 12)
}

function isImageScanError(err: unknown): err is ImageScanError {
  // Duck-typed: the class can exist twice when the server bundles modules separately.
  return (
    err instanceof Error &&
    err.name === 'ImageScanError' &&
    typeof (err as { category?: unknown }).category === 'string'
  )
}

function failureFrom(err: unknown): ScanFailure {
  if (isImageScanError(err)) {
    return {
      category: err.category,
      message: err.message,
      retryAfterMs: err.retryAfterMs ?? null,
      pauseKind: err.pauseKind,
    }
  }
  // Unknown errors (network, disk, bug): try again later rather than lose the photo.
  return {
    category: 'transient',
    message: err instanceof Error && err.message ? err.message : 'Unbekannter Fehler beim Scannen.',
    retryAfterMs: null,
  }
}

function isoAt(ms: number) {
  return new Date(ms).toISOString()
}

/**
 * One scheduling step: resume a pause when the key changed, then run the oldest
 * due job. All state lives in the persisted queue, so a restart loses nothing.
 */
export async function processNextJob(deps: WorkerDeps): Promise<TickResult> {
  const now = deps.now()
  const fingerprint = await deps.keyFingerprint()
  let queue = await readQueue()

  if (queue.paused) {
    if (fingerprint && fingerprint !== queue.paused.key_fingerprint) {
      await mutateQueue((q) => {
        q.paused = null
        q.cooldown_until = null
        q.fail_streak = 0
      })
      console.log('[scan-queue] key changed; queue resumed')
      queue = await readQueue()
    } else {
      return { ran: false, nextWakeMs: IDLE_POLL_MS }
    }
  }

  const waiting = queue.jobs.filter((j) => j.status === 'queued')
  if (waiting.length === 0) return { ran: false, nextWakeMs: null }

  // Give up on jobs that have waited past their deadline.
  const expired = waiting.filter((j) => Date.parse(j.deadline_at) <= now)
  if (expired.length > 0) {
    await mutateQueue((q) => {
      for (const job of q.jobs) {
        if (job.status === 'queued' && Date.parse(job.deadline_at) <= now) {
          job.status = 'failed'
          job.finished_at = isoAt(now)
          job.next_attempt_at = null
          job.last_error =
            'Nach 24 Stunden aufgegeben' + (job.last_error ? ': ' + job.last_error : '. Bitte das Foto erneut hinzufügen oder den Scan erneut versuchen.')
          job.updated_at = isoAt(now)
          logTransition(job, 'queued -> failed (24 h deadline)')
        }
      }
    })
    queue = await readQueue()
  }

  const cooldownUntil = queue.cooldown_until ? Date.parse(queue.cooldown_until) : 0
  if (cooldownUntil > now) {
    return { ran: false, nextWakeMs: cooldownUntil - now }
  }

  const due = queue.jobs
    .filter((j) => j.status === 'queued')
    .filter((j) => !j.next_attempt_at || Date.parse(j.next_attempt_at) <= now)
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))[0]

  if (!due) {
    const times = queue.jobs
      .filter((j) => j.status === 'queued' && j.next_attempt_at)
      .map((j) => Date.parse(j.next_attempt_at as string))
    return { ran: false, nextWakeMs: times.length ? Math.max(0, Math.min(...times) - now) : null }
  }

  if (!fingerprint) {
    await pauseQueue({
      kind: 'missing_key',
      reason: 'Gemini API-Key fehlt. Bitte im Profil hinterlegen, dann geht es automatisch weiter.',
      key_fingerprint: null,
    })
    return { ran: false, nextWakeMs: IDLE_POLL_MS }
  }

  const started = await mutateQueue((q) => {
    const job = q.jobs.find((j) => j.id === due.id)
    if (!job || job.status !== 'queued') return null
    job.status = 'processing'
    job.attempts += 1
    job.updated_at = isoAt(now)
    logTransition(job, 'queued -> processing (attempt ' + job.attempts + ')')
    return { ...job }
  })
  if (!started) return { ran: false, nextWakeMs: 0 }

  const t0 = deps.now()
  try {
    const recipe = await deps.extract(started)
    await mutateQueue((q) => {
      const job = q.jobs.find((j) => j.id === started.id)
      if (!job) return // discarded while it was being read
      job.status = 'done'
      job.result = recipe
      job.last_error = null
      job.next_attempt_at = null
      job.finished_at = isoAt(deps.now())
      job.updated_at = job.finished_at
      q.fail_streak = 0
      q.cooldown_until = null
      logTransition(job, 'processing -> done in ' + (deps.now() - t0) + ' ms')
    })
  } catch (err) {
    const failure = failureFrom(err)
    console.error('[scan-queue] job ' + started.id.slice(0, 8) + ' attempt failed (' + failure.category + '):', formatSafeError(err).slice(0, 300))
    await mutateQueue((q) => {
      const job = q.jobs.find((j) => j.id === started.id)
      const finishedAt = deps.now()
      if (!job) return // discarded meanwhile
      job.last_error = failure.message
      job.updated_at = isoAt(finishedAt)

      if (failure.category === 'pause') {
        // The key or model setting is the problem; do not burn this job's attempts.
        job.status = 'queued'
        job.attempts = Math.max(0, job.attempts - 1)
        q.paused = {
          since: isoAt(finishedAt),
          reason: failure.message,
          kind: failure.pauseKind ?? 'access_denied',
          key_fingerprint: fingerprint,
        }
        logTransition(job, 'processing -> queued; QUEUE PAUSED (' + (failure.pauseKind ?? 'access_denied') + ')')
        return
      }

      if (failure.category === 'permanent') {
        job.status = 'failed'
        job.finished_at = isoAt(finishedAt)
        logTransition(job, 'processing -> failed (' + failure.message + ')')
        return
      }

      if (failure.category === 'parse') {
        job.soft_failures += 1
        if (job.soft_failures >= MAX_SOFT_FAILURES) {
          job.status = 'failed'
          job.finished_at = isoAt(finishedAt)
          logTransition(job, 'processing -> failed (unreadable answer twice)')
        } else {
          job.status = 'queued'
          job.next_attempt_at = isoAt(finishedAt + PARSE_RETRY_MS)
          logTransition(job, 'processing -> queued (unreadable answer, retry in 60 s)')
        }
        return
      }

      // transient: quota, rate limit, overload, network
      q.fail_streak += 1
      const delay = nextDelayMs(q.fail_streak, failure.retryAfterMs)
      const at = finishedAt + delay
      if (at >= Date.parse(job.deadline_at)) {
        job.status = 'failed'
        job.finished_at = isoAt(finishedAt)
        job.next_attempt_at = null
        job.last_error = 'Nach 24 Stunden aufgegeben: ' + failure.message
        logTransition(job, 'processing -> failed (24 h limit reached)')
        return
      }
      job.status = 'queued'
      job.next_attempt_at = isoAt(at)
      q.cooldown_until = isoAt(at)
      logTransition(job, 'processing -> queued; next attempt in ' + Math.round(delay / 1000) + ' s (failure ' + q.fail_streak + ')')
    })
  }

  return { ran: true, nextWakeMs: 0 }
}

async function pauseQueue(info: Pick<ScanQueuePause, 'kind' | 'reason' | 'key_fingerprint'>) {
  await mutateQueue((q) => {
    if (q.paused) return
    q.paused = { since: new Date().toISOString(), ...info }
    console.warn('[scan-queue] QUEUE PAUSED (' + info.kind + '): ' + info.reason)
  })
}

// --- real wiring -----------------------------------------------------------

/** Test hook (only with SCAN_QUEUE_TEST_HOOKS=1): the next N attempts fail like Google's 429. */
async function maybeSimulateQuota(): Promise<void> {
  if (process.env.SCAN_QUEUE_TEST_HOOKS !== '1') return
  const file = path.join(getScanQueueDir(), 'test-fail-next')
  let remaining = 0
  try {
    remaining = Number((await fs.readFile(file, 'utf8')).trim())
  } catch {
    return
  }
  if (!Number.isFinite(remaining) || remaining <= 0) return
  await fs.writeFile(file, String(remaining - 1))
  throw new ImageScanError(
    'Gemini-Kontingent erschöpft (Test-Simulation).',
    'transient',
    { retryAfterMs: 20_000 }
  )
}

export const realDeps: WorkerDeps = {
  now: () => Date.now(),
  keyFingerprint: async () => fingerprintKey((await getSettings()).gemini_api_key),
  extract: async (job) => {
    await maybeSimulateQuota()
    const settings = await getSettings()
    if (!settings.gemini_api_key) {
      throw new ImageScanError('Gemini API-Key fehlt. Bitte im Profil hinterlegen.', 'pause', {
        pauseKind: 'missing_key',
      })
    }
    const bytes = await readJobImage(job).catch(() => null)
    if (!bytes) {
      throw new ImageScanError('Das Foto zu diesem Scan fehlt auf dem Server.', 'permanent')
    }
    const dataUrl = 'data:' + job.image_mime + ';base64,' + bytes.toString('base64')
    return extractRecipeFromImage(
      dataUrl,
      settings.gemini_api_key,
      settings.gemini_base_url ?? undefined,
      settings.gemini_model_id ?? undefined
    )
  },
}

type WorkerState = {
  started: boolean
  wake: (() => void) | null
}
const STATE_KEY = Symbol.for('tiptopf.scanQueue.worker')

function workerState(): WorkerState {
  const g = globalThis as unknown as Record<symbol, WorkerState | undefined>
  let state = g[STATE_KEY]
  if (!state) {
    state = { started: false, wake: null }
    g[STATE_KEY] = state
  }
  return state
}

/** Makes the worker look at the queue now (after enqueue / retry / resume). */
export function wakeScanWorker() {
  const state = workerState()
  state.wake?.()
}

function sleepInterruptible(ms: number): Promise<void> {
  const state = workerState()
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      state.wake = null
      resolve()
    }
    state.wake = done
  })
}

/**
 * Starts the single background worker of this process (idempotent). Called
 * from instrumentation.ts at server start and again when a scan is enqueued.
 */
export function startScanWorker(deps: WorkerDeps = realDeps): boolean {
  const state = workerState()
  if (state.started) return false
  state.started = true

  void (async () => {
    try {
      const r = await recoverQueue()
      console.log('[scan-queue] worker started; recovered ' + r.recovered + ' job(s), purged ' + r.purged + ' item(s)')
    } catch (err) {
      console.error('[scan-queue] recovery failed:', formatSafeError(err))
    }
    for (;;) {
      let wait = IDLE_POLL_MS
      try {
        const tick = await processNextJob(deps)
        wait = tick.ran ? 0 : tick.nextWakeMs === null ? 30_000 : Math.min(Math.max(tick.nextWakeMs, 250), 30_000)
      } catch (err) {
        console.error('[scan-queue] worker tick failed:', formatSafeError(err))
        wait = IDLE_POLL_MS
      }
      if (wait > 0) await sleepInterruptible(wait)
    }
  })()
  return true
}
