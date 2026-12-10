import { NextResponse } from 'next/server'

import { assertAccess } from '@/lib/access-pin'
import { getJob, isScanJobId, readJobImage } from '@/lib/scan-queue/store'

export const dynamic = 'force-dynamic'

/** The original photo of a scan, shown next to a draft so you can compare. */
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
  try {
    const bytes = await readJobImage(job)
    return new NextResponse(new Uint8Array(bytes), {
      headers: {
        'Content-Type': job.image_mime,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    })
  } catch {
    return new NextResponse('Nicht gefunden.', { status: 404 })
  }
}
