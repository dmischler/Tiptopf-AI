import type { ParsedRecipe } from '@/types'

export type ScanJobStatus = 'queued' | 'processing' | 'done' | 'failed'

export type ScanJob = {
  id: string
  created_at: string
  updated_at: string
  status: ScanJobStatus
  /** Extraction attempts started for this job (also counts retries). */
  attempts: number
  /** Parse failures (unreadable answer) - the job is given up after two. */
  soft_failures: number
  /** Earliest time the next attempt may start (ISO), while queued after a failed attempt. */
  next_attempt_at: string | null
  /** The job is given up (failed) when it is still not done after this time. */
  deadline_at: string
  last_error: string | null
  image_file: string
  image_mime: string
  image_bytes: number
  result: ParsedRecipe | null
  finished_at: string | null
}

export type ScanQueuePause = {
  since: string
  /** Why the queue stands still, in German, shown in the UI. */
  reason: string
  kind: 'access_denied' | 'invalid_key' | 'missing_key' | 'model_unavailable'
  /** Fingerprint of the key that was refused; a different key resumes the queue. */
  key_fingerprint: string | null
}

export type ScanQueueFile = {
  schema_version: 1
  jobs: ScanJob[]
  paused: ScanQueuePause | null
  /** No job is started before this time (quota / overload backoff for the whole queue). */
  cooldown_until: string | null
  /** Consecutive transient failures; drives the backoff step. */
  fail_streak: number
}

/** What the browser gets: no file names, no paths. */
export type ScanJobView = {
  id: string
  created_at: string
  status: ScanJobStatus
  attempts: number
  next_attempt_at: string | null
  deadline_at: string
  last_error: string | null
  title: string | null
  result: ParsedRecipe | null
}

export type ScanQueueSummary = {
  ready: number
  queued: number
  processing: number
  failed: number
  paused: { reason: string; since: string } | null
  cooldown_until: string | null
  jobs: ScanJobView[]
}
