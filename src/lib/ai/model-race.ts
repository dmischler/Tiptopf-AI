/**
 * Hedged model fallback for receipt extraction.
 *
 * Gemini models sometimes sit on a request for a minute or more and then answer
 * 503 "high demand". Trying models one after another made a scan take 60–400 s.
 * Instead: start the preferred model, and if it has not answered after
 * `hedgeAfterMs`, start the next model as well; the first good answer wins and
 * the others are aborted. A model that fails right away hands over at once.
 * Models that just failed with overload / timeout / not-found are moved to the
 * back of the line for a while so the next scan does not wait on them again.
 */

export interface RaceOptions {
  /** Start the next model when nothing has answered after this long. */
  hedgeAfterMs: number;
  /** Abort a single model attempt after this long. */
  attemptTimeoutMs: number;
  now?: () => number;
}

export interface RaceFailure {
  modelId: string;
  error: unknown;
  ms: number;
  timedOut: boolean;
}

export interface RaceWin<T> {
  modelId: string;
  result: T;
  ms: number;
  /** Models started for this request, in start order. */
  started: string[];
  /** Models still running past the hedge delay when another one won. */
  slow: string[];
  failures: RaceFailure[];
}

export class AllModelsFailedError extends Error {
  readonly failures: RaceFailure[];
  constructor(failures: RaceFailure[]) {
    super(
      failures
        .map((f) => `${f.modelId}: ${f.timedOut ? "timed out" : errorMessage(f.error)}`)
        .join(" | ") || "No model available",
    );
    this.name = "AllModelsFailedError";
    this.failures = failures;
  }
}

export class AttemptTimeoutError extends Error {
  constructor(ms: number) {
    super(`No answer within ${Math.round(ms / 1000)} s`);
    this.name = "AttemptTimeoutError";
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function raceModels<T>(
  models: readonly string[],
  run: (modelId: string, signal: AbortSignal) => Promise<T>,
  opts: RaceOptions,
): Promise<RaceWin<T>> {
  const now = opts.now ?? (() => Date.now());
  const t0 = now();
  return new Promise<RaceWin<T>>((resolve, reject) => {
    let next = 0;
    let inflight = 0;
    let settled = false;
    let hedgeTimer: ReturnType<typeof setTimeout> | undefined;
    const started: string[] = [];
    const failures: RaceFailure[] = [];
    const live = new Set<{
      ac: AbortController;
      timer: ReturnType<typeof setTimeout>;
      modelId: string;
      startedAt: number;
    }>();

    const finish = () => {
      settled = true;
      if (hedgeTimer) clearTimeout(hedgeTimer);
      for (const a of live) {
        clearTimeout(a.timer);
        a.ac.abort();
      }
      live.clear();
    };

    const launch = () => {
      if (settled || next >= models.length) return;
      const modelId = models[next++];
      started.push(modelId);
      const startedAt = now();
      const ac = new AbortController();
      let timedOut = false;
      const attempt = {
        ac,
        modelId,
        startedAt,
        timer: setTimeout(() => {
          timedOut = true;
          ac.abort(new AttemptTimeoutError(opts.attemptTimeoutMs));
        }, opts.attemptTimeoutMs),
      };
      live.add(attempt);
      inflight++;
      if (hedgeTimer) clearTimeout(hedgeTimer);
      hedgeTimer = setTimeout(launch, opts.hedgeAfterMs);

      let p: Promise<T>;
      try {
        p = run(modelId, ac.signal);
      } catch (e) {
        p = Promise.reject(e);
      }
      p.then(
        (result) => {
          clearTimeout(attempt.timer);
          live.delete(attempt);
          inflight--;
          if (settled) return;
          const at = now();
          const slow = [...live]
            .filter((a) => at - a.startedAt >= opts.hedgeAfterMs)
            .map((a) => a.modelId);
          finish();
          resolve({ modelId, result, ms: at - t0, started, failures, slow });
        },
        (error) => {
          clearTimeout(attempt.timer);
          live.delete(attempt);
          inflight--;
          if (settled) return;
          failures.push({ modelId, error, ms: now() - startedAt, timedOut });
          if (next < models.length) {
            launch();
          } else if (inflight === 0) {
            finish();
            reject(new AllModelsFailedError(failures));
          }
        },
      );
    };

    if (models.length === 0) {
      reject(new AllModelsFailedError([]));
      return;
    }
    launch();
  });
}

/** Remembers models that just failed so the next scan does not wait on them. */
export class ModelHealth {
  private until = new Map<string, number>();
  constructor(private now: () => number = () => Date.now()) {}

  markUnhealthy(modelId: string, forMs: number): void {
    this.until.set(modelId, Math.max(this.until.get(modelId) ?? 0, this.now() + forMs));
  }

  markHealthy(modelId: string): void {
    this.until.delete(modelId);
  }

  clear(): void {
    this.until.clear();
  }

  isHealthy(modelId: string): boolean {
    const u = this.until.get(modelId);
    return u === undefined || u <= this.now();
  }

  /** Healthy models first (order kept), cooling-down ones last as a final resort. */
  order(models: readonly string[]): string[] {
    return [...models.filter((m) => this.isHealthy(m)), ...models.filter((m) => !this.isHealthy(m))];
  }
}

/** How long to skip a model after it failed this way (0 = do not skip). */
export function cooldownForFailure(f: RaceFailure): number {
  if (f.timedOut) return 3 * 60_000;
  const err = f.error as { statusCode?: number } | undefined;
  const status = typeof err?.statusCode === "number" ? err.statusCode : undefined;
  const msg = errorMessage(f.error).toLowerCase();
  if (
    status === 404 ||
    msg.includes("not found for api version") ||
    msg.includes("no longer available") ||
    msg.includes("is not supported")
  ) {
    return 24 * 60 * 60_000; // retired / unavailable models stay out of the way for a day
  }
  if (status === 429 || msg.includes("quota") || msg.includes("rate limit") || msg.includes("resource_exhausted") || msg.includes("resource exhausted")) {
    return 2 * 60_000;
  }
  if (status === 503 || msg.includes("high demand") || msg.includes("overloaded") || msg.includes("unavailable")) {
    return 3 * 60_000;
  }
  if (msg.includes("timeout") || msg.includes("cannot connect")) return 3 * 60_000;
  return 0;
}
