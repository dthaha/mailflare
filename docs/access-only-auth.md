# Access-only browser auth for Mailflare (plan)

**Card:** t_3c842725 · **Decision:** Option 3, owner 2026-12-26 · **Type:** plan only (no source changes)
**Supersedes:** fork rollout plan decision D6 ("no Cloudflare Access" because of JMAP / app-password clients). That reason is stale: Access only has to cover the browser; API keys keep working for JMAP, `/api/v1` and `/mcp`.

**Revision 2 (2026-12-26):** amended after an independent review. Changes: §4.1/§4.2/§9 pre-0044 `users` INSERT needs a placeholder `password_hash`; §4.5 legacy backup `includedTables` validation; §5.4 CSRF and the Access `CF_Authorization` cookie (`same_site_cookie_attribute`); §7.5 missing `resetEmail` reads; §7.7/§8 corrections.

## 0. Summary of decisions

| Topic | Decision |
| --- | --- |
| Browser identity | Cloudflare Access, self-hosted application with a **hostname (`public`) destination** for `mail.hafamily.tech` (not the Worker destination: Worker-destination Access returns 403 on WebSocket upgrades). Update the existing lockdown app **in place** so its AUD stays `28d2ba9a0bfaf752acc6845ab4755dbfb60d549dc229db6748514d78a8317569`. |
| Token source | `Cf-Access-Jwt-Assertion` request header; `CF_Authorization` cookie fallback for the WebSocket upgrade and any request where Access does not inject the header. Never trust `Cf-Access-Authenticated-User-Email` (unsigned). |
| JWT verification | WebCrypto RS256 (`RSASSA-PKCS1-v1_5` + SHA-256) against the team JWKS `https://hafamily-prod.cloudflareaccess.com/cdn-cgi/access/certs`. **No new dependency** (do not add `jose`). Checks `alg`, signature, `iss`, `aud`, `exp`, `nbf`, `type`, `email`. |
| Config | `wrangler.jsonc` `vars`: `ACCESS_TEAM_DOMAIN=https://hafamily-prod.cloudflareaccess.com`, `ACCESS_AUD=28d2ba9a0bfaf752acc6845ab4755dbfb60d549dc229db6748514d78a8317569`, declared in `env.d.ts`. |
| User mapping | Keep `users` rows (25 FK columns reference `users.id`). Match verified `email` → `users.email` (lower-cased); auto-provision on first sight; first user becomes `admin`, later ones `user`; `disabled` users are rejected. |
| Gate | Rewrite `getCurrentUser` / `requireUser` in `src/lib/auth/cookies.ts` on top of a new framework-free `src/lib/auth/access.ts`. All 83 API files keep their call signature (every caller already passes a `Request`). |
| API-key routes | `/api/v1/*`, `/jmap`, `/jmap/*`, `/.well-known/jmap`, `/mcp` become Access **public path overrides** so they skip Access and keep API-key auth unchanged (`authenticateApiKey`, `authenticateApiRequest`, `authenticateMcpRequest`). `email`/`queue`/`scheduled` handlers are not HTTP and stay outside Access. |
| Deleted | Password/session/MFA/reset API routes, pages and clients, `src/lib/auth/{password,session,mfa,mfa-types,totp,login-challenge,password-reset,password-reset-utils,recovery-codes,rate-limit,turnstile}`, tables `sessions`, `password_reset_tokens`, `mfa_recovery_codes`, `login_challenges`, and `users` columns `password_hash`, `reset_email`, `totp_secret`, `totp_enabled`, `totp_confirmed_at`. |
| Migration | `drizzle/migrations/0044_access_only_auth.sql`. Also update the backup/restore lists in `src/lib/backups/export.ts` / `table-groups.ts` / `types.d.ts` and make pre-0044 backups restore into the new schema (AGENTS.md requirement). |
| Tests | Extend `tests/manual-dns-mode.test.mjs` with source-level invariants; add `tests/access-auth.test.mjs` for WebCrypto verification and user mapping; fix `tests/agent-email-tools.test.mjs`; prune `tests/eslint-baseline.txt`. |
| Rollout | Vars + Access-reading code → deploy → swap Access app from deny-all to allow (owner-only policy first) → verify browser / JMAP / API / MCP / WebSocket → follow-up card deletes dead auth + applies migration → widen policy to `email_domain hafamily.tech`. |

---

## 1. Verified current state

Facts below were re-checked in the worktree `/home/hermes/repos/mailflare/.worktrees/t_3c842725` (commit `a646162`) and against the live Cloudflare account on 2026-12-25/26.

### 1.1 App auth code

| Fact | Evidence |
| --- | --- |
| Single browser gate | `getCurrentUser` / `requireUser` in `src/lib/auth/cookies.ts` (28 lines). It reads `Authorization: Bearer` (browser `authFetch` sends a session token from `localStorage`) or the `ep_session` cookie via `getUserFromSession` (`src/lib/auth/session.ts`). |
| API gate wrapper | `requireSessionUser(env, request)` in `src/lib/api/auth.ts` calls `getCurrentUser` and returns a 401 JSON response instead of throwing. |
| Gate callers | 83 files under `src/app/api/**` call the gate: 65 call `getCurrentUser`/`requireUser` directly, 18 call `requireSessionUser` (117 call expressions in those 83 files; 119 including the two internal helper calls in `src/lib/api/auth.ts:20` and `src/lib/auth/cookies.ts:25`). **Every one passes a `Request`** (`request` in 115 of the API-file calls, `_request` in `src/app/api/calendar/events/[eventId]/route.ts:33` and `src/app/api/messages/[messageId]/star/route.ts:15`). No server component calls it; the only non-API callers are the two helpers themselves. |
| 4th auth entry point | `worker.ts` lines 11-12 and 35 handle `/api/realtime` with `getUserFromSession(env, getSessionTokenFromRequest(request))` (cookie `ep_session` only, `src/lib/realtime/utils.ts`). |
| Auth helpers | 22 files in `src/lib/auth/`. Sessions: `src/lib/auth/session.ts` (`SESSION_COOKIE = "ep_session"`, 30 days, SHA-256 token hash). Password: `src/lib/auth/password.ts` (bcrypt cost 12). MFA: `mfa.ts`, `mfa-types.d.ts`, `totp.ts`, `recovery-codes.ts`, `login-challenge.ts`. Reset: `password-reset.ts`, `password-reset-utils.ts`. Also `rate-limit.ts` (uses `LOGIN_RATE_LIMIT`), `turnstile.ts`, `activity.ts`, `admin.ts`, `origin.ts`, `setup.ts`, `setup-utils.ts`, `client.ts`/`client-types.d.ts`, `cookies.ts`, `logout.ts`, `types.d.ts`. |
| Auth API routes | 7 files: `src/app/api/auth/{login,logout,me,register}/route.ts`, `src/app/api/auth/mfa/verify/route.ts`, `src/app/api/auth/password-reset/{request,confirm}/route.ts`. Plus `src/app/api/settings/password/{route,types.d,utils}.ts` and `src/app/api/settings/mfa/{route,enroll,confirm,disable,recovery-codes}/route.ts`. |
| Auth pages | 6 directories under `src/app/(auth)/`: `login`, `setup`, `register`, `onboarding`, `forgot-password`, `reset-password`. `src/app/(auth)/setup/page.tsx` renders `RegisterClient` while `hasAdminAccount()` is false and `OnboardingClient` once an admin exists and no primary domain exists. `src/app/(auth)/onboarding/page.tsx` redirects to `/setup`. |
| Client-side session state | `src/lib/auth/client.ts`: `localStorage["mailflare-session-token"]`, `getClientSessionToken`, `setClientSessionToken`, `clearClientSessionToken`, `getAuthHeaders`, `authFetch`, `persistAuthSession`, `AUTH_SESSION_CHANGED_EVENT`. Imported by 63 files. `authFetch` attaches `Authorization: Bearer <token>` and redirects to `/login` on 401 (line 55). |
| `/setup` is open | `hasAdminAccount()` (`src/lib/auth/setup.ts`) is false on the deployed D1 and `verifyTurnstileToken()` returns `true` when `TURNSTILE_SECRET_KEY` is unset (`src/lib/auth/turnstile.ts:13-14`). `POST /api/setup/prepare` applies migrations and `POST /api/auth/register` creates the first admin. |
| Schema | `src/db/schema/index.ts`: `users` (lines 5-27: `email` unique, `resetEmail`, `forwardingEmail`, `passwordHash` not-null, `name`, `avatarKey`, `role`, `disabled`, `canManageMailboxes`, `keyboardShortcutsEnabled`, `spamProtectionEnabled`, `totpSecret`, `totpEnabled`, `totpConfirmedAt`, `createdByUserId`, `createdAt`), `sessions` (483), `passwordResetTokens` (496), `mfaRecoveryCodes` (514), `loginChallenges` (535). `schema` object at line 752 includes `sessions`. |
| FK dependency | `grep -c "references(() => users.id" src/db/schema/index.ts` = **25** columns (domains, mailboxes, mailbox_access, contacts, folders, api_keys, messages, spam_feedback, outbound_jobs, email_templates, calendar_events, routing_rules, webhooks, sessions, password_reset_tokens, mfa_recovery_codes, login_challenges, audit_logs ×2, backups, mailbox_agent_settings, agent_conversations, agent_jobs, agent_send_approvals). |
| API-key auth (separate) | `src/lib/api/key-auth.ts` (`authenticateApiKeyValue`, `authenticateApiRequest`), `src/lib/api/admin-auth.ts`, `src/lib/api-keys.ts` (bcrypt cost 10). Used by `src/app/api/v1/**`, `src/lib/jmap/handler.ts`, `src/lib/mcp/auth.ts`. |
| bcrypt | `bcryptjs` is imported by `src/lib/api-keys.ts` (API keys, must stay) and `src/lib/auth/password.ts` (delete). `package.json` lines 71 (`bcryptjs`) and 98 (`@types/bcryptjs`) must stay for API keys. |
| Other auth deps | `qrcode` is imported only by `src/lib/auth/mfa.ts` (`src/lib/auth/mfa.ts:2,30`); `@types/qrcode` only supports it. `TURNSTILE_SECRET_KEY` / `NEXT_PUBLIC_TURNSTILE_SITE_KEY` are only read by turnstile code, `package.json` bindings docs and `env.d.ts`. `LOGIN_RATE_LIMIT` is only used by `src/lib/auth/rate-limit.ts`. |
| Client auth event users | `AUTH_SESSION_CHANGED_EVENT`: `src/components/providers.tsx` (lines 11, 38-39), `src/components/mailbox-provider.tsx` (18-19, 103-104), `src/app/(dashboard)/use-assistant-availability.ts` (4, 29, 34), `src/hooks/use-message-polling.ts` (3-4, 202, 212). `getClientSessionToken`: `src/app/page.tsx` (6, 17), `src/components/mailbox-provider.tsx` (64, 68, 88), `src/components/mailbox-provider-utils.ts` (1, 5-7, 35-40, 62, 69), `src/hooks/use-message-polling.ts` (36, 102, 110, 133, 141, 153, 194). |
| Backups | `src/lib/backups/export.ts` line 5 `BACKUP_TABLES` and line 11 `REQUIRED_BACKUP_TABLES` include `sessions`, `password_reset_tokens`, `mfa_recovery_codes`, `login_challenges`; `src/lib/backups/table-groups.ts` line 4 lists them in the `accounts` group; `src/lib/backups/types.d.ts` line 4 unions them in `DatabaseBackupTable`. `createInsertStatement` (export.ts, near line 136) inserts every key of each row verbatim. |

### 1.2 Live Cloudflare Access state (read-only API reads)

- Team domain: `hafamily-prod.cloudflareaccess.com` (org "Hafamily"). IdPs: `family-id` (OIDC), `Zitadel Cloud` (OIDC), one-time PIN.
- JWKS endpoint: `GET https://hafamily-prod.cloudflareaccess.com/cdn-cgi/access/certs` → HTTP 200, `{ keys: [ {kid, kty:"RSA", alg:"RS256", use:"sig", e:"AQAB", n}, {…} ], public_cert, public_certs }` — two RSA keys, exactly as documented at <https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/>.
- The lockdown app (`GET /accounts/{account_id}/access/apps/2fa70eac-dfbc-4ea4-aa57-c02febe77d3d`):

