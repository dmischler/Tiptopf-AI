import { mkdtemp, readdir, readFile, rm, writeFile as fsWrite } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ImageScanError } from '@/lib/ai/image-handler'
import type { ScanJob } from '@/lib/scan-queue/types'
import type { ParsedRecipe } from '@/types'

vi.mock('next/cache', () => ({ revalidatePath: () => undefined }))
vi.mock('@/lib/access-pin', () => ({ assertAccess: async () => undefined }))

type Store = typeof import('@/lib/scan-queue/store')
type Worker = typeof import('@/lib/scan-queue/worker')

let dataDir: string
let store: Store
let worker: Worker
let clock: number
const T0 = Date.parse('2026-12-10T20:00:00.000Z')
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])

const RECIPE: ParsedRecipe = {
  title: 'Testkuchen',
  ingredients: ['2 Eier'],
  instructions: '1. Backen',
  prep_time: 5,
  cook_time: 20,
  servings: 4,
  category: 'dessert',
  difficulty: 'easy',
  confidence: 0.9,
  image_url: null,
  source_type: 'image',
}

function deps(extract: (job: ScanJob) => Promise<ParsedRecipe>, key: string | null = 'KEYAAAAAAAAA') {
  return {
    now: () => clock,
    keyFingerprint: async () => key,
    extract,
  }
}

async function freshModules() {
  vi.resetModules()
  store = await import('@/lib/scan-queue/store')
  worker = await import('@/lib/scan-queue/worker')
}

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'tiptopf-queue-'))
  process.env.DATA_DIR = dataDir
  clock = T0
  await freshModules()
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rm(dataDir, { recursive: true, force: true })
})

async function enqueue() {
  return store.enqueueJob({ bytes: JPEG, mime: 'image/jpeg', now: new Date(clock) })
}

describe('queue persistence', () => {
  it('stores the photo and a job record that survive a restart', async () => {
    const job = await enqueue()
    expect(job.status).toBe('queued')
    expect(await readdir(path.join(dataDir, 'scan-queue'))).toContain(job.image_file)

    await freshModules() // new module instances = new process
    const again = await store.getJob(job.id)
    expect(again?.status).toBe('queued')
    expect(again?.deadline_at).toBe(new Date(T0 + 24 * 3600_000).toISOString())
    expect(Array.from(await store.readJobImage(again!))).toEqual(Array.from(JPEG))
  })

  it('puts a job that was processing during a restart back in line', async () => {
    const job = await enqueue()
    await store.mutateQueue((q) => {
      q.jobs[0].status = 'processing'
      q.jobs[0].attempts = 1
    })
    await freshModules()
    const r = await store.recoverQueue(new Date(clock))
    expect(r.recovered).toBe(1)
    const after = await store.getJob(job.id)
    expect(after?.status).toBe('queued')
    expect(after?.attempts).toBe(0)
  })

  it('writes atomically under concurrent requests (no lost updates)', async () => {
    await Promise.all(Array.from({ length: 12 }, () => enqueue()))
    const q = await store.readQueue()
    expect(q.jobs).toHaveLength(12)
    expect(new Set(q.jobs.map((j) => j.id)).size).toBe(12)
    const files = (await readdir(path.join(dataDir, 'scan-queue'))).filter((f) => f.endsWith('.jpg'))
    expect(files).toHaveLength(12)
    expect(JSON.parse(await readFile(path.join(dataDir, 'scan-queue', 'queue.json'), 'utf8')).jobs).toHaveLength(12)
  })

  it('caps the queue size and the photo storage, and does not leave a photo behind', async () => {
    for (let i = 0; i < store.MAX_JOBS; i++) await enqueue()
    await expect(enqueue()).rejects.toBeInstanceOf(store.ScanQueueFullError)
    const files = (await readdir(path.join(dataDir, 'scan-queue'))).filter((f) => f.endsWith('.jpg'))
    expect(files).toHaveLength(store.MAX_JOBS)
    await expect(store.enqueueJob({ bytes: new Uint8Array(store.MAX_IMAGE_BYTES + 1), mime: 'image/jpeg' })).rejects.toThrow(/zu groß/)
    await expect(store.enqueueJob({ bytes: JPEG, mime: 'image/gif' })).rejects.toThrow(/JPG, PNG/)
  })

  it('moves an unreadable queue file aside instead of crashing', async () => {
    await enqueue()
    await fsWrite(path.join(dataDir, 'scan-queue', 'queue.json'), '{not json')
    const q = await store.readQueue()
    expect(q.jobs).toEqual([])
    expect((await readdir(path.join(dataDir, 'scan-queue'))).some((f) => f.startsWith('queue.json.corrupt-'))).toBe(true)
  })

  it('removes photos without a job and expired failed jobs on recovery', async () => {
    const a = await enqueue()
    await fsWrite(path.join(dataDir, 'scan-queue', '11111111-2222-4333-8444-555555555555.jpg'), 'orphan')
    await store.mutateQueue((q) => {
      q.jobs[0].status = 'failed'
      q.jobs[0].finished_at = new Date(T0 - 8 * 24 * 3600_000).toISOString()
    })
    const r = await store.recoverQueue(new Date(clock))
    expect(r.purged).toBe(2)
    expect(await store.getJob(a.id)).toBeNull()
    expect((await readdir(path.join(dataDir, 'scan-queue'))).filter((f) => f.endsWith('.jpg'))).toEqual([])
  })
})

