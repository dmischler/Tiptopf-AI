'use client'

import { AlertTriangle, Clock, Inbox, Loader2, RotateCcw, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'

import {
  discardScanJobAction,
  resumeScanQueueAction,
  retryScanJobAction,
} from '@/app/actions/scan-queue'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import type { ScanJobView, ScanQueueSummary } from '@/lib/scan-queue/types'

type DraftsPanelProps = {
  initial: ScanQueueSummary
  /** Bump to reload the list right away (after an upload or a saved draft). */
  refreshKey: number
  onOpenDraft: (jobId: string) => void
}

const ACTIVE_POLL_MS = 4_000
const IDLE_POLL_MS = 30_000

function formatTime(iso: string) {
  return new Date(iso).toLocaleTimeString('de-CH', { hour: '2-digit', minute: '2-digit' })
}

function formatDay(iso: string) {
  const date = new Date(iso)
  const today = new Date()
  const sameDay = date.toDateString() === today.toDateString()
  return sameDay ? 'heute' : date.toLocaleDateString('de-CH', { day: '2-digit', month: '2-digit' })
}

function JobRow({
  job,
  mounted,
  busy,
  onOpen,
  onDiscard,
  onRetry,
}: {
  job: ScanJobView
  mounted: boolean
  busy: boolean
  onOpen: () => void
  onDiscard: () => void
  onRetry: () => void
}) {
  const when = mounted ? formatDay(job.created_at) + ', ' + formatTime(job.created_at) : ''
  return (
    <li className="flex flex-col gap-2 rounded-xl border border-border/70 bg-card/60 p-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0 space-y-1">
        {job.status === 'done' ? (
          <>
            <p className="truncate text-sm font-medium text-foreground">{job.title ?? 'Rezept'}</p>
            <p className="text-xs text-muted-foreground">Entwurf bereit{when ? ' · Foto von ' + when : ''}</p>
          </>
        ) : job.status === 'failed' ? (
          <>
            <p className="text-sm font-medium text-foreground">Scan fehlgeschlagen{when ? ' · ' + when : ''}</p>
            <p className="text-xs text-destructive">{job.last_error ?? 'Unbekannter Fehler.'}</p>
          </>
        ) : (
          <>
            <p className="flex items-center gap-2 text-sm font-medium text-foreground">
              {job.status === 'processing' ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" /> Wird gelesen…
                </>
              ) : (
                <>
                  <Clock className="h-3.5 w-3.5 text-muted-foreground" /> Wartet in der Warteschlange
                </>
              )}
              {when ? <span className="text-xs font-normal text-muted-foreground">· Foto von {when}</span> : null}
            </p>
            {job.next_attempt_at && mounted ? (
              <p className="text-xs text-muted-foreground">
                Nächster Versuch ca. {formatTime(job.next_attempt_at)} Uhr
                {job.last_error ? ' · ' + job.last_error : ''}
              </p>
            ) : job.last_error ? (
              <p className="text-xs text-muted-foreground">{job.last_error}</p>
            ) : null}
          </>
        )}
      </div>
      <div className="flex shrink-0 gap-2">
        {job.status === 'done' ? (
          <Button type="button" size="sm" onClick={onOpen} disabled={busy}>
            Prüfen &amp; speichern
          </Button>
        ) : null}
        {job.status === 'failed' ? (
          <Button type="button" size="sm" variant="outline" onClick={onRetry} disabled={busy}>
            <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
            Erneut versuchen
          </Button>
        ) : null}
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={onDiscard}
          disabled={busy}
          aria-label={job.status === 'done' ? 'Entwurf verwerfen' : 'Eintrag löschen'}
        >
          <Trash2 className="h-3.5 w-3.5" />
          <span className="ml-1.5">{job.status === 'done' ? 'Verwerfen' : 'Löschen'}</span>
        </Button>
      </div>
    </li>
  )
}