```json
{
  "id": "2fa70eac-dfbc-4ea4-aa57-c02febe77d3d",
  "type": "self_hosted",
  "name": "mailflare - lockdown (deny all)",
  "aud": "28d2ba9a0bfaf752acc6845ab4755dbfb60d549dc229db6748514d78a8317569",
  "destinations": [{ "type": "worker", "worker_id": "b5c01dbb04f14219b09ab18c23476e1e" }],
  "policies": [{
    "id": "c3d6dd0c-7598-46ef-9293-e52358460692",
    "name": "Deny everyone",
    "decision": "deny",
    "include": [{ "everyone": {} }],
    "precedence": 1
  }],
  "session_duration": "24h",
  "allowed_idps": [],
  "app_launcher_visible": true,
  "enable_binding_cookie": false,
  "http_only_cookie_attribute": true
}
```

- Reference apps in the same account:
  - `Hafamily Agent` (id `1ca0b694-9c72-4453-b989-cf1ce59665b9`, aud `a0260c75287fa06b6f8db476d01385b2fde674e08537aeb015b161659d4a28aa`): destinations `public: agent.hafamily.tech` + `worker: 7fd4afc319904bc5abd3cdfb5b7d437c`; reusable policy `AllHFTECH` (id `08a52c69-60e2-4f8f-b4fd-10afd3ab59c9`) `allow email_domain hafamily.tech`; `session_duration: "24h"`.
  - `pamaf - Cloudflare Workers` (id `b8b52b7d-310b-4318-80f0-98c5b8f6469d`): two `public` destinations in one app (`pamaf.dha02.workers.dev`, `pamaf.hafamily.tech`) — confirms a single app can carry several public hostnames and one AUD.
