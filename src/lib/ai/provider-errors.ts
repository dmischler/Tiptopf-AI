import { APICallError } from 'ai'

export type AiProvider = 'gemini' | 'opencode'

export type ProviderErrorKind =
  | 'missing_key'
  | 'access_denied'
  | 'invalid_key'
  | 'quota'
  | 'model_unavailable'
  | 'opencode_free_tier'
  | 'other'

export type ClassifiedProviderError = {
  provider: AiProvider
  kind: ProviderErrorKind
  statusCode?: number
  /** True when trying another model with the same key cannot help. */
  keyLevel: boolean
}

function statusOf(err: unknown): number | undefined {
  if (APICallError.isInstance(err) && typeof err.statusCode === 'number') {
    return err.statusCode
  }
  return undefined
}

function textOf(err: unknown): string {
  const parts: string[] = []
  parts.push(err instanceof Error ? err.message : String(err))
  if (APICallError.isInstance(err) && err.responseBody) {
    parts.push(err.responseBody)
  }
  return parts.join(' ').toLowerCase()
}

export function classifyProviderError(provider: AiProvider, err: unknown): ClassifiedProviderError {
  const status = statusOf(err)
  const text = textOf(err)
  const make = (kind: ProviderErrorKind, keyLevel: boolean): ClassifiedProviderError => ({
    provider,
    kind,
    statusCode: status,
    keyLevel,
  })

  if (
    provider === 'opencode' &&
    (text.includes('free tier can only be used in opencode') || text.includes('only be used in opencode'))
  ) {
    return make('opencode_free_tier', true)
  }

  if (text.includes('api_key_expired') || text.includes('api key has expired')) {
    return make('invalid_key', true)
  }

  // Google answers HTTP 403 PERMISSION_DENIED "Permission denied on the service."
  // for every model when the key/project itself is refused, e.g. an unrestricted
  // legacy "AIza" standard key or a project without Gemini API access.
  if (
    text.includes('permission denied on the service') ||
    text.includes('permission_denied') ||
    text.includes('access_denied')
  ) {
    return make('access_denied', true)
  }

  if (
    status === 401 ||
    text.includes('api_key_invalid') ||
    text.includes('api key not valid') ||
    text.includes('invalid api key') ||
    text.includes('unauthorized') ||
    text.includes('unauthenticated') ||
    /\b401\b/.test(text)
  ) {
    return make('invalid_key', true)
  }

  if (status === 403) {
    return make('access_denied', true)
  }

  if (
    status === 429 ||
    text.includes('quota') ||
    text.includes('rate limit') ||
    text.includes('resource exhausted') ||
    text.includes('resource_exhausted') ||
    /\b429\b/.test(text)
  ) {
    // Quota can be per model, so another model may still work.
    return make('quota', false)
  }

  if (
    status === 404 ||
    text.includes('not found') ||
    text.includes('is not supported') ||
    text.includes('no longer available')
  ) {
    return make('model_unavailable', false)
  }

  return make('other', false)
}

const PROVIDER_LABEL: Record<AiProvider, string> = {
  gemini: 'Gemini',
  opencode: 'OpenCode',
}

export function providerErrorMessage(info: ClassifiedProviderError): string {
  const label = PROVIDER_LABEL[info.provider]
  switch (info.kind) {
    case 'missing_key':
      return label + ' API-Key fehlt. Bitte im Profil hinterlegen.'
    case 'access_denied':
      return info.provider === 'gemini'
        ? 'Google verweigert den Zugriff auf die Gemini API (403 Permission denied). Der gespeicherte Gemini-Schlüssel wird von Google nicht mehr akzeptiert. Bitte in Google AI Studio (aistudio.google.com/apikey) in einem neuen Google-Projekt einen neuen Schlüssel erstellen und im Profil unter Gemini eintragen.'
        : 'OpenCode verweigert den Zugriff (403). Bitte API-Key im Profil prüfen.'
    case 'invalid_key':
      return label + ' API-Key ist ungültig oder abgelaufen. Bitte im Profil einen neuen Schlüssel eintragen.'
    case 'quota':
      return label + '-Kontingent erschöpft. Bitte später erneut versuchen.'
    case 'model_unavailable':
      return 'Das eingestellte ' + label + '-Modell ist nicht verfügbar. Bitte im Profil ein anderes Modell wählen.'
    case 'opencode_free_tier':
      return 'OpenCode Free-Tier funktioniert nur in OpenCode selbst. Bitte OpenCode Go im Profil einrichten oder Gemini für URL-Erkennung nutzen.'
    default:
      return label + '-Extraktion fehlgeschlagen.'
  }
}