export function DraftsPanel({ initial, refreshKey, onOpenDraft }: DraftsPanelProps) {
  const [summary, setSummary] = useState(initial)
  const [open, setOpen] = useState<boolean | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [mounted, setMounted] = useState(false)
  const seenReady = useRef<Set<string>>(new Set(initial.jobs.filter((j) => j.status === 'done').map((j) => j.id)))

  useEffect(() => setMounted(true), [])

  const refresh = useCallback(async () => {
    try {
      const res = await fetch('/api/scan-queue', { cache: 'no-store' })
      if (!res.ok) return
      const next = (await res.json()) as ScanQueueSummary
      const fresh = next.jobs.filter((j) => j.status === 'done' && !seenReady.current.has(j.id))
      for (const job of next.jobs) {
        if (job.status === 'done') seenReady.current.add(job.id)
      }
      if (fresh.length > 0) {
        toast.success(fresh.length === 1 ? 'Ein Entwurf ist bereit.' : fresh.length + ' Entwürfe sind bereit.')
      }
      setSummary(next)
    } catch {
      // offline or restarting; the next poll tries again
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refreshKey, refresh])

  const active = summary.queued + summary.processing > 0
  useEffect(() => {
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') void refresh()
    }, active ? ACTIVE_POLL_MS : IDLE_POLL_MS)
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refresh()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearInterval(id)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [active, refresh])

  async function run(id: string, fn: () => Promise<unknown>, doneMessage?: string) {
    setBusyId(id)
    try {
      await fn()
      if (doneMessage) toast.success(doneMessage)
      await refresh()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Aktion fehlgeschlagen.')
    } finally {
      setBusyId(null)
    }
  }

  if (summary.jobs.length === 0) return null

  const expanded = open ?? (summary.ready > 0 || summary.failed > 0 || Boolean(summary.paused))

  return (
    <section
      aria-label="Entwürfe"
      className="space-y-3 rounded-2xl border border-primary/30 bg-primary/5 p-3 sm:p-4"
      data-testid="drafts-panel"
    >
      <button
        type="button"
        className="flex w-full flex-wrap items-center justify-between gap-2 text-left"
        onClick={() => setOpen(!expanded)}
        aria-expanded={expanded}
      >
        <span className="flex items-center gap-2 text-base font-semibold text-foreground">
          <Inbox className="h-4 w-4 text-primary" />
          Entwürfe
        </span>
        <span className="flex flex-wrap items-center gap-1.5">
          {summary.ready > 0 ? <Badge>{summary.ready} bereit</Badge> : null}
          {summary.queued + summary.processing > 0 ? (
            <Badge variant="secondary">{summary.queued + summary.processing} in Warteschlange</Badge>
          ) : null}
          {summary.failed > 0 ? <Badge variant="destructive">{summary.failed} fehlgeschlagen</Badge> : null}
        </span>
      </button>

      {summary.paused ? (
        <div
          role="alert"
          className="flex flex-col gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-100 sm:flex-row sm:items-center sm:justify-between"
        >
          <span className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              <strong>Warteschlange angehalten.</strong> {summary.paused.reason}
            </span>
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void run('queue', () => resumeScanQueueAction(), 'Warteschlange läuft wieder.')}
            disabled={busyId === 'queue'}
          >
            Jetzt fortsetzen
          </Button>
        </div>
      ) : null}

      {expanded ? (
        <ul className="space-y-2">
          {summary.jobs.map((job) => (
            <JobRow
              key={job.id}
              job={job}
              mounted={mounted}
              busy={busyId === job.id}
              onOpen={() => onOpenDraft(job.id)}
              onDiscard={() =>
                void run(
                  job.id,
                  () => discardScanJobAction(job.id),
                  job.status === 'done' ? 'Entwurf verworfen.' : 'Eintrag gelöscht.'
                )
              }
              onRetry={() => void run(job.id, () => retryScanJobAction(job.id), 'Scan wird erneut versucht.')}
            />
          ))}
        </ul>
      ) : null}
    </section>
  )
}
