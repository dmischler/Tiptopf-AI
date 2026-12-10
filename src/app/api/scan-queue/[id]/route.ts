import { NextResponse } from 'next/server'

import { assertAccess } from '@/lib/access-pin'
import { getJob, isScanJobId, readQueue, toJobView } from '@/lib/scan-queue/store'

export const dynamic = 'force-dynamic'

export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    await assertAccess()
  } catch {
    return new NextResponse('Zugriff verweigert.', { status: 401 })
  }
  const { id } = await context.params
  if (!isScanJobId(id)) return new NextResponse('Nicht gefunden.', { status: 404 })
  const job = await getJob(id)
  if (!job) return new NextResponse('Nicht gefunden.', { status: 404 })
  const queue = await readQueue()
  return NextResponse.json(
    {
      job: { ...toJobView(job), result: job.result },
      paused: queue.paused ? { reason: queue.paused.reason, since: queue.paused.since } : null,
      cooldown_until: queue.cooldown_until,
    },
    { headers: { 'Cache-Control': 'no-store' } }
  )
}