describe('worker', () => {
  it('turns a job into a finished draft', async () => {
    const job = await enqueue()
    const tick = await worker.processNextJob(deps(async () => RECIPE))
    expect(tick.ran).toBe(true)
    const done = await store.getJob(job.id)
    expect(done?.status).toBe('done')
    expect(done?.result?.title).toBe('Testkuchen')
    expect(done?.attempts).toBe(1)
    // the photo stays so the draft can be compared with it
    expect(await store.readJobImage(done!)).toBeTruthy()
  })

  it('processes the oldest job first, one at a time', async () => {
    const first = await enqueue()
    clock += 1000
    const second = await enqueue()
    const order: string[] = []
    const d = deps(async (job) => {
      order.push(job.id)
      return RECIPE
    })
    await worker.processNextJob(d)
    await worker.processNextJob(d)
    expect(order).toEqual([first.id, second.id])
    expect((await worker.processNextJob(d)).ran).toBe(false)
  })

  it('retries quota errors with backoff 1, 2, 5 min and keeps the whole queue waiting', async () => {
    const a = await enqueue()
    const b = await enqueue()
    const quota = deps(async () => {
      throw new ImageScanError('Gemini-Kontingent erschöpft.', 'transient')
    })

    const t1 = await worker.processNextJob(quota)
    expect(t1.ran).toBe(true)
    let q = await store.readQueue()
    expect(q.jobs.find((j) => j.id === a.id)?.status).toBe('queued')
    expect(q.jobs.find((j) => j.id === a.id)?.next_attempt_at).toBe(new Date(clock + 60_000).toISOString())
    expect(q.fail_streak).toBe(1)

    // inside the cooldown nothing starts, not even the second job
    const idle = await worker.processNextJob(quota)
    expect(idle.ran).toBe(false)
    expect(idle.nextWakeMs).toBe(60_000)

    clock += 60_000
    await worker.processNextJob(quota)
    q = await store.readQueue()
    expect(q.jobs.find((j) => j.id === a.id)?.next_attempt_at).toBe(new Date(clock + 2 * 60_000).toISOString())

    clock += 2 * 60_000
    await worker.processNextJob(quota)
    q = await store.readQueue()
    expect(q.jobs.find((j) => j.id === a.id)?.next_attempt_at).toBe(new Date(clock + 5 * 60_000).toISOString())
    expect(q.jobs.find((j) => j.id === b.id)?.attempts).toBe(0)
  })

  it('respects the wait Google asked for when it is longer than the backoff', async () => {
    await enqueue()
    await worker.processNextJob(
      deps(async () => {
        throw new ImageScanError('Kontingent', 'transient', { retryAfterMs: 8 * 60_000 })
      })
    )
    const q = await store.readQueue()
    expect(q.jobs[0].next_attempt_at).toBe(new Date(clock + 8 * 60_000).toISOString())
  })

  it('succeeds after the quota comes back and resets the backoff', async () => {
    const job = await enqueue()
    let calls = 0
    const d = deps(async () => {
      calls++
      if (calls < 3) throw new ImageScanError('Kontingent', 'transient')
      return RECIPE
    })
    await worker.processNextJob(d)
    clock += 60_000
    await worker.processNextJob(d)
    clock += 120_000
    await worker.processNextJob(d)
    const q = await store.readQueue()
    expect(q.jobs[0].status).toBe('done')
    expect(q.jobs[0].id).toBe(job.id)
    expect(q.jobs[0].attempts).toBe(3)
    expect(q.fail_streak).toBe(0)
    expect(q.cooldown_until).toBeNull()
  })

  it('pauses the queue on a refused key instead of burning attempts, and says why', async () => {
    const job = await enqueue()
    let calls = 0
    const refused = deps(async () => {
      calls++
      throw new ImageScanError('Google verweigert den Zugriff auf die Gemini API.', 'pause', { pauseKind: 'access_denied' })
    })
    await worker.processNextJob(refused)
    const q = await store.readQueue()
    expect(q.paused?.kind).toBe('access_denied')
    expect(q.paused?.reason).toMatch(/verweigert/)
    expect(q.jobs[0].status).toBe('queued')
    expect(q.jobs[0].attempts).toBe(0)

    // paused: no further calls to Google
    const again = await worker.processNextJob(refused)
    expect(again.ran).toBe(false)
    expect(calls).toBe(1)
    expect((await store.getSummary()).paused?.reason).toMatch(/verweigert/)

    // a different key resumes the queue by itself
    const fresh = deps(async () => RECIPE, 'NEWKEYBBBBBB')
    // fingerprint of the paused key differs from NEWKEY...
    const tick = await worker.processNextJob(fresh)
    expect(tick.ran).toBe(true)
    expect((await store.getJob(job.id))?.status).toBe('done')
    expect((await store.readQueue()).paused).toBeNull()
  })

  it('stays paused while the same key is saved and resumes by hand', async () => {
    await enqueue()
    const key = worker.fingerprintKey('secret-key')
    const d = deps(async () => {
      throw new ImageScanError('Key ungültig', 'pause', { pauseKind: 'invalid_key' })
    }, key)
    await worker.processNextJob(d)
    expect((await worker.processNextJob(d)).ran).toBe(false)
    expect(await store.resumeQueue()).toBe(true)
    const ok = deps(async () => RECIPE, key)
    expect((await worker.processNextJob(ok)).ran).toBe(true)
  })

  it('pauses when no key is saved', async () => {
    await enqueue()
    await worker.processNextJob(deps(async () => RECIPE, null))
    expect((await store.readQueue()).paused?.kind).toBe('missing_key')
  })

  it('gives up after 24 hours with a clear German reason', async () => {
    const job = await enqueue()
    const quota = deps(async () => {
      throw new ImageScanError('Gemini-Kontingent erschöpft.', 'transient')
    })
    await worker.processNextJob(quota)
    clock = T0 + 24 * 3600_000 + 1000
    await worker.processNextJob(quota)
    const after = await store.getJob(job.id)
    expect(after?.status).toBe('failed')
    expect(after?.last_error).toMatch(/Nach 24 Stunden aufgegeben/)
  })

  it('fails a blocked photo at once and an unreadable answer on the second try', async () => {
    const blocked = await enqueue()
    await worker.processNextJob(
      deps(async () => {
        throw new ImageScanError('Das Bild wurde blockiert.', 'permanent')
      })
    )
    expect((await store.getJob(blocked.id))?.status).toBe('failed')

    const unreadable = await enqueue()
    const parse = deps(async () => {
      throw new ImageScanError('Rezept konnte nicht vollständig erkannt werden.', 'parse')
    })
    await worker.processNextJob(parse)
    expect((await store.getJob(unreadable.id))?.status).toBe('queued')
    clock += 61_000
    await worker.processNextJob(parse)
    expect((await store.getJob(unreadable.id))?.status).toBe('failed')
  })

  it('retries a failed job by hand with a fresh 24 hours', async () => {
    const job = await enqueue()
    await worker.processNextJob(
      deps(async () => {
        throw new ImageScanError('kaputt', 'permanent')
      })
    )
    clock += 3600_000
    expect(await store.retryJob(job.id, new Date(clock))).toBe(true)
    const again = await store.getJob(job.id)
    expect(again?.status).toBe('queued')
    expect(again?.attempts).toBe(0)
    expect(again?.deadline_at).toBe(new Date(clock + 24 * 3600_000).toISOString())
    expect(await store.retryJob(job.id)).toBe(false) // only failed jobs
  })

  it('treats unknown errors as retryable so the photo is not lost', async () => {
    const job = await enqueue()
    await worker.processNextJob(
      deps(async () => {
        throw new Error('ECONNRESET')
      })
    )
    const after = await store.getJob(job.id)
    expect(after?.status).toBe('queued')
    expect(after?.next_attempt_at).toBe(new Date(clock + 60_000).toISOString())
  })
})