- Platform limits (verified from Cloudflare docs and the cloudflare-docs issue #31885): Worker-destination Access returns 403 on every request with `Upgrade: websocket`; Static Assets Workers do not receive `ctx.access` (mailflare declares `assets`/`ASSETS`, 205 assets). The documented workaround is exactly this plan's shape: point the Access app at the public hostname and update it **in place** so the `aud` is preserved; then verify `Cf-Access-Jwt-Assertion` in the Worker.
- Next.js version 16.3.3 (`node_modules/next/package.json`): the comment in `src/lib/api/auth.ts:18-22` is accurate — a thrown error in a route handler rethrows and becomes HTTP 500 (`node_modules/next/dist/server/route-modules/app-route/module.js` lines 464-499, 647-651); only redirects and `notFound()`-style errors are special-cased.

---

## 2. Trust boundary

### 2.1 Access application

Target shape (same app, same AUD):

| Field | Current | Target |
| --- | --- | --- |
| name | `mailflare - lockdown (deny all)` | `mailflare` |
| aud | `28d2ba9a0bfaf752acc6845ab4755dbfb60d549dc229db6748514d78a8317569` | unchanged (in-place update) |
| destinations | `[{ "type": "worker", "worker_id": "b5c01dbb04f14219b09ab18c23476e1e" }]` | `[{ "type": "public", "uri": "mail.hafamily.tech", "overrides": [...] }]` (optionally a second `public` destination for `mailflare.dha02.workers.dev`) |
| policies | `Deny everyone` (`c3d6dd0c-7598-46ef-9293-e52358460692`) | `Allow` `email: dha@hafamily.tech` first; after the admin/onboarding exists, `Allow email_domain: hafamily.tech` (mirrors `Hafamily Agent`). Delete the deny policy. |
| session_duration | `24h` | keep `24h` or raise to `720h` (30 days) — see open question (h) |
| allowed_idps | `[]` (all) | unchanged |
| cookie settings | `enable_binding_cookie: false`, `http_only_cookie_attribute: true`, `same_site_cookie_attribute` unset | **set `same_site_cookie_attribute: "lax"`** (the Access cookie becomes the app credential — see §5.4); keep `enable_binding_cookie: false`, `http_only_cookie_attribute: true` |

Why the hostname destination, not the worker destination:

- Worker-destination Access answers HTTP 403 to any request carrying `Upgrade: websocket` before evaluating policy (cloudflare-docs issue #31885). Mailflare's `/api/realtime` is a WebSocket to `RealtimeHub` (`worker.ts` lines 27-44, `src/lib/realtime/hub.ts`).
- Static Assets Workers (`ASSETS`, `wrangler.jsonc` lines 24-27) never receive `ctx.access`, so the Worker must verify the JWT itself anyway; the hostname destination is the one that supports both HTTP and WebSocket.

Public path overrides (the "API-key routes stay outside Access" requirement). Add `overrides` to the `public` destination (`PUT /accounts/{account_id}/access/apps/{app_id}`):

```json
{
  "type": "public",
  "uri": "mail.hafamily.tech",
  "overrides": [
    { "path_pattern": "/api/v1/*", "behavior": "public" },
    { "path_pattern": "/jmap", "behavior": "public" },
    { "path_pattern": "/jmap/*", "behavior": "public" },
    { "path_pattern": "/.well-known/jmap", "behavior": "public" },
    { "path_pattern": "/mcp", "behavior": "public" }
  ]
}
```

- Pattern semantics (Cloudflare changelog 2026-12-09 "Make paths public without a standalone Access Bypass app"; `PUT` destination field `overrides`, shape `{ path_pattern, behavior: "public" }`): exact matches do not include a trailing slash or subpaths, so `/.well-known/jmap` and `/mcp` are exact and `/api/v1/*` / `/jmap/*` cover everything below them (including `/jmap/session`, `/jmap/api`, `/jmap/upload/...`). Add both `/jmap` and `/jmap/*` because the catch-all `src/app/jmap/[[...segments]]/route.ts` also matches `/jmap`.
- A request matching a public override receives **no** `Cf-Access-Jwt-Assertion` header and skips Access policy. The API-key routes must therefore never call the Access gate (they do not).
- Matching is case-insensitive and `%2F` is not a separator (per Cloudflare's testing); the origin still requires a valid API key on every public path, so an unexpectedly-public extra path can only reach an API-key handler that returns 401 without a key.
- Up to 25 overrides per destination; 5 are used here.
- Do **not** put `/api/realtime` in the override list.
- Alternative if the owner prefers a second Access app instead of overrides: a `self_hosted` app per path with policy `Bypass → Everyone`. Public path overrides are the current, single-app mechanism; choose them unless the API rejects `overrides`.

What stays outside Access:

| Surface | Files | Auth |
| --- | --- | --- |
| `/api/v1/*` (accounts, domains, mailboxes, messages, send) | `src/app/api/v1/**` (9 route files) | `authenticateApiKey` / `authenticateAdminApiKey` (`src/lib/api/key-auth.ts`, `src/lib/api/admin-auth.ts`); Bearer API key |
| `/jmap`, `/jmap/*` | `src/app/jmap/[[...segments]]/route.ts`, `src/lib/jmap/handler.ts` | `authenticateApiRequest`: `Authorization: Bearer <key>` or HTTP Basic with the key as password |
| `/.well-known/jmap` | `src/app/.well-known/jmap/route.ts` → `handleJmapRequest` | 301 to `/jmap/session`, which requires an API key |
| `/mcp` | `src/app/mcp/route.ts`, `src/lib/mcp/auth.ts` | `authenticateMcpRequest` (Bearer MCP key); host check against `env.APP_URL` at `src/app/mcp/route.ts:11` |
| `email`, `queue`, `scheduled` handlers | `worker.ts` lines 49-135 | Not HTTP; Access never applies |
| `/cdn-cgi/access/*` | Cloudflare edge | Managed by Access (login / logout) |

Note on `workers.dev` and preview URLs: the lockdown app currently also covers `mailflare.dha02.workers.dev` and previews because its destination is the Worker. After the in-place switch to a `public` destination, those hostnames are no longer fronted by Access. That is safe because the Worker verifies a signed Access JWT (forged or missing tokens are rejected), but static assets and the HTML shell are public there. Recommendation: add `mailflare.dha02.workers.dev` as a second `public` destination of the same app (same AUD, same policy, optional same overrides) so the old coverage is not silently dropped; preview URLs (`*-mailflare.dha02.workers.dev`) stay un-gated at the edge and are rejected by the Worker's JWT check.

### 2.2 Policy

- Initial policy while `/setup` has not run: `Allow` `email` = `dha@hafamily.tech` only. Never widen to `email_domain: hafamily.tech` before the first admin row exists, because the old `/setup` (and any first-login auto-provision) is first-come-first-served.
- After the admin exists and onboarding is complete: switch to `Allow email_domain hafamily.tech` to mirror `Hafamily Agent`. Do not edit the shared reusable policy `AllHFTECH` (`08a52c69-60e2-4f8f-b4fd-10afd3ab59c9`) because `Hafamily Agent` and `pamaf` use it too; create an app-scoped policy (or a new reusable policy) on the mailflare app.
- Delete the deny-all policy. Access is deny by default; an `Allow` policy alone is the allow list.

### 2.3 App-side fail-closed rule

The Worker's verification is the security boundary, not Access alone: `mailflare.dha02.workers.dev` and previews can be reached without Access, and a stolen or replayed token must still fail signature/audience/issuer/expiry checks. If `ACCESS_TEAM_DOMAIN` or `ACCESS_AUD` is missing in production, the resolver returns `null` (fail closed) and logs an error; there is no bypass flag.

---

## 3. Identity resolver

New file: `src/lib/auth/access.ts` (framework-free: it must be importable from both Next route handlers and `worker.ts`, so it must **not** import `next/headers`).

### 3.1 Config

`wrangler.jsonc` `vars`:

```jsonc
"vars": {
	"APP_URL": "https://mail.hafamily.tech",
	"ACCESS_TEAM_DOMAIN": "https://hafamily-prod.cloudflareaccess.com",
	"ACCESS_AUD": "28d2ba9a0bfaf752acc6845ab4755dbfb60d549dc229db6748514d78a8317569",
},
```

`env.d.ts`:

```ts
/** Cloudflare Access team domain, e.g. https://hafamily-prod.cloudflareaccess.com. Required in production. */
ACCESS_TEAM_DOMAIN?: string;
/** Access application audience (AUD) tag for the mailflare Access app. Required in production. */
ACCESS_AUD?: string;
/** Local development only (.dev.vars): act as this email when no Access JWT is present. */
ACCESS_DEV_EMAIL?: string;
```

`ACCESS_AUD` is the existing lockdown app's AUD; because the rollout updates the app in place it does not change. If the owner instead creates a second app and deletes the lockdown app, the new AUD must be put in `wrangler.jsonc` and redeployed before the swap. The AUD is not a secret (it is inside every Access JWT).

### 3.2 API

```ts
// src/lib/auth/access.ts
export const ACCESS_JWT_HEADER = "Cf-Access-Jwt-Assertion";
export const ACCESS_JWT_COOKIE = "CF_Authorization";

export type AccessIdentity = {
  /** Verified email from the JWT, lower-cased. */
  email: string;
  /** Access `sub` claim (empty for service tokens; those have no email and are rejected). */
  sub: string;
  /** JWT `name` when present; otherwise undefined (caller falls back to the email local part). */
  name?: string;
};

export type AccessJwk = JsonWebKey & { kid?: string; alg?: string; use?: string };

/** All candidate tokens: the header first, then every CF_Authorization cookie value. */
export function getAccessTokens(request: Request): string[];

/** Header token, or the first CF_Authorization cookie value. */
export function getAccessToken(request: Request): string | undefined;

/**
 * Pure verification seam (unit-testable with a generated RSA keypair + JWKS):
 * checks header alg, RS256 signature against the JWKS key with matching kid,
 * then iss, aud, exp, nbf, type and email.
 */
export async function verifyAccessToken(
  token: string,
  jwks: AccessJwk[],
  options: { teamDomain: string; aud: string; now?: number },
): Promise<AccessIdentity | null>;

/** Reads the header (or CF_Authorization cookie), verifies it, returns the identity or null. */
export async function getAccessIdentity(
  request: Request,
  env: CloudflareEnv,
): Promise<AccessIdentity | null>;

/** Verifies the Access identity and maps it to a users row (auto-provisioning on first sight). */
export async function getAccessUser(
  env: CloudflareEnv,
  request: Request,
): Promise<typeof users.$inferSelect | null>;
```

### 3.3 Token source

1. If `Cf-Access-Jwt-Assertion` is present and non-empty, it is the only candidate: if it fails verification, return `null` (do not fall back to the cookie). Fail closed.
2. Otherwise parse the `Cookie` header: split on `;`, collect every `CF_Authorization=<value>` (there can be more than one path-scoped cookie), `decodeURIComponent` each non-empty value, and try them in order; the first that verifies wins.
3. The unsigned `Cf-Access-Authenticated-User-Email` header is never used for authentication (it may be logged only).

### 3.4 Verification algorithm (`verifyAccessToken`)

1. Split the token on `.`; require exactly 3 non-empty parts: `headerPart.payloadPart.signaturePart`.
2. Base64url-decode + JSON-parse the header. Require `alg === "RS256"` and `typeof kid === "string"` (reject `none`, `HS256`, etc.).
3. Pick the JWK(s) from the JWKS with the matching `kid`, `kty === "RSA"` and (`use` absent or `"sig"`), and (`alg` absent or `"RS256"`). If none match, refetch the JWKS once (see 3.5) and retry; otherwise fail.
4. Import the JWK (cache by `kid` + `n`):
   `crypto.subtle.importKey("jwk", { kty: "RSA", n: jwk.n, e: jwk.e }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"])` and verify with `crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, base64urlToBytes(signaturePart), new TextEncoder().encode(`${headerPart}.${payloadPart}`))`.
   (`importKey` may also be given the whole JWK; passing only `kty`, `n`, `e` avoids `key_ops` mismatches.)
5. Base64url-decode + JSON-parse the payload; require an object and:
   - `iss === teamDomain` (compare against the normalized `ACCESS_TEAM_DOMAIN` with trailing slashes stripped; docs: `https://<team>.cloudflareaccess.com`).
   - `aud` equals `ACCESS_AUD` or (the documented shape) is an array containing `ACCESS_AUD`.
   - `typeof exp === "number" && exp > now` (seconds; `now = Math.floor(Date.now() / 1000)`).
   - `nbf === undefined || (typeof nbf === "number" && nbf <= now)`.
   - `type === "app"` (rejects `org` global-session tokens).
   - `typeof email === "string" && email.includes("@")` (service tokens have `sub: ""` and no email, so they are rejected).
   - Optional `name`: use only if a non-empty string.
6. Return `{ email: email.trim().toLowerCase(), sub: typeof sub === "string" ? sub : "", name }`.

### 3.5 JWKS fetch and cache

- URL: `${teamDomain}/cdn-cgi/access/certs` (live shape verified in §1.2: `{ keys: [ JWK… ], public_cert, public_certs }`).
- Module-level cache `Map<string, { fetchedAt: number; keys: AccessJwk[] }>` keyed by team domain; TTL 6 hours (`JWKS_TTL_MS = 6 * 60 * 60 * 1000`). Cloudflare rotates the signing key every 6 weeks and keeps the previous key valid for 7 days, so 6 hours is far inside the rotation window and costs one subrequest per isolate per 6 hours.
- Unknown `kid`: force one refetch if the last fetch attempt is older than 60 seconds (`JWKS_MIN_REFRESH_MS`) to cover a rotation; never refetch on every request (prevents an unauthenticated request storm from hammering the certs endpoint).
- Coalesce concurrent fetches with an in-flight `Promise` map; cache the imported `CryptoKey` by `kid:n`.
- Fetch failure or non-2xx: log once with `console.error("Access JWKS fetch failed", …)`, return `null` (fail closed), and do not update `fetchedAt` so the next request retries.
- `fetch` in the Workers runtime uses the existing `global_fetch_strictly_public` flag; the team domain is a public https URL. No `cf: { cacheTtl }` is required; Workers `fetch` does not use the HTTP cache by default.
- No D1/cache-API storage: per-isolate memory is enough; a cold isolate costs one fetch.

### 3.6 Dev/test story (no bypass flag in prod)

- **Local dev (`npm run dev` / vite dev)**: put `ACCESS_DEV_EMAIL=dha@hafamily.tech` in `.dev.vars` (gitignored; document in `.dev.vars.example`). `getAccessIdentity` checks it only when `process.env.NODE_ENV !== "production"` (the same guard pattern as `src/app/api/seed/route.ts:7`) and no JWT candidate was present. Return `{ email: ACCESS_DEV_EMAIL.toLowerCase(), sub: "dev:" + email }`. Vite's production build (`npm run build`, what Workers Builds runs) defines `process.env.NODE_ENV` as `"production"`, so the branch is dead in every deployed build; a `preview` build has the same production value.
- **Do not add an `access.dev` block to `wrangler.jsonc`.** `access.dev` only populates `ctx.access` (`{ aud, identity: { email } }`) for local development; it does not sign or inject a `Cf-Access-Jwt-Assertion` header, and Static Assets Workers do not receive `ctx.access` anyway. It would suggest a seam the resolver cannot use.
- **Tests**: call the pure `verifyAccessToken(token, jwks, { teamDomain, aud, now })` with an RSA keypair generated by Node's WebCrypto and a JWKS built from the exported public JWK (no network, no bypass). `getAccessIdentity` can be tested with a stubbed `globalThis.fetch`, or simply not called in unit tests. `getAccessUser` is tested against `tests/helpers/d1-sqlite.mjs` with the real migrations (see §8.2).
- No `SKIP_AUTH`, `BYPASS_ACCESS`, or "if env missing allow" behavior anywhere. Missing config = `null` = unauthenticated.

---

## 4. User mapping

### 4.1 Keep `users`, strip it

`users` stays because 25 columns in `src/db/schema/index.ts` reference `users.id`. Remaining columns after the change:

`id`, `email` (unique), `forwarding_email`, `name`, `avatar_key`, `role`, `disabled`, `can_manage_mailboxes`, `keyboard_shortcuts_enabled`, `spam_protection_enabled`, `created_by_user_id`, `created_at`.

Dropped columns: `password_hash`, `reset_email`, `totp_secret`, `totp_enabled`, `totp_confirmed_at`.

Dropped tables: `sessions`, `password_reset_tokens`, `mfa_recovery_codes`, `login_challenges`.

Exact migration: `drizzle/migrations/0044_access_only_auth.sql` (next number after `0043_cloud_attachment_links.sql`):

```sql
-- Cloudflare Access is the only browser sign-in. users rows stay: 25 columns in
-- src/db/schema/index.ts reference users.id. Local password, reset and MFA storage goes away.
DROP TABLE `sessions`;
DROP TABLE `password_reset_tokens`;
DROP TABLE `mfa_recovery_codes`;
DROP TABLE `login_challenges`;
ALTER TABLE `users` DROP COLUMN `password_hash`;
ALTER TABLE `users` DROP COLUMN `reset_email`;
ALTER TABLE `users` DROP COLUMN `totp_secret`;
ALTER TABLE `users` DROP COLUMN `totp_enabled`;
ALTER TABLE `users` DROP COLUMN `totp_confirmed_at`;
```

- D1 supports `ALTER TABLE ... DROP COLUMN` (SQLite 3.35+; cf. Cloudflare D1 docs). None of the dropped columns is indexed or used by a trigger; the only `users` index is `users_email_unique` (`drizzle/migrations/0000_flowery_smasher.sql`) and `users_created_by_idx` (`0004_add_accounts.sql`), both on kept columns.
- Do **not** rebuild the `users` table: 25 FK children reference it, and a rebuild would need `PRAGMA defer_foreign_keys` and careful ordering. `DROP COLUMN` avoids that.
- `ALTER TABLE ... DROP COLUMN` works on every existing table state here, so no conditional SQL is needed. The bundle generator (`scripts/generate-migration-bundle.mjs`) reads every `drizzle/migrations/*.sql` sorted, so no journal edit is needed (0041-0043 are also absent from `_journal.json`).
- Applying: `/setup` on a fresh D1, or the **Update database** button in the Admin settings overview (`src/app/(admin)/admin/page.tsx:94` → `src/components/admin-update-card.tsx:169` → `POST /api/admin/migrations` → `applyPendingMigrations`, `src/lib/migrations/service.ts`) on the live D1. (The card says "Admin > General"; the button is currently on `/admin`, the Admin settings overview — `AdminUpdateCard` is imported only by `src/app/(admin)/admin/page.tsx`.) `POST /api/admin/migrations` requires an admin Access identity and an `Origin` header equal to the request origin (`src/app/api/admin/migrations/utils.ts:7-9`), so a manual curl must send both the Access token/cookie and `Origin: https://mail.hafamily.tech`.
- Deploy order safety: the new code never selects the dropped columns (the Drizzle schema no longer defines them), so **reads** run correctly against the pre-0044 schema until the migration is applied. **Writes to `users` are not safe before 0044**: `users.password_hash` is `NOT NULL` in the pre-0044 schema (`src/db/schema/index.ts:10`), so an `INSERT INTO users` that omits it fails with `NOT NULL constraint failed: users.password_hash` (reproduced on the migrated local D1 with the planned statements). Until 0044 is applied, `getAccessUser`'s auto-provision insert must include a placeholder `password_hash` (§4.2). The reverse order is unsafe too (old code selects all schema columns), so always deploy code before applying the migration, and take a D1 backup / Time Travel bookmark first.

`src/db/schema/index.ts` edits:

- `users`: remove `resetEmail`, `passwordHash`, `totpSecret`, `totpEnabled`, `totpConfirmedAt` (lines 8-10 and 19-22).
- Delete `sessions` (483-493), `passwordResetTokens` (496-508), `mfaRecoveryCodes` (514-527), `loginChallenges` (535-543).
- Remove `sessions` from the `schema` export object (line 752).

### 4.2 Auto-provision on first sight

`getAccessUser(env, request)`:

1. `const identity = await getAccessIdentity(request, env); if (!identity) return null;`
2. `const email = identity.email.trim().toLowerCase();` (stored and matched lower-case; existing rows were created lower-case by the old register/accounts routes).
3. `SELECT * FROM users WHERE email = ? LIMIT 1`.
   - If the `users` table is missing (fresh D1), catch `isMissingUsersTableError(error)` from `src/lib/auth/setup-utils.ts`, run `await applyPendingMigrations(env.DB)` (`src/lib/migrations/service.ts`), and retry the select once.
4. If the row exists: if `user.disabled` → return `null` (reject). Otherwise return the row (do not touch `role` or `disabled`).
5. If no row exists, provision:
   - `const firstAdmin = !(await hasAdminAccount(env));` (`src/lib/auth/setup.ts`, falls back to `false` on missing table).
   - `const name = identity.name?.trim() || email.split("@")[0];`
   - `await db.insert(users).values({ id: newId("usr"), email, name, role: firstAdmin ? "admin" : "user", passwordHash: "!access:" + crypto.randomUUID() }).onConflictDoNothing();` (`users.email` is unique; `onConflictDoNothing` makes concurrent first requests from the same browser (AuthGuard `/api/auth/me`, sidebar `/api/auth/me`, mailbox provider `/api/mailboxes`) idempotent). The placeholder `passwordHash` is required while the pre-0044 schema is live (`password_hash` is `NOT NULL`, `src/db/schema/index.ts:10`); no login path can read it after the swap. It is only needed while the column exists: phase 1 (rollout step 1, schema unchanged) writes it; the commit that lands migration 0044 drops the field from the Drizzle schema and from this insert, so 0044 must be applied as soon as that build is green (§9 step 4). Optionally use a single `INSERT ... SELECT ... CASE WHEN EXISTS (SELECT 1 FROM users WHERE role = 'admin') THEN 'user' ELSE 'admin' END` statement if the two-admin race matters; behind an owner-only Access policy it does not.
   - Re-select by email; if still null, return `null`.
   - Record `recordAuthActivity(env, { action: "auth.login", userId: user.id, request })` (`src/lib/auth/activity.ts`, already swallows failures) so Admin → Activity keeps recording the first sign-in (metadata: `ipAddress`, `city`, `country`, `device`, `platform`, `userAgent` from `getAuthActivityMetadata`). Logout activity is no longer recorded (Access owns logout).
   - Return the row. Default column values apply for the rest (`can_manage_mailboxes: false`, `keyboard_shortcuts_enabled: true`, `spam_protection_enabled: true`, `created_at` now).

### 4.3 Disabled users and out-of-policy emails

- `users.disabled = true` → `getAccessUser` returns `null`; `requireSessionUser` returns `401 {"error":"Unauthorized"}`; `requireUser` throws `Unauthorized`; `/api/realtime` returns 401. Existing behavior is preserved (`cookies.ts` previously did `user?.disabled ? null : user`).
- Email not allowed by Access: Access blocks before the request reaches the Worker. The resolver does not duplicate the allow list; it must reject when the header/cookie is missing or invalid (returns `null`). There is no implicit allow when config is missing.
- Emails allowed by Access but with no `users` row are provisioned per §4.2 (this is the replacement for `/register`).

### 4.4 Type changes

- `src/lib/auth/types.d.ts` `SessionUser`: remove `resetEmail` and `passwordHash` (fields at lines 6 and 8). Keep `id`, `email`, `forwardingEmail`, `name`, `role`, `disabled`, `canManageMailboxes`, `keyboardShortcutsEnabled`, `spamProtectionEnabled`, `createdByUserId`, `createdAt`.
- `getCurrentUser` returns `typeof users.$inferSelect | null`, so the returned object matches the stripped `users` type. All `SessionUser` consumers (`src/lib/user.ts`, `src/lib/domains/routing-rules.ts`, `src/lib/mailboxes/access.ts`, `src/lib/agent/*`, `src/lib/email/*`, `src/lib/spam/feedback.ts`, `src/lib/mcp/types.d.ts`) use structural subsets (`Pick<…>`) and never read the two removed fields (verified by grep for `passwordHash`/`resetEmail`), so removing them only breaks the deleted auth code and the files listed in §7.5.

### 4.5 Backup/restore compatibility (AGENTS.md)

- `src/lib/backups/export.ts`: remove `"sessions"`, `"password_reset_tokens"`, `"mfa_recovery_codes"`, `"login_challenges"` from `BACKUP_TABLES` (line 5) and `"sessions"` from `REQUIRED_BACKUP_TABLES` (line 11). `assertBackupTablesCoverDatabase` then matches the post-0044 database.
- `src/lib/backups/table-groups.ts`: remove the four from the `accounts` group (line 4).
- `src/lib/backups/types.d.ts`: remove the four from the `DatabaseBackupTable` union (line 4).
- **Old backups must still restore.** A backup document taken before 0044 contains rows for the dropped tables and `users` rows with `password_hash`, `reset_email`, `totp_secret`, `totp_enabled`, `totp_confirmed_at`. Two layers break, not one:
  1. **Validation rejects the document first.** `exportBackup` always writes `includedTables` (`src/lib/backups/export.ts:72`), and `isDatabaseBackupDocument` (`export.ts:106-109`) requires every name in `includedTables` to be in `BACKUP_TABLES` (`document.includedTables.every((table) => BACKUP_TABLES.includes(table) && Array.isArray(document.tables?.[table]))`). A pre-0044 export lists `sessions`, `password_reset_tokens`, `mfa_recovery_codes` and `login_challenges` there, so after removing them from `BACKUP_TABLES` every pre-0044 backup fails with "The selected file is not a valid Mailflare backup" before restore reaches any `INSERT`. Fix: keep a `LEGACY_BACKUP_TABLES` set with those four names and let `isDatabaseBackupDocument` accept `includedTables` entries in `BACKUP_TABLES ∪ LEGACY_BACKUP_TABLES` (still requiring the matching `tables` entry to be an array); the legacy rows are then ignored by `restoreDatabaseRecords` because it only iterates `BACKUP_TABLES`.
  2. **`users` rows carry dropped columns.** `createInsertStatement` builds `INSERT INTO users (id, email, password_hash, …)` from the row's own keys and would fail with `no such column: password_hash`. Fix: in `restoreDatabaseRecords` (or `createInsertStatement`), project `users` rows to the current column list before inserting, e.g.
  ```ts
  const USERS_RESTORE_COLUMNS = new Set([
    "id", "email", "forwarding_email", "name", "avatar_key", "role", "disabled",
    "can_manage_mailboxes", "keyboard_shortcuts_enabled", "spam_protection_enabled",
    "created_by_user_id", "created_at",
  ]);
  // table === "users" → Object.fromEntries(Object.entries(row).filter(([k]) => USERS_RESTORE_COLUMNS.has(k)))
  ```
  Keep the column filter limited to `users` (explicit list) so a future dropped column elsewhere is not silently ignored. Add a test: build a pre-0044-shaped document **with `includedTables` listing the four dropped tables** and `users` rows containing the dropped columns, apply the migrations to a SQLite helper DB, call `restoreDatabaseRecords`, assert the user row is restored and login-independent columns survive.
- `REQUIRED_BACKUP_TABLES` stays a subset of `BACKUP_TABLES`; restore still deletes/inserts in FK order (parents first, children reversed).

---

## 5. The gate swap

### 5.1 `src/lib/auth/cookies.ts` (keep the filename)

Decision: keep the module name `src/lib/auth/cookies.ts` even though no `cookies()` call remains, because 66 files import `@/lib/auth/cookies` and the card's requirement is a single gate. Renaming would touch 66 imports for no behavior change. New contents:

```ts
import { headers } from "next/headers";
import { getAccessUser } from "@/lib/auth/access";

async function getRequestFromHeaders(): Promise<Request> {
	const store = await headers();
	return new Request("https://mailflare.internal/", { headers: new Headers(store) });
}

export async function getCurrentUser(env: CloudflareEnv, request?: Request) {
	return getAccessUser(env, request ?? (await getRequestFromHeaders()));
}

export async function requireUser(env: CloudflareEnv, request?: Request) {
	const user = await getCurrentUser(env, request);
	if (!user) throw new Error("Unauthorized");
	return user;
}
```

- Remove `getBearerToken`, the `cookies()` import, `SESSION_COOKIE`, and `getUserFromSession`.
- `request?: Request` stays optional so a future server component can call `getCurrentUser(env)` and get the `headers()` path (Next 16 `headers()` is async). Today **no** call site uses the optional form.
- `requireSessionUser(env, request)` in `src/lib/api/auth.ts` needs no change: it still calls `getCurrentUser(env, request)` and returns 401 JSON on null.
- Status codes: with a missing/invalid Access JWT, `getAccessUser` returns `null`. Handlers that call `requireSessionUser` or check `getCurrentUser` return 401. The 59 `requireUser` call sites get the pre-existing thrown `Error("Unauthorized")`, which Next 16 turns into 500 (verified in §1.2; documented at `src/lib/api/auth.ts:18-22`). Recommendation: keep `requireUser`'s signature and this behavior for this change rather than editing 59 call sites; in practice Access answers with a 302 to its login before the Worker runs, and direct-to-workers.dev requests without a JWT are rejected either way. If 401 everywhere is desired later, migrate `requireUser` callers to the `requireSessionUser` pattern as a separate mechanical card.

### 5.2 Call-site audit (all 83 files)

Method: `grep -rnE "\b(getCurrentUser|requireUser|requireSessionUser)\(" src --include="*.ts" --include="*.tsx"` and `grep -rlE "(getCurrentUser|requireUser|requireSessionUser)\(" src`. 119 call expressions in 83 files under `src/app/api/**` (plus the definitions in `src/lib/auth/cookies.ts` and `src/lib/api/auth.ts`, and the direct `getUserFromSession` call in `worker.ts`).

**Every call passes a `Request` object.** No signature change is required for any of them. The two `_request` names are still the `Request` parameter (underscore only silences the unused-var lint rule).

Helpers (called by route handlers with their `request`):

- `src/app/api/accounts/utils.ts` `requireTeamAdmin(request)` → `requireUser(env, request)` (line 74)
- `src/app/api/admin/update/utils.ts` `authorizeAdminRequest(request)` → `requireUser(env, request)` (26)
- `src/app/api/agent/availability/utils.ts` → `getCurrentUser(env, request)` (7)
- `src/app/api/licenses/utils.ts` → `requireUser(env, request)` (14)
- `src/lib/api/auth.ts` `requireSessionUser(env, request)` → `getCurrentUser(env, request)` (24)

Direct `getCurrentUser` / `requireUser` callers (66 files: 65 under `src/app/api` plus `src/lib/api/auth.ts`; `src/app/api/settings/password/route.ts` is deleted in §7):

```
src/app/api/accounts/utils.ts
src/app/api/activity/route.ts
src/app/api/admin/update/utils.ts
src/app/api/agent/actions/confirm/route.ts
src/app/api/agent/approvals/[id]/confirm/route.ts
src/app/api/agent/approvals/[id]/route.ts
src/app/api/agent/approvals/route.ts
src/app/api/agent/availability/utils.ts
src/app/api/agent/chat/route.ts
src/app/api/agent/conversations/[id]/route.ts
src/app/api/agent/conversations/route.ts
src/app/api/agent/jobs/[id]/retry/route.ts
src/app/api/agent/jobs/route.ts
src/app/api/agent/mcp-keys/route.ts
src/app/api/agent/settings/route.ts
src/app/api/api-keys/route.ts
src/app/api/audit-logs/route.ts
src/app/api/auth/me/route.ts
src/app/api/backups/[id]/download/route.ts
src/app/api/backups/[id]/route.ts
src/app/api/backups/restore/route.ts
src/app/api/backups/route.ts
src/app/api/branding/route.ts
src/app/api/calendar/events/[eventId]/route.ts
src/app/api/calendar/events/route.ts
src/app/api/contacts/avatar/route.ts
src/app/api/contacts/block/route.ts
src/app/api/contacts/route.ts
src/app/api/domains/check/route.ts
src/app/api/domains/[id]/dns/route.ts
src/app/api/domains/[id]/route.ts
src/app/api/domains/route.ts
src/app/api/drafts/[id]/attachments/[attachmentId]/route.ts
src/app/api/drafts/[id]/attachments/route.ts
src/app/api/drafts/[id]/route.ts
src/app/api/drafts/route.ts
src/app/api/export/messages/route.ts
src/app/api/folders/route.ts
src/app/api/import/imap/folders/route.ts
src/app/api/import/imap/route.ts
src/app/api/import/messages/route.ts
src/app/api/licenses/utils.ts
src/app/api/mailboxes/[id]/aliases/route.ts
src/app/api/mailboxes/[id]/avatar/route.ts
src/app/api/mailboxes/[id]/route.ts
src/app/api/mailboxes/route.ts
src/app/api/messages/bulk/route.ts
src/app/api/messages/counts/route.ts
src/app/api/messages/[messageId]/attachments/[attachmentId]/route.ts
src/app/api/messages/[messageId]/metadata/route.ts
src/app/api/messages/[messageId]/original/route.ts
src/app/api/messages/[messageId]/read/route.ts
src/app/api/messages/[messageId]/route.ts
src/app/api/messages/[messageId]/snooze/route.ts
src/app/api/messages/[messageId]/star/route.ts
src/app/api/messages/[messageId]/status/route.ts
src/app/api/messages/[messageId]/thread/route.ts
src/app/api/messages/route.ts
src/app/api/profile/avatar/route.ts
src/app/api/routing-rules/[id]/route.ts
src/app/api/routing-rules/route.ts
src/app/api/send/route.ts
src/app/api/settings/forwarding/route.ts
src/app/api/settings/password/route.ts          ← deleted in §7
src/app/api/settings/profile/route.ts
src/lib/api/auth.ts
```

`requireSessionUser` callers (18 files; 5 are deleted in §7):

```
src/app/api/admin/agent/models/utils.ts
src/app/api/admin/agent/utils.ts
src/app/api/admin/ai-usage/utils.ts
src/app/api/admin/api-keys/utils.ts
src/app/api/admin/general/utils.ts
src/app/api/admin/search-index/route.ts
src/app/api/attachment-policy/route.ts
src/app/api/routing-rules/domain/[id]/route.ts
src/app/api/routing-rules/domain/route.ts
src/app/api/settings/mfa/confirm/route.ts        ← deleted
src/app/api/settings/mfa/disable/route.ts        ← deleted
src/app/api/settings/mfa/enroll/route.ts         ← deleted
src/app/api/settings/mfa/recovery-codes/route.ts ← deleted
src/app/api/settings/mfa/route.ts                ← deleted
src/app/api/settings/shortcuts/route.ts
src/app/api/settings/spam/route.ts
src/app/api/webhooks/[id]/utils.ts
src/app/api/webhooks/route.ts
```

Files that **cannot** pass a Request: none. (`worker.ts` is handled separately in §6; it passes its `Request` to `getAccessUser`.)

### 5.3 Client-side auth calls

- `/api/auth/me` stays and is the browser's identity probe (used by `AuthGuard`, `src/app/page.tsx`, `src/components/mailbox-selector.tsx`, `src/components/sidebar-state.tsx`, `src/app/(dashboard)/dashboard-state.ts`, `src/app/(admin)/mailboxes/page.tsx`, `src/components/settings/profile-avatar-form.tsx`, `src/components/settings/utils.ts`). Change its response in `src/app/api/auth/me/route.ts`: drop `resetEmail` (line 31) and `mfaEnabled` (line 39); keep `user` (`id`, `email`, `name`, `forwardingEmail`, `canForwardEmail`, `role`, `canManageMailboxes`, `keyboardShortcutsEnabled`, `spamProtectionEnabled`, `hasAvatar`), `runtime`, `managesDns`, `hasMailboxes`, `isSetup`.
- `src/lib/auth/client.ts` rewrite (same `authFetch` signature so 63 importers stay unchanged):
  - Keep `authFetch(input, init)` with `redirectOnUnauthorized` option; no `Authorization` header; on 401 with `redirectOnUnauthorized` → `window.location.assign("/cdn-cgi/access/logout")` (Access re-authenticates on next visit). Alternative: show access-denied UI; see §7.6.
  - Delete `SESSION_STORAGE_KEY`, `getClientSessionToken`, `setClientSessionToken`, `clearClientSessionToken`, `getAuthHeaders`, `persistAuthSession`, `AUTH_SESSION_CHANGED_EVENT` (or keep the constant only if listeners stay; recommended to delete all listeners and the event — see §7.6).
  - `src/lib/auth/client-types.d.ts`: keep `AuthFetchOptions`; delete `AuthSessionResponse` and `AuthSessionChangedDetail` if the event goes.
- `src/components/auth/auth-guard.tsx`: remove the `/login` redirect at line 32 and the `mode="public"` branch (lines 38-41; no callers remain after deleting login/register/forgot/reset pages and rewriting setup). On 401 (valid Access identity but disabled user or missing token) render a short "No access — your Mailflare account is disabled. Ask an administrator, or sign out." with a link to `/cdn-cgi/access/logout` instead of redirecting. Keep the `requireMailbox` / `isSetup` redirects to `/setup` (lines 43-51) and `requireRole` check (53-56). `src/components/auth/auth-guard-types.d.ts`: drop `AuthGuardMode` and `mode`.
- `src/app/page.tsx`: drop `getClientSessionToken` (lines 6, 17); always probe `/api/auth/me`; `src/app/utils.ts` `getHomeActions` (lines 61-70) should no longer link to `/login` — return `[{ href: "/inbox", label: "Dashboard", variant: "default" }]` when authenticated and `[{ href: "/setup", label: "Open Mailflare", variant: "default" }]` otherwise (Access handles sign-in at the edge).

### 5.4 CSRF and the Access cookie (required before the switch)

Today the browser credential is the `ep_session` cookie, set `httpOnly, secure, SameSite=Lax` by `src/app/api/auth/login/route.ts:65-71` (the browser client additionally sends `Authorization: Bearer <token>`, `src/lib/auth/client.ts`). After the swap the browser credential is Access's `CF_Authorization` cookie, whose attributes are controlled by the Access app. The live app `2fa70eac-dfbc-4ea4-aa57-c02febe77d3d` currently has no `same_site_cookie_attribute` set (the GET of the app omits the key), and the update body at the end of §9 does not set it either.

The app's only CSRF defense is `hasValidSessionMutationOrigin` (`src/lib/auth/origin.ts`). Today 14 of the 76 mutating route files call it. After the plan's deletions, 58 cookie-authenticated mutating route files remain and 44 of them do not call it (e.g. `src/app/api/accounts/route.ts`, `src/app/api/mailboxes/route.ts`, `src/app/api/messages/bulk/route.ts`, `src/app/api/send/route.ts`, `src/app/api/drafts/route.ts`, `src/app/api/calendar/events/route.ts`, `src/app/api/routing-rules/route.ts`, `src/app/api/backups/restore/route.ts`, `src/app/api/settings/*`). With a cookie credential, a cross-site POST/PATCH/DELETE from a hostile page would be accepted by those handlers.

Required changes:

1. Set `"same_site_cookie_attribute": "lax"` in the Access app update body at the end of §9 (matches the old `ep_session` cookie and stops cookies on ordinary cross-site POST/PATCH/DELETE; Chrome's Lax+POST exception for cookies younger than 2 minutes is why item 2 still matters).
2. Make the Origin check mandatory on every mutating handler: add a small `requireSameOrigin(request)` helper to `src/lib/auth/origin.ts` and call it at the top of every POST/PUT/PATCH/DELETE handler in `src/app/api/**` that is not API-key authenticated; add a source-level test in `tests/manual-dns-mode.test.mjs` that fails when a mutating `route.ts` (outside the API-key routes) does not reference `hasValidSessionMutationOrigin` or `requireSameOrigin`.
3. In `src/lib/auth/origin.ts`, drop the `Authorization: Bearer` early return (line 3): the browser no longer sends a Bearer token, so the branch is dead, and leaving it lets any Bearer-bearing request skip the check.

API-key routes (`/api/v1/*`, `/jmap`, `/mcp`) stay outside the Access cookie flow and keep API-key authentication; `hasValidSessionMutationOrigin` is not used there.

---

## 6. WebSocket path (`/api/realtime`)

### 6.1 `worker.ts`

Replace lines 11-12 and 35-38:

```ts
import { getAccessUser } from "./src/lib/auth/access";
// remove: import { getUserFromSession } from "./src/lib/auth/session";
// remove: import { getSessionTokenFromRequest } from "./src/lib/realtime/utils";
...
if (url.pathname === "/api/realtime") {
	if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
		return new Response("Expected WebSocket upgrade", { status: 426 });
	}
	if (!hasValidSessionMutationOrigin(request)) {
		return new Response("Invalid origin", { status: 403 });
	}
	const user = await getAccessUser(env, request);
	if (!user || user.disabled) {
		return new Response("Unauthorized", { status: 401 });
	}
	const hub = env.REALTIME.getByName(user.id);
	const hubRequest = new Request("https://mailflare-realtime/connect", request);
	hubRequest.headers.set("X-Mailflare-Realtime-User", user.id);
	return hub.fetch(hubRequest);
}
```

- `getAccessUser` verifies `Cf-Access-Jwt-Assertion` if present, otherwise the `CF_Authorization` cookie, maps the email to a `users` row (auto-provisioning the first admin) and returns null for a disabled user.
- Keep `hasValidSessionMutationOrigin(request)` (`src/lib/auth/origin.ts`). A browser WebSocket handshake from `https://mail.hafamily.tech` sends `Origin: https://mail.hafamily.tech` (the `origin` of `request.url`), which matches line 8, or `Sec-Fetch-Site: same-origin`. Its `Authorization: Bearer` branch becomes dead once sessions are gone; it can stay harmlessly or be removed in the cleanup (only browser requests reach this path after Access). Check which routes call it: 18 files listed in §1.1; none of them use API keys.

Upgrade request header set observed by the Worker (browser `new WebSocket("wss://mail.hafamily.tech/api/realtime")`, see `src/hooks/message-realtime-utils.ts:20-23`):

- `Host: mail.hafamily.tech`, `Upgrade: websocket`, `Connection: Upgrade`, `Sec-WebSocket-Key`, `Sec-WebSocket-Version: 13`
- `Origin: https://mail.hafamily.tech`, possibly `Sec-Fetch-Site: same-origin`, User-Agent, etc.
- `Cookie: CF_Authorization` carrying the Access application JWT (+ `CF_Binding` is stripped at Cloudflare's edge and never forwarded — see Cloudflare "Authorization cookie" docs)
- Access injects `Cf-Access-Jwt-Assertion` when it forwards an authenticated request; because WebSocket upgrade handling has historically differed, the resolver falls back to `CF_Authorization`. This fallback is the reason both sources are specified.

After auth, `new Request("https://mailflare-realtime/connect", request)` copies the inbound headers, then `X-Mailflare-Realtime-User` is overwritten with the verified user id. A client cannot spoof another user by sending that header because `headers.set` runs after the copy.

### 6.2 `src/lib/realtime/hub.ts` and `src/lib/realtime/utils.ts`

- `worker.ts` is the only trust boundary: the `RealtimeHub` Durable Object is reachable only through the `REALTIME` binding, and `/notify` is called from inside the Worker (`notifyUsersOfNewMessage` in `src/lib/realtime/utils.ts` sends no auth headers). Therefore `hub.ts` keeps its `/connect` check `const userId = request.headers.get("X-Mailflare-Realtime-User"); if (!userId) return new Response("Unauthorized", { status: 401 });` (lines 17-18) and must not require an Access JWT on `/notify`.
- If defense in depth inside the DO is wanted, `worker.ts` can set an internal header (e.g. `X-Mailflare-Access-Email: identity.email`) after verification and `hub.ts` could reject `/connect` when `Cf-Access-Jwt-Assertion` or that header is absent; it is redundant because the DO has no public route. Document that hub trusts only the Worker-set header.
- Delete `getSessionTokenFromRequest` from `src/lib/realtime/utils.ts` (lines 7-20) and its `ep_session` parsing; it has no other caller.

### 6.3 Browser client

- `src/hooks/use-message-polling.ts` currently gates connect/reconnect on `getClientSessionToken()` (lines 102, 110, 133, 141, 153, 194) and restarts on `AUTH_SESSION_CHANGED_EVENT` (202, 212). Remove those guards and the session-change restart; the component only mounts behind `AuthGuard`, so connect unconditionally. The browser sends the `CF_Authorization` cookie on the WebSocket handshake automatically; no token in the URL (keep `getRealtimeWebSocketUrl()` as is, `src/hooks/message-realtime-utils.ts:20-23`).
- Keep the 401 → reconnect/fallback behavior (`REALTIME_FALLBACK_INTERVAL_MS = 60_000` polls `/api/messages/counts` etc.).

---

## 7. What gets deleted / changed (Option 3)

### 7.1 API routes deleted

| Path | Files | Replaced by |
| --- | --- | --- |
| `src/app/api/auth/login/` | `route.ts` | Access login (edge) + `getCurrentUser` |
| `src/app/api/auth/logout/` | `route.ts` | browser navigates to `/cdn-cgi/access/logout` |
| `src/app/api/auth/register/` | `route.ts` | `getAccessUser` auto-provision on first sight |
| `src/app/api/auth/mfa/verify/` | `route.ts` | Access IdP MFA / no local MFA |
| `src/app/api/auth/password-reset/request/` | `route.ts` | none (IdP owns recovery) |
| `src/app/api/auth/password-reset/confirm/` | `route.ts` | none |
| `src/app/api/settings/password/` | `route.ts`, `types.d.ts`, `utils.ts` | none |
| `src/app/api/settings/mfa/` | `route.ts`, `enroll/route.ts`, `confirm/route.ts`, `disable/route.ts`, `recovery-codes/route.ts` | none |
| `src/app/api/setup/prepare/` | `route.ts` | `/setup` page runs `migrateCleanDatabase` (§7.9) |
| `src/app/api/setup/status/` | `route.ts` | `/setup` page / `/api/auth/me` |
| `src/app/api/setup/domain/` | `route.ts` | `/api/domains` (onboarding) |
| `src/app/api/setup/domain/mx/` | `route.ts` | deleted with the register client |

Keep `src/app/api/auth/me/route.ts` (edit as in §5.3) and `src/app/api/activity/route.ts` (reads `audit_logs` where action in `auth.login`/`auth.logout`, `src/app/api/activity/route.ts:30`).

The `/api/setup/*` routes are deleted: their only callers are `src/app/(auth)/register/utils.ts` (verified by grep: `/api/setup/prepare`, `/api/setup/status`, `/api/setup/domain`, `/api/setup/domain/mx`), and the rewritten `/setup` page calls `migrateCleanDatabase` / `getCurrentUser` directly (§7.9).

### 7.2 Pages and clients deleted

- `src/app/(auth)/login/`: `page.tsx`, `login-client.tsx`, `types.d.ts`, `utils.ts`
- `src/app/(auth)/forgot-password/`: `page.tsx`, `forgot-password-client.tsx`, `utils.ts`
- `src/app/(auth)/reset-password/`: `page.tsx`, `reset-password-client.tsx`, `utils.ts`
- `src/app/(auth)/register/`: `page.tsx`, `register-client.tsx`, `types.d.ts`, `utils.ts`
- `src/components/auth/turnstile.tsx`
- `src/components/auth/auth-shell.tsx` is **kept** — `src/app/(auth)/onboarding/onboarding-client.tsx` uses it.
- `src/app/(settings)/settings/security/page.tsx` (page deleted; remove the "Security" nav item in `src/components/settings/settings-nav-utils.ts` lines 15-18)
- `src/components/settings/change-password-form.tsx`
- `src/components/settings/mfa-settings.tsx`, `src/components/settings/mfa-settings-types.d.ts`
- `src/app/(auth)/setup/page.tsx` is **rewritten**, not deleted — see §7.9.
- `src/app/(auth)/onboarding/` is kept (page redirects to `/setup`; client is the post-provision onboarding).

### 7.3 Lib files deleted

- `src/lib/auth/password.ts` (bcrypt passwords)
- `src/lib/auth/session.ts` (`SESSION_COOKIE`, sessions, token hashing)
- `src/lib/auth/mfa.ts`, `src/lib/auth/mfa-types.d.ts`
- `src/lib/auth/totp.ts`
- `src/lib/auth/login-challenge.ts`
- `src/lib/auth/password-reset.ts`, `src/lib/auth/password-reset-utils.ts`
- `src/lib/auth/recovery-codes.ts`
- `src/lib/auth/rate-limit.ts`
- `src/lib/auth/turnstile.ts`
- `src/lib/email/system-mail.ts`, `src/lib/email/system-mail-types.d.ts` (`sendSystemEmail`/`pickSystemSender` are called only by `password-reset.ts` — verified by grep)
- `src/lib/setup/configuration.ts`, `src/lib/setup/types.d.ts` (only caller `/api/setup/prepare`); keep `src/lib/setup/migration.ts` (`migrateCleanDatabase`).

**Kept and adapted in `src/lib/auth/`:**

- `cookies.ts` — rewritten (§5.1); the filename stays for the 66 importers.
- new `access.ts` — §3.
- `client.ts` / `client-types.d.ts` — rewritten sans localStorage token (§5.3/§7.6).
- `logout.ts` — rewrite `logoutClientSession()` to `window.location.assign("/cdn-cgi/access/logout")` (Cloudflare docs: `<your-application-domain>/cdn-cgi/access/logout` clears the app cookie and revokes the session across apps; `<team>.cloudflareaccess.com/cdn-cgi/access/logout` also works).
- `activity.ts` / `activity-types.d.ts` — kept; used for the provisioning audit event.
- `admin.ts` — kept (`isAdmin`, `assertAdmin`).
- `origin.ts` — kept (CSRF origin check); its `Authorization: Bearer` branch becomes dead.
- `setup.ts` / `setup-utils.ts` — kept (`hasAdminAccount`, `isMissingUsersTableError`).
- `types.d.ts` — kept minus `passwordHash`/`resetEmail` (§4.4).

**Kept unchanged:** `src/lib/api/auth.ts` (`requireSessionUser`, `authenticateApiKey`), `src/lib/api/key-auth.ts`, `src/lib/api/admin-auth.ts`, `src/lib/api-keys.ts` (bcrypt for API keys), `src/lib/api/scopes.ts`.

### 7.4 Tables and columns dropped

See §4.1: `sessions`, `password_reset_tokens`, `mfa_recovery_codes`, `login_challenges`; `users.password_hash`, `users.reset_email`, `users.totp_secret`, `users.totp_enabled`, `users.totp_confirmed_at`.

Kept: `users` (stripped), `api_keys`, `mcp_key_mailboxes`, `audit_logs`, and the Admin → Activity page that reads it.

### 7.5 Settings / accounts UI and API edits (password and recovery fields)

- `src/lib/validators.ts`:
  - delete `registerSchema` (45), `firstRunRegisterSchema` (51), `primaryDomainRegisterSchema` (60), `loginSchema` (77), `passwordResetRequestSchema` (82), `passwordResetConfirmSchema` (86), `mfaVerifySchema` (91), `mfaEnrollSchema` (96), `mfaConfirmSchema` (100), `mfaDisableSchema` (104), `createAccountSchema` (137, 0 refs), `updateAccountSchema` (155, 0 refs), `changePasswordSchema` (234)
  - `updateManagedAccountSchema` (121): remove the `password` field (131-135)
  - `createUserAccountSchema` (148): remove `password`
  - `updateProfileSchema` (207): remove `resetEmail` (208-212), keep `name` and `forwardingEmail`
  - keep `setupDomainSchema` (66) — used by `src/app/api/domains/check/route.ts:16` as well as the deleted setup routes
- `src/app/api/auth/me/route.ts`: drop `resetEmail` (31) and `mfaEnabled` (39).
- `src/app/api/settings/profile/route.ts`: `.set({ forwardingEmail })` only (line 39); response without `resetEmail` (line 47); `types.d.ts` drop `resetEmail`.
- `src/components/settings/profile-form.tsx`: remove the "Recovery email" form (lines ~143-173), `initialResetEmail` prop (14), `resetEmail`/`savedResetEmail` state (18, 20), `onRecoverySubmit` (73-86); keep the profile name/avatar/current-email form.
- `src/components/settings/account-settings.tsx`: stop passing `initialResetEmail` (59); adjust the description "identity, recovery options".
- `src/components/settings/types.d.ts`: drop `initialResetEmail` (3), `resetEmail` (10, 21), `MfaStatusResponse` (28-33), `MfaEnrollmentResponse` (35-40), `MfaRecoveryCodesResponse` (42-45), `ChangePasswordResponse` (84-86).
- `src/components/settings/utils.ts`: delete `updatePassword` (110-122), `loadMfaStatus` (139-144), `beginMfaEnrollment` (146-155), `confirmMfaEnrollment` (157-164), `disableMfa` (166-176), `regenerateRecoveryCodes` (178-188), and their type imports.
- `src/app/(admin)/accounts/page.tsx`: remove `password` state (23), the password input (76), the password field in the POST body (54), and change the dialog copy (74) from "sign in with this email and password" to "signs in through Cloudflare Access with this email".
- `src/app/(admin)/accounts/[id]/page.tsx`: remove the "Reset password" field (103-117), `newPassword` use (39).
- `src/app/(admin)/accounts/[id]/types.d.ts`: remove `newPassword` (11-12).
- `src/app/(admin)/accounts/[id]/utils.ts`: remove `password` from `updateAccount` input (38, 117-124).
- `src/app/api/accounts/route.ts`: drop `hashPassword` import (5), `passwordHash` (56) and `resetEmail: users.resetEmail` from the `.returning()` select (65); `createUserAccountSchema` no longer has a password.
- `src/app/api/accounts/utils.ts`: drop `resetEmail` from `listAccountsForAdmin`'s select (18), from its return type (51) and from the row mapping (62).
- `src/app/api/accounts/types.d.ts`: drop `password` (25) and `resetEmail` (5).
- `src/app/(admin)/accounts/types.d.ts`: drop `resetEmail` (10).
- `src/app/api/accounts/[id]/route.ts`: remove `deleteUserSessions` import/call (10, 51-52) and the password argument to `updateAccountCredentials` (50).
- `src/app/api/accounts/[id]/utils.ts`: drop `hashPassword` (4) and the `password` branch (33).
- `src/app/api/v1/accounts/utils.ts`: drop `hashPassword` (7) and `passwordHash` (43).
- `src/app/api/v1/accounts/[id]/utils.ts`: drop `deleteUserSessions` (10, 42) and the password argument (41).
- `src/app/(admin)/backups/page.tsx:101`: `onSuccess: () => window.location.assign("/login")` → `/inbox` (there is no `/login` page).
- `src/app/(admin)/activity/page.tsx`: copy says "Login and logout activity" — logout entries stop being written; optional copy tweak ("Sign-in activity").
- `src/components/settings/settings-nav-utils.ts`: remove the Security item (lines 15-18).

### 7.6 Client auth module and session-token consumers

- `src/lib/auth/client.ts`: remove localStorage session token and `Authorization` header injection; keep `authFetch` signature. All 63 importers of `@/lib/auth/client` keep compiling except the ones that referenced the deleted exports, listed next.
- `src/app/page.tsx` (6, 17): drop `getClientSessionToken` gate; always probe `/api/auth/me`.
- `src/components/mailbox-provider.tsx` (18-19, 64, 68, 88, 103-104): drop `getClientSessionToken` comparisons and the `AUTH_SESSION_CHANGED_EVENT` listener.
- `src/components/mailbox-provider-utils.ts` (1, 5-7, 35-40, 62, 69): drop token-keyed cache fields.
- `src/hooks/use-message-polling.ts` (3-4, 36, 102, 110, 133, 141, 153, 194, 202, 212): drop token guards and session-change restart; connect when mounted.
- `src/components/providers.tsx` (11, 38-39): drop `AUTH_SESSION_CHANGED_EVENT` listener (no in-page session changes remain; a logout navigates away).
- `src/app/(dashboard)/use-assistant-availability.ts` (4, 29, 34): drop the event listener; keep `focus`/`visibilitychange` refresh.
- `src/components/settings/import-messages-utils.ts` (1, 20): drop `getAuthHeaders()` header copy (same-origin XHR sends cookies automatically).
- `src/components/logout-button.tsx` (14-15) and `src/components/mailbox-selector.tsx` (208-211): call `logoutClientSession()` and stop doing `router.replace("/login")` (the function navigates to `/cdn-cgi/access/logout`).
- `src/components/auth/auth-guard.tsx`: replace `/login` redirect and public mode with the no-access message (§5.3).

### 7.7 Config, dependencies and docs cleanup

- `wrangler.jsonc`: add `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` to `vars`; remove the `LOGIN_RATE_LIMIT` entry (lines 56-64) from `ratelimits`; keep `AGENT_RATE_LIMIT`.
- `wrangler.jsonc.example`: same `vars` addition and `LOGIN_RATE_LIMIT` removal.
- `env.d.ts`: add `ACCESS_TEAM_DOMAIN?`, `ACCESS_AUD?`, `ACCESS_DEV_EMAIL?`; remove `LOGIN_RATE_LIMIT?` (22) and `TURNSTILE_SECRET_KEY?` (24).
- `.dev.vars.example`: remove the Turnstile comment (13-14); add `ACCESS_DEV_EMAIL=` (local dev only) and a note that `ACCESS_TEAM_DOMAIN`/`ACCESS_AUD` come from `wrangler.jsonc`; update the APP_URL comment that mentions password resets.
- `package.json`:
  - remove `"qrcode"` (line 81) and `"@types/qrcode"` (line 100) — only used by `src/lib/auth/mfa.ts`
  - remove the `TURNSTILE_SECRET_KEY` and `NEXT_PUBLIC_TURNSTILE_SITE_KEY` entries from `cloudflare.bindings` (lines 29-34)
  - keep `"bcryptjs"` (71) and `"@types/bcryptjs"` (98) for `src/lib/api-keys.ts`
  - regenerate `package-lock.json` in the primary checkout (`npm uninstall qrcode @types/qrcode`) — never run `npm ci` in a worktree
  - optional: `npm run cf-typegen` to refresh `cloudflare-env.d.ts` (removes `LOGIN_RATE_LIMIT` from `__BaseEnv_CloudflareEnv` and adds vars); not required for typechecking because `env.d.ts` declares the new fields
- `src/lib/security/headers.ts`: remove `https://challenges.cloudflare.com` from `script-src` (line 3), `connect-src` (7) and `frame-src` (8); keep `ws: wss:` for realtime.
- `src/lib/seed-utils.ts`: drop `hashPassword` import (10), `password` in `demoCredentials` (20-23), and `passwordHash` in `ensureDemoUser` (240). Keep the dev-only `src/app/api/seed/route.ts` (it already 403s in production).
- `docs/api.md`: delete "## Password reset and two-factor authentication" (lines 105-109); update account API bodies that list `password` (lines 43, 45) and "session auth" wording (line 87); note browser auth is Access; keep JMAP/app-passwords section (97).
- `docs/deployment.md`: Step 2 (lines 10, 33-40) becomes Access setup: configure the Access app/`ACCESS_TEAM_DOMAIN`/`ACCESS_AUD`, first visit through Access auto-provisions the admin, `/setup` goes straight to onboarding; remove Turnstile mention (29); keep migration notes (120-128).
- `docs/manual-setup.md`: line 27 mentions "password resets" for `APP_URL`; update to "links in email, JMAP and the MCP host check".
- `CLAUDE.md`: lines 37, 96-111 still describe the `ep_session` cookie, password reset and TOTP MFA as the auth surface; rewrite that section to say browser auth is Cloudflare Access (`Cf-Access-Jwt-Assertion` verified in `getCurrentUser`) and API keys are the other surface.
- `README.md`: lines 55-61 Deploy steps (replace "create your admin account" with Access sign-in/auto-provision); Local development (67-76): mention `.dev.vars` `ACCESS_DEV_EMAIL` and that Access fronts production; `npm run db:seed` still dev-only.
- `src/app/(auth)/onboarding/onboarding-client.tsx`: no auth changes (uses `authFetch` and `/api/domains`, `/api/mailboxes`, which stay behind the Access gate).

### 7.8 What is kept

- `users` (stripped), `api_keys`, `mcp_key_mailboxes`, `audit_logs`, Admin → Activity (`/api/activity`), `src/lib/auth/admin.ts`, `src/lib/auth/setup.ts`, `src/lib/api/*` (key auth), `src/lib/jmap/*`, `src/lib/mcp/*`, `src/app/api/v1/*`.
- `src/app/api/auth/me/route.ts`, `src/app/api/activity/route.ts`, `src/app/api/domains/*`, `src/app/api/mailboxes/*`, `src/app/api/agent/*`, `src/app/api/backups/*`, `src/app/api/admin/*`.
- `src/app/(auth)/onboarding/*` (the post-provision onboarding page).
- `src/components/auth/auth-shell.tsx` (used by onboarding), `src/components/auth/auth-guard.tsx` (adapted).
- `src/lib/auth/activity.ts`, `admin.ts`, `origin.ts`, `setup.ts`, `setup-utils.ts`, `types.d.ts`, `cookies.ts` (rewritten), `logout.ts` (rewritten), `client.ts` (simplified), `access.ts` (new).

### 7.9 What replaces `/setup`

First run becomes:

1. Browser hits `https://mail.hafamily.tech/...` → Access redirects to `hafamily-prod.cloudflareaccess.com`, the owner signs in (family-id / Zitadel / OTP; policy allows `dha@hafamily.tech` at first).
2. The request reaches the Worker with `Cf-Access-Jwt-Assertion` (or the `CF_Authorization` cookie). The first call to `getCurrentUser`/`getAccessUser`:
   - if the `users` table is missing, `applyPendingMigrations(env.DB)` runs the bundled migrations (the old `/api/setup/prepare` behavior),
   - inserts the `users` row with role `admin` because `hasAdminAccount(env)` is false,
   - records `auth.login` in `audit_logs`.
3. `/api/auth/me` returns `isSetup: false` (no primary domain) and `hasMailboxes: false`; `AuthGuard` sends the admin to `/setup`.

`src/app/(auth)/setup/page.tsx` becomes (replacing the current lines 1-37, which import `cookies`, `getUserFromSession`, `hasAdminAccount` and render `RegisterClient`):

```tsx
import { redirect } from "next/navigation";
import { AuthGuard } from "@/components/auth/auth-guard";
import { getCurrentUser } from "@/lib/auth/cookies";
import { getEnv } from "@/lib/cloudflare";
import { getPrimaryDomain } from "@/lib/user";
import { OnboardingClient } from "@/app/(auth)/onboarding/onboarding-client";

export const dynamic = "force-dynamic";

export default async function SetupPage() {
	const env = getEnv();
	const user = await getCurrentUser(env);
	if (!user) redirect("/");
	if (user.role !== "admin") redirect("/inbox");
	if (await getPrimaryDomain(env)) redirect("/inbox");
	return (
		<AuthGuard requireRole="admin">
			<OnboardingClient />
		</AuthGuard>
	);
}
```

- `getCurrentUser(env)` without a `Request` uses `await headers()` from `next/headers` and reads the Access JWT that Access injected into the page request (§5.1).
- `OnboardingClient` already walks the admin through adding the primary domain (`/api/domains/check`, `/api/domains`) and creating the first mailbox (`/api/mailboxes`), then pushes `/inbox`.
- `/onboarding` keeps redirecting to `/setup`.
- Register is not replaced by a public endpoint. Unregistered family members get a `users` row with role `user` on their first Access-authenticated request; the admin creates mailboxes / grants access under Admin → Mailboxes / Accounts if needed.

---

## 8. Tests and gates

`npm run verify` = `node scripts/verify-fork.mjs`: (1) `npm run db:bundle`, (2) `tsc --noEmit` delta vs `tests/tsc-baseline.txt`, (3) `eslint .` delta vs `tests/eslint-baseline.txt`, (4) every `tests/*.test.mjs` (the one known upstream failure, `tests/agent-email-tools.test.mjs`, is allowlisted; `tests/manual-dns-mode.test.mjs` is required and may never be allowlisted).

### 8.1 `tests/manual-dns-mode.test.mjs` additions

Add these source-level invariants (same style as the existing tests: `sourceFiles()` helper over `src/**/*.{ts,tsx}`):

```js
test("browser auth is Cloudflare Access only", () => {
	const banned = [
		/\bep_session\b/,
		/\bpassword_hash\b/,
		/\bpasswordHash\b/,
		/@\/lib\/auth\/(password|session|mfa|totp|login-challenge|password-reset|password-reset-utils|recovery-codes|rate-limit|turnstile)\b/,
	];
	const offenders = sourceFiles().flatMap((file) => {
		const text = read(file);
		return banned.filter((pattern) => pattern.test(text)).map((pattern) => `${file} matches ${pattern}`);
	});
	assert.deepEqual(offenders, []);
});

test("bcryptjs is only used for API key hashing", () => {
	const offenders = sourceFiles().filter((file) => /bcrypt/i.test(read(file)) && file !== "src/lib/api-keys.ts");
	assert.deepEqual(offenders, []);
});

test("the Access JWT is verified, not just decoded", () => {
	const src = read("src/lib/auth/access.ts");
	assert.match(src, /Cf-Access-Jwt-Assertion/);
	assert.match(src, /CF_Authorization/);
	assert.match(src, /crypto\.subtle\.verify/);
	assert.match(src, /RSASSA-PKCS1-v1_5/);
	assert.match(src, /ACCESS_TEAM_DOMAIN/);
	assert.match(src, /ACCESS_AUD/);
	assert.match(src, /iss/);
	assert.match(src, /aud/);
	assert.match(src, /exp/);
	assert.match(src, /nbf/);
});

test("the browser gate reads Access instead of the session cookie", () => {
	const src = read("src/lib/auth/cookies.ts");
	assert.doesNotMatch(src, /ep_session/);
	assert.doesNotMatch(src, /getUserFromSession/);
	assert.doesNotMatch(src, /SESSION_COOKIE/);
	assert.match(src, /getAccessUser/);
});

test("the realtime WebSocket authenticates through Access", () => {
	const src = read("worker.ts");
	assert.match(src, /getAccessUser\(env, request\)/);
	assert.doesNotMatch(src, /getUserFromSession/);
	assert.doesNotMatch(src, /getSessionTokenFromRequest/);
	assert.doesNotMatch(src, /ep_session/);
});

test("local auth routes and pages stay deleted", () => {
	for (const path of [
		"src/app/api/auth/login",
		"src/app/api/auth/logout",
		"src/app/api/auth/register",
		"src/app/api/auth/mfa",
		"src/app/api/auth/password-reset",
		"src/app/(auth)/login",
		"src/app/(auth)/register",
		"src/app/(auth)/forgot-password",
		"src/app/(auth)/reset-password",
	]) {
		assert.equal(existsSync(join(root, path)), false, `${path} must not come back`);
	}
});

test("Access config is explicit and Turnstile/login limiter are gone", () => {
	const wrangler = read("wrangler.jsonc");
	assert.match(wrangler, /"ACCESS_TEAM_DOMAIN"\s*:\s*"https:\/\/hafamily-prod\.cloudflareaccess\.com"/);
	assert.match(wrangler, /"ACCESS_AUD"\s*:\s*"28d2ba9a0bfaf752acc6845ab4755dbfb60d549dc229db6748514d78a8317569"/);
	assert.doesNotMatch(wrangler, /LOGIN_RATE_LIMIT/);
	assert.doesNotMatch(wrangler, /TURNSTILE/);
	const env = read("env.d.ts");
	assert.match(env, /ACCESS_TEAM_DOMAIN\?: string/);
	assert.match(env, /ACCESS_AUD\?: string/);
	assert.doesNotMatch(env, /TURNSTILE_SECRET_KEY/);
});

test("backup lists match the Access-only schema", () => {
	for (const file of ["src/lib/backups/export.ts", "src/lib/backups/table-groups.ts", "src/lib/backups/types.d.ts"]) {
		const src = read(file);
		for (const table of ["sessions", "password_reset_tokens", "mfa_recovery_codes", "login_challenges"]) {
			assert.doesNotMatch(src, new RegExp(`["']${table}["']`), `${file} still lists ${table}`);
		}
	}
	const schema = read("src/db/schema/index.ts");
	assert.doesNotMatch(schema, /passwordHash|password_hash|totpSecret|totpEnabled|resetEmail/);
});
```

Also note `src/lib/auth/access.ts` itself will contain `Cf-Access-Jwt-Assertion` / `CF_Authorization`; the `ep_session`/`password_hash` scan excludes nothing because those strings are only in the deleted files and the new migration (which is under `drizzle/migrations`, not `src`).

### 8.2 New runtime tests: `tests/access-auth.test.mjs`

Bundle `src/lib/auth/access.ts` with esbuild (same pattern as `tests/thread-lookup.test.mjs`, alias `cloudflare:workers` to `./tests/helpers/cloudflare-workers-stub.mjs` if any transitive import pulls `@/lib/cloudflare`), then exercise:

- **Signature/claims** (pure `verifyAccessToken`, keypair from `crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, hash: "SHA-256" }, true, ["sign", "verify"])`; export public JWK with `kid: "test-kid"`; construct `{ keys: [jwk] }`):
  1. valid token (`aud: ["<aud>"]`, `iss: "https://hafamily-prod.cloudflareaccess.com"`, `exp` future, `nbf` past, `type: "app"`, `email: "Dha@Hafamily.tech"`) → `{ email: "dha@hafamily.tech", … }`
  2. wrong `aud` → null; `aud` as a string equal to aud → accepted
  3. wrong `iss` → null
  4. expired `exp` → null
  5. `nbf` in the future → null
  6. tampered payload / wrong signature → null
  7. `alg: "none"` or `"HS256"` → null
  8. `type: "org"` → null; service-token shape (`sub: ""`, no email) → null; missing email → null
  9. unknown `kid` → null (and no throw)
- **Token source** (`getAccessTokens` / `getAccessToken`): header preferred; `CF_Authorization` cookie used when header absent; multiple cookies all returned; `decodeURIComponent` handled; invalid header + valid cookie → `getAccessIdentity` returns null (fails closed).
- **Config** (`getAccessIdentity`): missing `ACCESS_TEAM_DOMAIN`/`ACCESS_AUD` → null; `ACCESS_DEV_EMAIL` returns the identity only when `process.env.NODE_ENV !== "production"`, null when `"production"`; stubbed `fetch` serving a JWKS verifies a token.
- **User mapping** (`getAccessUser` against `tests/helpers/d1-sqlite.mjs` with `applyMigrations` on `drizzle/migrations`; set `ACCESS_TEAM_DOMAIN`/`ACCESS_AUD` and `ACCESS_DEV_EMAIL` on the test env, or pass a stub identity seam if one is exported):
  1. empty DB + fresh schema → first email gets `role = "admin"`
  2. second email → `role = "user"`, first call creates one row, second call returns the same id (case-insensitive email)
  3. existing row with `disabled = true` → null
  4. fresh DB with no migrations applied → applying migrations happens lazily, first user admin
- **Backup compatibility** (can live here or in a `tests/backup-restore.test.mjs`): a document with pre-0044 `users` rows (`password_hash`, `reset_email`, `totp_*`) and the four dropped tables restores into a migrated DB without error, after applying §4.5's column projection.

### 8.3 Existing tests that must be updated

- `tests/agent-email-tools.test.mjs` (allowlisted upstream failure, but should not be left broken): remove `export { createSession } from "./src/lib/auth/session.ts";` (line 23), the `createSession` destructuring (42), `password_hash` from the INSERT (52), and `const token = await createSession(env, "user-1")` + `Authorization: Bearer` (133-134). Use the dev seam (`ACCESS_DEV_EMAIL=owner@example.com` in `testEnv`, `NODE_ENV` is unset under `node --test`) or attach a signed test JWT to the request headers. Update the INSERT to omit `password_hash`.
- `tests/manual-dns-mode.test.mjs`: add the tests in §8.1.
- `tests/mailbox-identity-scope.test.mjs`, `tests/thread-lookup.test.mjs`, `tests/jmap-email-import.test.mjs`, `tests/agent-draft-actions.test.mjs`: no auth dependency (verified by grep for password/session/login — only `agent-email-tools` matches).

### 8.4 Baselines

- `tests/tsc-baseline.txt`: no entries point at files being deleted (checked: none match auth/login/register/setup/password/mfa/security). If deleting code reveals a new type error (e.g. a leftover import), it fails the gate and must be fixed, not baselined.
- `tests/eslint-baseline.txt`: lines 30-31 are `src/app/(auth)/register/register-client.tsx` (2 errors). Once that directory is deleted the verify script reports them as `info: 2 baseline error(s) no longer reproduced` (does not fail). Recommended: remove those two lines (and adjust the header count if desired) in the deletion commit; line 39 (`src/components/auth/auth-shell.tsx`) stays because the file stays.
- `scripts/verify-fork.mjs` needs no change: new test files are auto-discovered; `REQUIRED_TEST` stays `tests/manual-dns-mode.test.mjs`; `ALLOWED_TEST_FAILURES` keeps only `tests/agent-email-tools.test.mjs`.

### 8.5 What cannot be tested without a real Access session

Unit tests cannot verify:

- that Access actually injects `Cf-Access-Jwt-Assertion` on normal requests through `mail.hafamily.tech`;
- whether the header is present on a `wss://` upgrade, and that the `CF_Authorization` cookie is sent on it and validates against the app AUD;
- Access policy evaluation (`email: dha@hafamily.tech` → allow; others → block), the login redirect, Access logout, session/cookie duration, and JWKS key rotation;
- public path overrides actually bypassing Access for `/api/v1/*`, `/jmap*`, `/.well-known/jmap`, `/mcp` and passing no JWT to those routes;
- that the Worker stays unreachable without Access (workers.dev/preview rejection) and that `ctx.access` is indeed absent.

