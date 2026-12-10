/**
 * Gemini model selection - mirrors InflaBasket v0.8.1 (src/lib/ai/models.ts).
 *
 * Fallback models after the user's chosen one, fastest reliable first.
 * Benchmark 10 Dec 2026, new Google project: all of these read a test receipt 5/5.
 */
export const GEMINI_MODELS_BY_QUALITY = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.1-flash-lite-preview',
  'gemini-3-flash-preview',
  'gemini-3.5-flash', // accurate but slow (32-53 s per receipt in the Dec 2026 benchmark)
] as const

/** Models the user can pick in Profil. The fallback chain is automatic. */
export const SELECTABLE_GEMINI_MODELS = [
  { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite' },
  { id: 'gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash Lite' },
  { id: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash' },
  { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' },
] as const

export const SELECTABLE_GEMINI_MODEL_IDS: ReadonlySet<string> = new Set(SELECTABLE_GEMINI_MODELS.map((m) => m.id))

/**
 * Retired by Google for projects created after the Gemini 2.5 cutoff: every call
 * returns 404 "This model ... is no longer available to new users".
 */
export const RETIRED_GEMINI_MODEL_IDS: ReadonlySet<string> = new Set([
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-3-flash', // never existed under this name
])

export function isRetiredGeminiModel(id?: string | null): boolean {
  return !!id && RETIRED_GEMINI_MODEL_IDS.has(id)
}

/** Used when nothing is chosen, or the saved choice is retired. */
export const DEFAULT_GEMINI_MODEL_ID = 'gemini-3.5-flash-lite'

/**
 * The saved choice if it can be used, else the default. A retired saved id is
 * skipped here at runtime only; the stored setting is not rewritten.
 */
export function resolveGeminiModelId(id?: string | null): string {
  if (id && SELECTABLE_GEMINI_MODEL_IDS.has(id)) return id
  return DEFAULT_GEMINI_MODEL_ID
}

/** Preferred model first, then the fallbacks (no duplicates, no retired ids). */
export function buildModelFallbackList(preferred?: string | null): string[] {
  const pref = resolveGeminiModelId(preferred)
  return [pref, ...GEMINI_MODELS_BY_QUALITY.filter((m) => m !== pref && !isRetiredGeminiModel(m))]
}

export function thinkingConfigForModel(modelId: string): Record<string, string | number> | undefined {
  if (modelId.startsWith('gemini-2.5')) return { thinkingBudget: 0 }
  if (modelId.startsWith('gemini-4')) return { thinkingLevel: 'low' }
  if (modelId.startsWith('gemini-3')) return { thinkingLevel: 'minimal' }
  return undefined
}

export function maxOutputTokensForModel(modelId: string): number {
  return modelId.startsWith('gemini-3') || modelId.startsWith('gemini-4') ? 8192 : 3000
}
