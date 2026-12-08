---
title: Authentication (Supabase Auth / GoTrue)
tags: [architecture, auth]
date: 2026-12-08
---

Sign-in/sign-out and session JWT renewal are owned by Supabase Auth (GoTrue), the
stack's native self-hosted identity provider shared with
agent-board/syncr/pokemon-world/dice-n-tales/home-stock — `src/shared/auth/supabaseClient.ts`.
This replaced the old `lealtek-api` Authorization Code + PKCE flow; the Home Stock app
was meant to be the pilot, but Sheet Budget shipped it first and became the reference
implementation this app replicates.

GoTrue never hands out a long-lived **Google** access token by itself, so calling the
Sheets/Drive REST APIs directly still needs `lealtek-api`:

1. `GoogleAuthService.signIn()` calls `supabase.auth.signInWithOAuth({ provider: "google", ... })`
   — a full-page redirect through GoTrue to Google. `prompt=consent` is only forced when we
   don't yet know (a local `lealtek:driveConsentGranted` map, keyed by Supabase uuid) that we
   already have a Drive `provider_refresh_token` persisted for this user — Google only
   reliably re-issues one when consent is re-prompted.
2. On the `SIGNED_IN` event (`supabase.auth.onAuthStateChange`, wired in `GoogleAuthService`'s
   constructor), if `session.provider_refresh_token` is present, it's sent to lealtek-api's
   `POST /api/auth/drive-token` (`Authorization: Bearer <supabase access_token>`).
3. `googleApiFetch.ts` (used by `DriveApiClient`/`SheetsApiClient`) calls
   `GoogleAuthService.ensureValidToken()` for every Sheets/Drive request. That resolves via
   lealtek-api's `POST /api/auth/drive-access-token` (same Bearer auth), which reads the
   persisted refresh token and exchanges it with Google server-side. The resulting Google
   access token is cached in memory + sessionStorage (never localStorage) and proactively
   renewed ahead of expiry/on tab focus.
4. `UserInfo` (`authStore.ts`) carries the Supabase `id` (uuid) alongside `name`/`email`/`picture`.
   `spreadsheetStore.ts` keys the spreadsheet-id map by that uuid (`byUserId`), falling back to
   the legacy `byEmail` map for users onboarded before this migration — always go through
   `resolveSpreadsheetId()` rather than reading either map directly.

## Two different tokens for two different callees

This app also calls `lealtek-api` routes that have nothing to do with Google (`/api/ai/*` in
`OpenAiClient.ts`, `/api/tools/link-preview` in `LinkPreviewClient.ts`). Those must **not** use
the Drive access token — they use the Supabase session JWT instead, via
`GoogleAuthService.ensureValidSupabaseToken()` and the `lealtekApiFetch` wrapper
(`src/shared/api/lealtekApiFetch.ts`), kept deliberately separate from `googleApiFetch.ts`
(Drive token, direct `googleapis.com` calls only):

| Callee | Token | Fetch wrapper |
| --- | --- | --- |
| `googleapis.com` (Sheets/Drive) | Google Drive access_token (`ensureValidToken`) | `googleApiFetch.ts` |
| `lealtek-api` (`/api/ai/*`, `/api/tools/*`) | Supabase session JWT (`ensureValidSupabaseToken`) | `lealtekApiFetch.ts` |
| `lealtek-api` (`/api/auth/drive-token`, `/api/auth/drive-access-token`) | Supabase session JWT | raw `fetch` inside `GoogleAuthService` |

Sheet Budget (the reference implementation) doesn't have this split because it never calls
`lealtek-api` for anything other than the Drive token routes above — this app is the first one
in the migration with routes to a backend endpoint that isn't Google-shaped, so the split had
to be decided here rather than just copied.

See also: Sheet Budget's `CLAUDE.md` ("Authentication" section) and `src/services/googleAuth.ts`
for the pilot implementation this one mirrors for the Drive-token half.