Manual verification checklist after the Access swap:

```bash
# 1. Unauthenticated browser route → Access login (302), not the app
curl -sS -o /dev/null -w '%{http_code} %{redirect_url}\n' https://mail.hafamily.tech/
# 2. Unauthenticated API-key path → app 401/redirect from app, not Access 302
curl -sS -o /dev/null -w '%{http_code}\n' https://mail.hafamily.tech/api/v1/messages
# 3. API key still works without any Access cookie
curl -sS -H "Authorization: Bearer $MAILFLARE_API_KEY" https://mail.hafamily.tech/api/v1/messages
# 4. JMAP discovery and session use the API key, not Access
curl -sS -o /dev/null -w '%{http_code} %{redirect_url}\n' https://mail.hafamily.tech/.well-known/jmap
curl -sS -u "x:$MAILFLARE_API_KEY" https://mail.hafamily.tech/jmap/session
# 5. MCP with a bearer key
curl -sS -X POST -H "Authorization: Bearer $MAILFLARE_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' https://mail.hafamily.tech/mcp
# 6. Browser: sign in through Access, then
#    - /api/auth/me returns 200 with user.role === "admin" (first login auto-provisions)
#    - /setup shows onboarding, not the register form
#    - DevTools > Network > WS: /api/realtime returns 101 and pings every 25s
# 7. Sanity on the remaining Access app state (read-only)
#    GET /accounts/$CLOUDFLARE_ACCOUNT_ID/access/apps/2fa70eac-dfbc-4ea4-aa57-c02febe77d3d
```

