# Project Status

Current plan: [`tasks/POST_REVIEW_HARDENING_PLAN.md`](../tasks/POST_REVIEW_HARDENING_PLAN.md).

## v0.9.0 - Post-review hardening (local Pi)

Hygiene, types, and docs now match the live single-user Pi app.

- Dropped `Recipe.user_id` and the dummy `Profile` (`local-device` / `local@tiptopf.local`). `/profile` is title, API settings, and backup.
- Store `schema_version` is **3**. Load ignores leftover `user_id` / `profile`; writes omit them. Old `gemini_image_*` keys are still read, never written.
- Deleted leftover auth route dirs (`/login`, `/signup`, `/forgot-password`, `/reset-password`), empty `src/components/auth/` and `src/hooks/`, and the unused `supabase/` tree.
- `VISION.md`, `README.md`, `AGENTS.md`, and `docs/local-pi-deployment.md` describe local JSON + Tailscale, recipe **pages**, dark-only CSS grid, German **du**.
- Earlier hardening on this line (see git history): durable fail-closed JSON, `{id}.webp` images with `.trash` undo, SSRF denylist + `ACCESS_PIN` + key-stripping backups, `/library/[id]` recipe pages, shared recipe fields/tags, OpenCode URL extract, shopping-list action return values.

There is no `src/app/actions/profile.ts`. Auth routes are gone (they do not redirect).

## v0.8.0 - Expandable FAB & Manual Recipe Entry
- Replaced separate add/random FABs with a single expandable speed-dial FAB (`src/components/add-recipe/expandable-fab.tsx`):
  - Options: Zufallsrezept, Manuell, URL, Bild
  - Mobile-only random recipe option (desktop has header button)
  - Pure CSS transitions, no new dependencies
- Added manual recipe form (`src/components/add-recipe/manual-form.tsx`):
  - Full form: title, ingredients (textarea), instructions (textarea), prep/cook time, servings, category, difficulty
  - Chip-style tag input with autocomplete from existing tags
  - Image upload or Pexels search (disabled until title + category filled)
- Extended `AddRecipeModal` with a third "Manuell" tab and `initialMode` prop
- Updated `saveRecipe` action to accept `source_type: 'manual'`
- Deleted obsolete components: `src/components/add-recipe/fab.tsx`, `src/components/library/random-recipe-fab.tsx`

## v0.7.0 - Local Pi Mode (Option A)
- Migrated runtime architecture from Supabase to local filesystem persistence.
- Added local storage modules:
  - `src/lib/local/paths.ts`
  - `src/lib/local/store.ts`
  - `src/lib/local/images.ts`
- Added local image API route: `src/app/api/images/[imageName]/route.ts`.
- Reworked server actions to use local data and image storage:
  - `src/app/actions/add-recipe.ts`
  - `src/app/actions/extract-recipe.ts`
  - `src/app/actions/recipe.ts`
- Removed Supabase runtime dependencies and auth action flow:
  - deleted `src/lib/supabase/*`
  - deleted `src/app/actions/auth.ts`
- Simplified routing for no-auth mode:
  - `/` now redirects to `/library`
  - leftover empty `/login`, `/signup`, `/forgot-password`, `/reset-password` dirs were deleted in v0.9.0 (they never redirected)
- Updated profile page for single-user local/Tailscale model.
- Updated configuration/docs:
  - removed Supabase packages from `package.json`
  - updated `.env.example`
  - updated `README.md`
  - added `docs/local-pi-deployment.md`
  - added migration plan `tasks/LOCAL_PI_OPTION_A_PLAN.md`

## Scan queue and drafts (Dec 2026)
- Photo scans are queued on the server (`DATA_DIR/scan-queue/queue.json` plus one photo per job). The upload returns at once; a single background worker (started from `src/instrumentation.ts`) reads the photos one at a time with the hedged Gemini fallback.
- Quota, rate-limit and overload errors are retried with backoff 1, 2, 5, 15, 30, 60 min (Retry-After / retryDelay respected); a job is given up after 24 h. A refused key or unavailable model pauses the whole queue (shown in the UI) until a different key is saved or "Jetzt fortsetzen" is pressed.
- A finished scan is a draft ("Entwürfe" panel on /library). It is not in the library until "Definitiv speichern"; saving or discarding removes the draft and its photo. Failed jobs can be retried or deleted and are purged after 7 days.
- Model selection mirrors InflaBasket v0.8.1: one selectable model in Profil (3.5 Flash Lite default, 3.1 Flash Lite, 3.5 Flash, 4 Hydrogen), automatic fallback chain, retired 2.5 ids skipped at runtime, 24 h cooldown on 404, structured outputs off.
- Test hook (off by default): `SCAN_QUEUE_TEST_HOOKS=1` plus a number in `DATA_DIR/scan-queue/test-fail-next` makes the next N attempts fail like a Google 429.
