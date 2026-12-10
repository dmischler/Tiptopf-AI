import { NextResponse } from 'next/server'

import { assertAccess } from '@/lib/access-pin'
import { getSummary } from '@/lib/scan-queue/store'

export const dynamic = 'force-dynamic'

export async function GET() {
  try {
    await assertAccess()
  } catch {
    return new NextResponse('Zugriff verweigert.', { status: 401 })
  }
  return NextResponse.json(await getSummary(), { headers: { 'Cache-Control': 'no-store' } })
}
