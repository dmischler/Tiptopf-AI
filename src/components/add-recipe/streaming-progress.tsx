'use client'

import { useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'

import { Button } from '@/components/ui/button'

type Stage = 'fetching' | 'parsing' | 'structuring' | 'finding_image' | 'complete' | 'error'

const STAGE_LABELS: Record<Stage, string> = {
  fetching: 'Seite laden',
  parsing: 'Rezept erkennen',
  structuring: 'Rezept erkennen',
  finding_image: 'Bild suchen',
  complete: 'Fertig',
  error: 'Etwas ist schiefgelaufen. Bitte versuche es erneut.',
}

type StreamingProgressProps = {
  stage: Stage
  streamText?: string
  /** Lets the scan continue on the server while you do something else. */
  onBackground?: () => void
}

/** Counts up the seconds so a slow recognition visibly progresses. */
function ElapsedSeconds() {
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    const started = Date.now()
    const id = setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000)
    return () => clearInterval(id)
  }, [])
  if (seconds <= 0) return null
  return (
    <span className="text-sm tabular-nums text-muted-foreground" role="status" aria-live="polite">
      {seconds} s
    </span>
  )
}

export function StreamingProgress({ stage, streamText, onBackground }: StreamingProgressProps) {
  const running = stage !== 'complete' && stage !== 'error'
  return (
    <div className="space-y-4 rounded-lg border border-border/70 bg-card/60 p-4">
      <div className="flex items-center gap-3">
        {stage !== 'complete' && stage !== 'error' && (
          <Loader2 className="h-5 w-5 animate-spin text-primary" />
        )}
        <div className="space-y-1">
          <p className="text-base font-medium text-foreground">Rezept wird erkannt</p>
          <span className="text-sm text-muted-foreground">
            {STAGE_LABELS[stage]} {running && <ElapsedSeconds />}
          </span>
        </div>
      </div>
      {onBackground && running ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">
            Der Scan läuft auf dem Server. Du kannst ihn im Hintergrund weiterlaufen lassen.
          </p>
          <Button type="button" size="sm" variant="outline" onClick={onBackground}>
            Im Hintergrund weiter
          </Button>
        </div>
      ) : null}
      {streamText && (
        <div className="max-h-40 overflow-y-auto rounded-md border border-border/60 bg-background/70 p-3 text-sm text-muted-foreground whitespace-pre-wrap">
          {streamText}
        </div>
      )}
    </div>
  )
}

export type { Stage }
