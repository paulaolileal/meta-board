# Architecture decisions

Consolidated index of structural/technical decisions. Entries are short — see the linked
`docs/ai-knowledge/` doc for depth.

## Authentication: Supabase Auth (GoTrue), Drive token kept separate

Sign-in/sign-out and session JWT renewal are owned by Supabase Auth (GoTrue), shared across
the LealTEK ecosystem (agent-board/syncr/pokemon-world/dice-n-tales/home-stock), replacing the
old `lealtek-api` Code+PKCE flow. The Google Drive access_token (needed for direct
`googleapis.com` calls) is a separate concern, still brokered by `lealtek-api`.
Calls to `lealtek-api` itself (`/api/ai/*`, `/api/tools/*`) authenticate with the Supabase
session JWT, not the Drive token — a decision this app had to make since it's the first one in
the migration with non-Google-shaped `lealtek-api` routes.
See [authentication](docs/ai-knowledge/authentication.md) for details.