describe('draft save and discard', () => {
  async function draft() {
    const job = await enqueue()
    await worker.processNextJob(deps(async () => RECIPE))
    return job
  }

  it('counts ready drafts in the summary and hides photo paths', async () => {
    await draft()
    await enqueue()
    const s = await store.getSummary()
    expect(s.ready).toBe(1)
    expect(s.queued).toBe(1)
    expect(JSON.stringify(s)).not.toMatch(/image_file|\.jpg/)
  })

  it('discarding removes the record and the photo', async () => {
    const job = await draft()
    const file = job.image_file
    expect(await store.deleteJob(job.id)).toBe(true)
    expect(await store.getJob(job.id)).toBeNull()
    expect(await readdir(path.join(dataDir, 'scan-queue'))).not.toContain(file)
    expect(await store.deleteJob(job.id)).toBe(false)
    expect(await store.deleteJob('../../etc/passwd')).toBe(false)
  })

  it('saving the recipe with the draft id puts it in the library and removes draft and photo', async () => {
    const job = await draft()
    const { saveRecipe } = await import('@/app/actions/add-recipe')
    const { listRecipes } = await import('@/lib/local/store')
    const saved = await saveRecipe({
      title: 'Testkuchen (geprüft)',
      ingredients: ['2 Eier'],
      instructions: '1. Backen',
      prepTime: 5,
      cookTime: 20,
      servings: 4,
      category: 'dessert',
      difficulty: 'easy',
      sourceUrl: null,
      sourceType: 'image',
      draftId: job.id,
    })
    expect(saved.title).toBe('Testkuchen (geprüft)')
    expect((await listRecipes()).some((r) => r.id === saved.id)).toBe(true)
    expect(await store.getJob(job.id)).toBeNull()
    expect(await readdir(path.join(dataDir, 'scan-queue'))).not.toContain(job.image_file)
  })

  it('a draft is not a recipe until it is saved', async () => {
    await draft()
    const { listRecipes } = await import('@/lib/local/store')
    expect((await listRecipes()).filter((r) => r.title === 'Testkuchen')).toHaveLength(0)
  })
})
