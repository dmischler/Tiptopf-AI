'use server'

import { revalidatePath } from 'next/cache'

import { assertAccess } from '@/lib/access-pin'
import { getSettings } from '@/lib/local/store'
import {
  deleteJob,
  enqueueJob,
  getSummary,
  isScanJobId,
  MAX_IMAGE_BYTES,
  resumeQueue,
  retryJob,
  ScanQueueFullError,
} from '@/lib/scan-queue/store'
import { startScanWorker, wakeScanWorker } from '@/lib/scan-queue/worker'
import { formatSafeError } from '@/lib/safe-error'
import type { ScanQueueSummary } from '@/lib/scan-queue/types'

const ALLOWED_MIME = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp'])

export type EnqueueScanResult = { ok: true; jobId: string } | { ok: false; error: string }

function parseImageDataUrl(imageDataUrl: string): { mime: string; bytes: Buffer } {
  if (typeof imageDataUrl !== 'string' || imageDataUrl.length === 0) {
    throw new Error('Kein Bild übergeben.')
  }
  if (imageDataUrl.length > 12 * 1024 * 1024) {
    throw new Error('Bild ist zu groß.')
  }
  const match = imageDataUrl.match(/^data:([^;]+);base64,([A-Za-z0-9+/=\s]+)$/i)
  if (!match) throw new Error('Ungültiges Bildformat.')
  let mime = match[1].trim().toLowerCase()
  if (!ALLOWED_MIME.has(mime)) throw new Error('Nur JPG, PNG und WEBP sind erlaubt.')
  if (mime === 'image/jpg') mime = 'image/jpeg'
  const bytes = Buffer.from(match[2], 'base64')
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BYTES) throw new Error('Bild ist zu groß.')
  return { mime, bytes }
}

/** Upload = enqueue: stores the photo and returns at once; the worker reads it in the background. */
export async function enqueueScanAction(imageDataUrl: string): Promise<EnqueueScanResult> {
  try {
    await assertAccess()
    const settings = await getSettings()
    if (!settings.gemini_api_key) {
      return { ok: false, error: 'Gemini API-Key fehlt. Bitte im Profil hinterlegen.' }
    }
    const { mime, bytes } = parseImageDataUrl(imageDataUrl)
    const job = await enqueueJob({ bytes, mime })
    startScanWorker() // no-op when instrumentation already started it
    wakeScanWorker()
    return { ok: true, jobId: job.id }
  } catch (err) {
    if (err instanceof ScanQueueFullError) return { ok: false, error: err.message }
    console.error('enqueueScanAction error:', formatSafeError(err))
    return { ok: false, error: err instanceof Error ? err.message : 'Scan konnte nicht eingereiht werden.' }
  }
}

export async function getScanQueueSummaryAction(): Promise<ScanQueueSummary> {
  await assertAccess()
  return getSummary()
}

/** Deletes a draft (or failed / waiting job) together with its photo. */
export async function discardScanJobAction(jobId: string): Promise<{ ok: boolean }> {
  await assertAccess()
  if (!isScanJobId(jobId)) return { ok: false }
  const ok = await deleteJob(jobId)
  revalidatePath('/library')
  return { ok }
}

export async function retryScanJobAction(jobId: string): Promise<{ ok: boolean }> {
  await assertAccess()
  if (!isScanJobId(jobId)) return { ok: false }
  const ok = await retryJob(jobId)
  if (ok) {
    startScanWorker()
    wakeScanWorker()
  }
  return { ok }
}

/** Clears a pause (e.g. after a new key was saved) and starts the worker at once. */
export async function resumeScanQueueAction(): Promise<{ ok: boolean }> {
  await assertAccess()
  await resumeQueue()
  startScanWorker()
  wakeScanWorker()
  return { ok: true }
}
