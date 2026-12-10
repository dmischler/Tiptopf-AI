'use client'

import { Eye, EyeOff, Loader2, Save } from 'lucide-react'
import { useState, useTransition } from 'react'
import { toast } from 'sonner'

import { updateSettingsAction } from '@/app/actions/settings'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  DEFAULT_BASE_URL,
  DEFAULT_GEMINI_BASE_URL,
  DEFAULT_MODEL_ID,
} from '@/lib/ai/client'
import {
  DEFAULT_GEMINI_MODEL_ID,
  SELECTABLE_GEMINI_MODELS,
  resolveGeminiModelId,
} from '@/lib/ai/models'
import type { AppSettings } from '@/types'

type SecretName = 'opencode_api_key' | 'gemini_api_key' | 'pexels_api_key'

type SettingsFormProps = {
  settings: Omit<AppSettings, SecretName>
  hasSecrets: Record<SecretName, boolean>
}

type SecretFieldProps = {
  id: SecretName
  label: string
  hasValue: boolean
  placeholder?: string
}

function SecretInputField({ id, label, hasValue, placeholder }: SecretFieldProps) {
  const [visible, setVisible] = useState(false)

  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      <div className="flex gap-2">
        <Input
          id={id}
          name={id}
          type={visible ? 'text' : 'password'}
          placeholder={hasValue ? '••••••••' : placeholder}
          className="bg-background/70"
          autoComplete="off"
        />
        <Button
          type="button"
          variant="outline"
          size="icon"
          onClick={() => setVisible((current) => !current)}
          aria-label={visible ? 'API-Key ausblenden' : 'API-Key anzeigen'}
          title={visible ? 'Ausblenden' : 'Anzeigen'}
        >
          {visible ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
        </Button>
      </div>
      <label className="flex min-h-[44px] items-center gap-2 text-sm text-muted-foreground">
        <input type="checkbox" name={`clear_${id}`} className="size-4 accent-primary" />
        Key entfernen
      </label>
    </div>
  )
}

export function SettingsForm({ settings, hasSecrets }: SettingsFormProps) {
  const [isPending, startTransition] = useTransition()

  return (
    <form
      className="space-y-5"
      onSubmit={(event) => {
        event.preventDefault()
        const formData = new FormData(event.currentTarget)

        startTransition(() => {
          updateSettingsAction(formData)
            .then(() => {
              toast.success('Einstellungen gespeichert.')
            })
            .catch((error) => {
              const message = error instanceof Error ? error.message : 'Speichern fehlgeschlagen.'
              toast.error(message)
            })
        })
      }}
    >
      <p className="text-sm text-muted-foreground">
        Leer lassen behält den gespeicherten Key. Zum Löschen den Haken setzen.
      </p>

      <section className="space-y-4 rounded-xl border border-border/70 bg-muted/25 p-4">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">OpenCode</h2>
        <SecretInputField
          id="opencode_api_key"
          label="OpenCode API-Key"
          hasValue={hasSecrets.opencode_api_key}
          placeholder="sk-..."
        />
        <div className="space-y-2">
          <Label htmlFor="opencode_base_url">OpenCode Base URL</Label>
          <Input
            id="opencode_base_url"
            name="opencode_base_url"
            defaultValue={settings.opencode_base_url ?? ''}
            placeholder={DEFAULT_BASE_URL}
            className="bg-background/70"
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="opencode_model_id">OpenCode Modell-ID</Label>
          <Input
            id="opencode_model_id"
            name="opencode_model_id"
            defaultValue={settings.opencode_model_id ?? ''}
            placeholder={DEFAULT_MODEL_ID}
            className="bg-background/70"
          />
        </div>
      </section>

      <section className="space-y-4 rounded-xl border border-border/70 bg-muted/25 p-4">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">Gemini</h2>
        <SecretInputField
          id="gemini_api_key"
          label="Gemini API-Key"
          hasValue={hasSecrets.gemini_api_key}
          placeholder="AIza..."
        />
        <div className="space-y-2">
          <Label htmlFor="gemini_base_url">Gemini Base URL</Label>
          <Input
            id="gemini_base_url"
            name="gemini_base_url"
            defaultValue={settings.gemini_base_url ?? ''}
            placeholder={DEFAULT_GEMINI_BASE_URL}
            className="bg-background/70"
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="gemini_model_id">Extraktionsmodell</Label>
          <select
            id="gemini_model_id"
            name="gemini_model_id"
            defaultValue={resolveGeminiModelId(settings.gemini_model_id)}
            className="h-9 w-full rounded-lg border border-border bg-background/70 px-3 text-sm text-foreground outline-none focus:ring-2 focus:ring-ring"
          >
            {SELECTABLE_GEMINI_MODELS.map((model) => (
              <option key={model.id} value={model.id}>
                {model.label}
                {model.id === DEFAULT_GEMINI_MODEL_ID ? ' (Standard)' : ''}
              </option>
            ))}
          </select>
          <p className="text-xs text-muted-foreground">
            Wird zuerst für die Erkennung von Rezeptfotos und Webseiten verwendet. Andere Modelle dienen als Fallback.
          </p>
        </div>
      </section>

      <section className="space-y-4 rounded-xl border border-border/70 bg-muted/25 p-4">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">Pexels</h2>
        <SecretInputField
          id="pexels_api_key"
          label="Pexels API-Key"
          hasValue={hasSecrets.pexels_api_key}
          placeholder="pexels_api_key"
        />
      </section>

      <div className="flex justify-end">
        <Button type="submit" disabled={isPending}>
          {isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
          Speichern
        </Button>
      </div>
    </form>
  )
}
