# Auth flow (pi-otari)

Otari is an API-key-only provider. No sessions, cookies, OAuth, or middleware; auth is a bearer token against a gateway base URL, plus deployment (region/URL) resolution.

## Key files
- `src/login.ts` — full auth: `otariApiKeyAuth()` (login/resolve), `storedDeployment()`, `verify()`, 421 region redirect (`misdirectedRegion`).
- `src/config.ts` — `loadOtariConfig()` reads `OTARI_API_KEY`/`OTARI_BASE_URL`; `parseBaseUrl()` validation (HTTPS-only except loopback, no embedded creds, requires `/api/v1` prefix); `HOSTED_REGIONS` (otari.ai + EU); `useDeployment()` repoints shared config.
- `src/http.ts` — `request()`: `Authorization: Bearer <token>` when token present, no redirects, abort-signal driven.
- `src/stored-key.ts` — `parseStoredKey()`: plain key or omp JSON `{token, baseUrl}`.
- `src/provider.ts` — registers provider with `auth.apiKey: otariApiKeyAuth(...)`; stored credential wins over env vars.
- `src/subagent-routing.ts` — `apiKey()` resolves token for routing: registry `getProviderAuth("otari")` → `config.token`; errors tell user to `/login otari` or set `OTARI_API_KEY`.
- `src/status.ts` — `isOtariConfigured()` via `modelRegistry.getProviderAuth("otari")` at session start.

## Flow
1. **Login** (`/login otari`): prompt select region (hosted otari.ai / EU / custom gateway URL) → secret prompt for key → `verify()` GETs `{baseUrl}/models` with the key (401/403 = reject; 421 on hosted = key belongs to other region, follow it once; 404 on custom = wrong prefix) → `useDeployment()` → returns `ApiKeyCredential {type:"api_key", key, env:{OTARI_BASE_URL}}`.
2. **Resolve** (per use): stored credential's key + its `OTARI_BASE_URL` win; else `OTARI_API_KEY` env + configured base URL. Each path calls `useDeployment()` so discovery/routing follow the key.
3. **Requests**: `http.request()` sets bearer header; streaming/inference, discovery (`/models`), gateway tools, and subagent routing all share the same config.baseUrl + token.

## Risks/notes
- Region pinning is security-relevant: a hosted key only works in its minting region; 421 handling only trusts known `HOSTED_REGIONS` hosts (no arbitrary redirect).
- Stored credential overrides env vars — a stale `/login` key can shadow a fresh `OTARI_API_KEY`.