Also run `npm run verify` and `npm run build` (what Workers Builds runs: `npm run verify && npm run build`) on the implementation branch before landing. Locally `node_modules` must be a symlink to `../../node_modules` (never `npm ci` in a worktree), and `MINIFLARE_WORKERD_PATH=$HOME/.local/bin/workerd-glibc` for `npm run dev`.

---

## 9. Rollout order

Each step is reversible. The code is backward compatible with the old schema for reads (see §4.1: the auto-provision INSERT needs a placeholder `passwordHash` while pre-0044 `password_hash` is `NOT NULL`); the migration is the only destructive step, so it goes last with a backup.

| # | Step | Who | How | Verify | Rollback |
| --- | --- | --- | --- | --- | --- |
| 0 | Snapshot baseline | owner/agent | Read `wrangler.jsonc`, Access app `2fa70eac…`, D1 Time Travel bookmark before the migration (`GET /accounts/{id}/d1/database/9ffa08d1-65af-4f04-a4f3-6e8642d94f08/time_travel/bookmark`). | JSON saved in the card comment. | — |
| 1 | Code that reads Access | implementation card (follow-up) | Add `ACCESS_TEAM_DOMAIN`/`ACCESS_AUD` to `wrangler.jsonc` + `env.d.ts`, add `src/lib/auth/access.ts`, swap `src/lib/auth/cookies.ts`, `worker.ts`, client changes, AuthGuard, setup page, validators, accounts/profile fields (no schema change yet). `getAccessUser`'s auto-provision insert passes the placeholder `passwordHash: "!access:" + crypto.randomUUID()` (the pre-0044 `password_hash` column is `NOT NULL`, §4.1). `npm run verify && npm run build`, push to `main` (Workers Builds deploys production). | Deploy green; the lockdown app still denies all browser traffic, so behavior is unchanged; API-key paths remain blocked by the lockdown worker destination (unchanged). | `git revert` the commit and push; no data change. |
| 2 | Swap the Access app (in place) | owner via Cloudflare MCP `execute` (account-user auth; shell `CLOUDFLARE_API_KEY` lacks Access grants) | `PUT /accounts/{account_id}/access/apps/2fa70eac-dfbc-4ea4-aa57-c02febe77d3d` with `name: "mailflare"`, destination `public` `mail.hafamily.tech` + overrides (`/api/v1/*`, `/jmap`, `/jmap/*`, `/.well-known/jmap`, `/mcp`), preserving `session_duration`, `allowed_idps`, cookie settings; optionally a second `public` destination `mailflare.dha02.workers.dev`. Then `POST …/policies` with `{ name: "Mailflare owner", decision: "allow", include: [{ email: { email: "dha@hafamily.tech" } }], precedence: 1 }`, then `DELETE …/policies/c3d6dd0c-7598-46ef-9293-e52358460692` (the deny-all policy). Do **not** delete/recreate the app: that mints a new AUD. | Read back the app: one `public` destination, allow policy, no deny policy. Unauthenticated `GET /` → 302 to team login; login as dha → app loads; `/api/auth/me` → 200 admin (auto-provisioned); `/setup` → onboarding. | Restore the destination `{ "type": "worker", "worker_id": "b5c01dbb04f14219b09ab18c23476e1e" }` and re-add the deny policy (AUD unchanged). |
| 3 | Verify browser, API, JMAP, MCP, WebSocket | owner | Run the checklist in §8.5. Watch the Worker logs for Access JWKS fetch or verification errors. | All checks in §8.5 pass; the WebSocket is 101 with the cookie fallback if the header is absent. | If WS fails, confirm the cookie is sent; roll back step 2 if needed (the old sessions are gone after step 1, so the app is Access-only either way). |
| 4 | Delete dead auth + migration | follow-up card | Delete the files in §7, update schema/validators/UI/backups, add `0044_access_only_auth.sql`, update tests/baselines/docs. Push to `main` → Workers Builds verifies and deploys. Then apply the migration via **Update database** on `/admin` (Admin settings overview) or `POST /api/admin/migrations` with an admin Access session and `Origin: https://mail.hafamily.tech` (or let `/setup` apply it on a fresh D1) **immediately** after the build is green: the dropped `passwordHash` field means auto-provision cannot insert a new user until 0044 is applied (no data loss; a first-time Access user in that window gets a 500, an existing user is unaffected). Alternative if a manual window is not acceptable: keep the placeholder argument until 0044 is applied and drop the column in a migration-only follow-up commit. | `npm run verify` green; Update database reports no pending migrations after applying; browser still works; logs in as admin; backup export/restore still work; old backup restore test passes; `/api/realtime` still 101. | Before applying the migration: code revert. After applying: D1 Time Travel restore to the step-0 bookmark (the dropped columns/tables are gone otherwise). |
| 5 | Widen Access policy | owner | After the first admin exists and onboarding is done, replace the owner-only allow policy with `Allow email_domain hafamily.tech` (mirrors `Hafamily Agent`'s `AllHFTECH`; create an app-scoped policy rather than editing the shared reusable one). | A second family account logs in, gets `role: "user"` via auto-provision, sees no admin links. | Restore the owner-only policy. |

**Risk to close before step 2.** Between making the Access app allow traffic and the Access-reading code being active, the old app's `/setup` accepts first-run registration from anyone the Access policy lets in (no admin exists yet, and Turnstile is unset). Mitigation: step 2's allow policy is `email: dha@hafamily.tech` only, and step 1 (Access-reading code) is deployed before step 2. Do not widen to `email_domain: hafamily.tech` until the admin row exists and onboarding is done (step 5). If the owner prefers to swap Access before the code lands, keep the allow list at the single owner email and complete `/setup` immediately.

**Do not delete the Access app to move it to the hostname** — update the existing app in place. Deleting and recreating mints a new AUD, which breaks `ACCESS_AUD` until the Worker is redeployed (Cloudflare docs issue #31885). The recommended in-place body is:

```json
{
  "type": "self_hosted",
  "name": "mailflare",
  "destinations": [
    {
      "type": "public",
      "uri": "mail.hafamily.tech",
      "overrides": [
        { "path_pattern": "/api/v1/*", "behavior": "public" },
        { "path_pattern": "/jmap", "behavior": "public" },
        { "path_pattern": "/jmap/*", "behavior": "public" },
        { "path_pattern": "/.well-known/jmap", "behavior": "public" },
        { "path_pattern": "/mcp", "behavior": "public" }
      ]
    }
  ],
  "app_launcher_visible": true,
  "allowed_idps": [],
  "auto_redirect_to_identity": false,
  "session_duration": "24h",
  "enable_binding_cookie": false,
  "http_only_cookie_attribute": true,
  "same_site_cookie_attribute": "lax",
  "options_preflight_bypass": false,
  "eager_redirect_cookie_setting": true
}
```

(An update replaces the whole app — include every setting to keep. Optionally add `{ "type": "public", "uri": "mailflare.dha02.workers.dev", "overrides": [ … same … ] }` as a second destination to preserve the current lockdown coverage of the workers.dev URL.)

---

## 10. Open questions for the owner (with recommendations)

| # | Question | Recommendation |
| --- | --- | --- |
| a | Allow list for the Access app until `/setup` is done | **`email: dha@hafamily.tech` only** until the admin row exists and onboarding completes; then `email_domain: hafamily.tech` (mirrors `Hafamily Agent`). Never widen before the first admin exists: the first Access identity becomes admin. |
| b | Who may auto-provision | **Anyone the Access policy allows.** No second allow list in the app: Access is the policy engine, and `getAccessUser` provisions first-seen emails (first admin, later `user`). `users.disabled = true` still rejects. |
| c | Keep `/register` public at all | **No.** Delete `/api/auth/register`, `/setup`'s register form and the `(auth)` register/login/forgot/reset pages. Accounts appear on first Access sign-in; admins can pre-create/role a user in Admin → Accounts (email + role, no password). |
| d | Drop `password_hash` vs keep nullable | **Drop it** (and `reset_email`, `totp_secret`, `totp_enabled`, `totp_confirmed_at`) in the same migration (`0044_access_only_auth.sql`), plus drop the four auth tables. Keep `users` rows. Update backup lists and add the legacy-row projection so old backups restore. If the owner wants a zero-risk first cut, the columns can be left in place for one deploy and dropped later, but the recommended single migration is clean and reversible via D1 Time Travel. |
| e | JWKS verification with WebCrypto (no dep) vs `jose` | **WebCrypto.** `jose` is not in `package-lock.json`; adding it means a dependency + lockfile change in the primary checkout and a bigger bundle. `crypto.subtle.importKey("jwk", …)` + `crypto.subtle.verify("RSASSA-PKCS1-v1_5", …)` is ~50 lines, runs natively in Workers and Node 22 tests, and keeps zero new dependencies. Choose `jose` only if the owner prefers a maintained library over the small code; if so, add `jose@^6` to `dependencies` and regenerate the lockfile in `~/repos/mailflare` (not the worktree). |
| f | Do API keys for browser apps (app passwords) survive | **Yes, unchanged.** `api_keys`, `src/lib/api-keys.ts` (bcrypt), `src/lib/api/key-auth.ts`, `/api/v1`, `/jmap`, `/mcp` and Settings → App passwords keep working; only browser session auth is replaced. `bcryptjs` stays only for API-key hashing. |
| g | Protect `mailflare.dha02.workers.dev` / previews | **Add `mailflare.dha02.workers.dev` as a second `public` destination of the same Access app** (same AUD/policy/overrides) so the current worker-destination lockdown coverage is preserved. Preview URLs stay outside Access at the edge and are rejected by the Worker's JWT verification; the static assets/landing shell on previews remain public. |
| h | Access session duration | **Keep `24h`** initially (matches `Hafamily Agent`, and the IdP session gives SSO), or set `720h` (30 days) to match the old 30-day `ep_session` cookie. Not part of the code; change on the Access app any time. |
| i | Should `requireUser` return 401 instead of throwing (Next 500)? | **Out of scope** for this change: 59 call sites throw by design (see `src/lib/api/auth.ts:18-22`). Access answers browser requests with a login redirect before the Worker, and `requireSessionUser` routes already return 401. A later mechanical card can migrate `requireUser` callers to the `requireSessionUser` pattern if 401 everywhere is wanted. |

---

## 11. Suggested follow-up cards

1. **Implement Access identity resolver + gate swap + client changes** (this plan, §3-§6): code, tests, docs; no schema migration yet, and the auto-provision insert carries the placeholder `passwordHash` while pre-0044 `password_hash` is `NOT NULL` (§4.1). Deploy and verify with the lockdown app still in place (no user-visible change).
2. **Swap the Access app** (owner, Cloudflare MCP `execute`): in-place update + owner-only allow policy + delete deny policy; verify checklist §8.5.
3. **Delete dead auth + migration** (§4, §7, §8): schema/migration, backup lists + legacy restore, UI/API cleanup, tests, baselines.
4. **Widen Access policy to `email_domain hafamily.tech`** after the first admin/onboarding exists.
