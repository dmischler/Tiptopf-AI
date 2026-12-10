export async function register() {
  // The scan queue worker runs inside the Node.js server process only.
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { startScanWorker } = await import('@/lib/scan-queue/worker')
    startScanWorker()
  }
}
