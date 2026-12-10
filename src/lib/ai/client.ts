const LEGACY_BASE_URLS = new Set(['https://api.opencode.ai', 'https://api.opencode.ai/v1'])
export const DEFAULT_BASE_URL = 'https://opencode.ai/zen/v1'
export const DEFAULT_MODEL_ID = 'big-pickle'
export const DEFAULT_GEMINI_MODEL_ID = 'gemini-3.5-flash-lite'
export const DEFAULT_GEMINI_FALLBACK_MODEL_ID = 'gemini-3.1-flash-lite-preview'
export const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'

export const TRUSTED_AI_HOSTS = new Set([
  'opencode.ai',
  'api.opencode.ai',
  'generativelanguage.googleapis.com',
])

/**
 * Legacy model ID mappings.
 * Big Pickle (GLM-4.6 via OpenCode Zen) is the current default for recipe extraction.
 * Previously minimax-m2.5(-free) was used; those IDs are still supported via this map.
 */
const LEGACY_MODEL_IDS: Record<string, string> = {
  'minimax-m2.5': 'minimax-m2.5',
  'minimax-m2.5-free': 'minimax-m2.5-free',
  'minimax-m2.7': 'minimax-m2.5',
}

function trimTrailingSlash(value: string) {
  return value.replace(/\/+$/, '')
}

function normalizeBaseUrl(value: string) {
  const trimmed = trimTrailingSlash(value.trim())
  if (!trimmed) {
    return ''
  }

  if (trimmed.toLowerCase().endsWith('/chat/completions')) {
    return trimTrailingSlash(trimmed.slice(0, -'/chat/completions'.length))
  }

  return trimmed
}

function normalizeModelId(value: string) {
  const trimmed = value.trim()
  if (!trimmed) {
    return DEFAULT_MODEL_ID
  }

  let withoutPrefix = trimmed

  // Strip common provider prefixes (supports both free Zen and Go subscription)
  if (withoutPrefix.toLowerCase().startsWith('opencode/')) {
    withoutPrefix = withoutPrefix.slice('opencode/'.length)
  } else if (withoutPrefix.toLowerCase().startsWith('opencode-go/')) {
    withoutPrefix = withoutPrefix.slice('opencode-go/'.length)
  } else if (withoutPrefix.toLowerCase().startsWith('zen/go/')) {
    withoutPrefix = withoutPrefix.slice('zen/go/'.length)
  }

  const normalizedKey = withoutPrefix.toLowerCase().replace(/[\s_]+/g, '-')

  return LEGACY_MODEL_IDS[normalizedKey] ?? withoutPrefix
}

export function resolveAiBaseUrl(baseUrl?: string) {
  const normalized = normalizeBaseUrl(baseUrl ?? '')
  if (!normalized) {
    return DEFAULT_BASE_URL
  }

  if (LEGACY_BASE_URLS.has(normalized.toLowerCase())) {
    return DEFAULT_BASE_URL
  }

  return normalized
}

/** True for the OpenCode Zen free endpoint, which rejects calls from outside the OpenCode app. */
export function isOpenCodeZenFreeEndpoint(baseUrl?: string): boolean {
  const resolved = resolveAiBaseUrl(baseUrl).replace(/\/+$/, '').toLowerCase()
  return resolved === 'https://opencode.ai/zen/v1'
}

export function resolveAiModelId(modelId?: string) {
  return normalizeModelId(modelId || DEFAULT_MODEL_ID)
}

export function resolveGeminiBaseUrl(baseUrl?: string): string | undefined {
  const resolved = baseUrl?.trim()
  if (!resolved) {
    return undefined
  }
  return resolved
}

export function resolveGeminiModelId(modelId?: string): string {
  return modelId?.trim() || DEFAULT_GEMINI_MODEL_ID
}

export function resolveGeminiFallbackModelId(modelId?: string): string {
  return modelId?.trim() || DEFAULT_GEMINI_FALLBACK_MODEL_ID
}

/**
 * Gemini models that Google no longer serves to new projects (HTTP 404
 * "no longer available to new users") or has shut down. A saved setting that
 * names one of these is skipped at runtime; the stored settings are not changed.
 */
export const RETIRED_GEMINI_MODEL_IDS = new Set([
  'gemini-2.0-flash',
  'gemini-2.0-flash-001',
  'gemini-2.0-flash-lite',
  'gemini-2.0-flash-lite-001',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
])

/**
 * Standard Gemini fallback order after the user's chosen model (InflaBasket v0.8.0 style).
 */
export const BUILTIN_GEMINI_FALLBACK_MODEL_IDS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite-preview',
  'gemini-3.5-flash',
]

function normalizeGeminiModelId(modelId: string) {
  return modelId.trim().replace(/^models\//i, '').toLowerCase()
}

export function isRetiredGeminiModel(modelId: string) {
  return RETIRED_GEMINI_MODEL_IDS.has(normalizeGeminiModelId(modelId))
}

/**
 * Ordered, de-duplicated list of Gemini models to try: the user's chosen model,
 * then gemini-3.5-flash-lite, gemini-3.1-flash-lite-preview and gemini-3.5-flash.
 * Retired ids (e.g. a saved gemini-2.5-flash-lite) are skipped at runtime without
 * changing the stored settings. The configured fallback setting is only used when
 * it is not retired and not already in the list; it is tried after the built-ins.
 */
export function buildGeminiModelChain(primary?: string, fallback?: string): string[] {
  const candidates = [
    resolveGeminiModelId(primary),
    ...BUILTIN_GEMINI_FALLBACK_MODEL_IDS,
    ...(fallback?.trim() ? [fallback.trim()] : []),
  ]
  const chain: string[] = []
  for (const candidate of candidates) {
    const normalized = normalizeGeminiModelId(candidate)
    if (!normalized || chain.some((m) => normalizeGeminiModelId(m) === normalized)) continue
    if (RETIRED_GEMINI_MODEL_IDS.has(normalized)) continue
    chain.push(candidate.trim())
  }
  if (chain.length === 0) {
    chain.push(DEFAULT_GEMINI_MODEL_ID)
  }
  return chain
}
