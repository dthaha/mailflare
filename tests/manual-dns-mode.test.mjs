import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(join(root, path), "utf8");

function sourceFiles(dir = "src", found = []) {
	for (const entry of readdirSync(join(root, dir))) {
		const relative = join(dir, entry);
		if (statSync(join(root, relative)).isDirectory()) sourceFiles(relative, found);
		else if (/\.(ts|tsx)$/.test(entry)) found.push(relative);
	}
	return found;
}

test("no source file calls the Cloudflare API", () => {
	// https://cloudflare-dns.com/dns-query in src/lib/dns-query.ts is a public
	// DNS-over-HTTPS resolver, not the account API, and is the only allowed host.
	const offenders = sourceFiles()
		.filter((file) => file !== "src/lib/dns-query.ts")
		.filter((file) => /api\.cloudflare\.com/.test(read(file)));
	assert.deepEqual(offenders, [], `these files talk to the Cloudflare API: ${offenders.join(", ")}`);
});

test("the env declares no Cloudflare credentials", () => {
	const env = read("env.d.ts");
	for (const name of ["CF_TOKEN", "CF_API_KEY", "CF_EMAIL", "CF_ACCOUNT_ID"]) {
		assert.ok(!new RegExp(`\\b${name}\\b`).test(env), `env.d.ts must not declare ${name}`);
	}
});

test("the API shim cannot authenticate or build a request", () => {
	const shim = read("src/lib/cloudflare-api.ts");
	assert.match(shim, /export function cfRequest\b/, "cfRequest stays as the tripwire");
	assert.doesNotMatch(shim, /Authorization/i, "no auth header may be constructed");
	assert.doesNotMatch(shim, /fetch\(/, "the shim must not perform requests");
	assert.match(shim, /export async function ensureEmailRoutingRuleToWorker/, "mailbox paths keep their no-op");
});

test("provisioning records every domain as manually managed", () => {
	const src = read("src/lib/domains/provision.ts");
	assert.match(src, /export const MANUAL_ZONE_ID = "manual"/);
	assert.match(src, /zone: \{ id: MANUAL_ZONE_ID, name: normalized \}/);
	assert.doesNotMatch(src, /@\/lib\/cloudflare-api/, "provisioning must not import the API client");
	assert.doesNotMatch(src, /hasCloudflareCredentials/, "there is no credential branch left");
});

test("the entitlement layer is local and always on", () => {
	const service = read("src/lib/licenses/service.ts");
	assert.doesNotMatch(service, /fetch\(/, "licensing must not call out");
	assert.match(service, /canManageAccounts: true/);
	assert.match(service, /canCustomizeBranding: true/);
	assert.match(service, /canForwardEmail: true/);
	assert.ok(
		!/paymug/i.test(sourceFiles().map(read).join("\n")),
		"no source file may reference the upstream licensing service",
	);
});

test("mail for an unresolved recipient is rejected before anything is stored", () => {
	// The apex catch-all hands every address to the Worker, so an address with no mailbox
	// and no matching routing rule must be refused at the door. Storing first and letting
	// the queue consumer drop it would leave an orphan R2 object and bounce nothing.
	const src = read("worker.ts")
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/\/\/.*$/gm, "");
	const reject = 'message.setReject("No such recipient");';
	const store = "await storeRawToR2(env, message.from, message.to, raw);";
	const rejectAt = src.indexOf(reject);
	const storeAt = src.indexOf(store);

	assert.notEqual(rejectAt, -1, "the no-decision reject must exist in worker.ts");
	assert.notEqual(storeAt, -1, "resolved mail must still be stored to R2");
	assert.ok(
		rejectAt < storeAt,
		"the no-decision reject must come before storeRawToR2, or unknown recipients get stored then dropped",
	);
	assert.match(
		src.slice(Math.max(0, rejectAt - 120), rejectAt),
		/if\s*\(\s*!decision\s*\)\s*\{/,
		"the reject must be gated on !decision, not on the block-rule decision.action check",
	);
});

test("the Access JWT is verified, not just decoded", () => {
	const src = read("src/lib/auth/access.ts");
	// Framework-free: route handlers, server components and worker.ts all import this.
	assert.doesNotMatch(src, /from "next\/headers"/);
	assert.match(src, /Cf-Access-Jwt-Assertion/);
	assert.match(src, /CF_Authorization/);
	assert.match(src, /crypto\.subtle\.verify/);
	assert.match(src, /RSASSA-PKCS1-v1_5/);
	assert.match(src, /ACCESS_TEAM_DOMAIN/);
	assert.match(src, /ACCESS_AUD/);
	assert.match(src, /ACCESS_DEV_EMAIL/);
	assert.match(src, /process\.env\.NODE_ENV === "production"/);
	assert.match(src, /\biss\b/);
	assert.match(src, /\baud\b/);
	assert.match(src, /\bexp\b/);
	assert.match(src, /\bnbf\b/);
	assert.match(src, /\btype\b/);
	assert.match(src, /"app"/);
	assert.match(src, /\bemail\b/);
	assert.doesNotMatch(src, /Cf-Access-Authenticated-User-Email/, "the unsigned email header is never trusted");
	assert.doesNotMatch(src, /SKIP_AUTH|BYPASS_ACCESS/);
});

test("the browser gate reads Access instead of the session cookie", () => {
	const src = read("src/lib/auth/cookies.ts");
	assert.doesNotMatch(src, /ep_session/);
	assert.doesNotMatch(src, /getUserFromSession/);
	assert.doesNotMatch(src, /SESSION_COOKIE/);
	assert.match(src, /getAccessUser/);
	assert.match(src, /export async function requireUser\(env: CloudflareEnv, request\?: Request\)/);
});

test("the realtime WebSocket authenticates through Access", () => {
	const src = read("worker.ts");
	assert.match(src, /getAccessUser\(env, request\)/);
	assert.doesNotMatch(src, /getUserFromSession/);
	assert.doesNotMatch(src, /getSessionTokenFromRequest/);
	assert.doesNotMatch(src, /ep_session/);
	const realtimeUtils = read("src/lib/realtime/utils.ts");
	assert.doesNotMatch(realtimeUtils, /getSessionTokenFromRequest/);
	assert.doesNotMatch(realtimeUtils, /ep_session/);
});

test("Access config is explicit in wrangler.jsonc and env.d.ts", () => {
	const wrangler = read("wrangler.jsonc");
	assert.match(wrangler, /"ACCESS_TEAM_DOMAIN"\s*:\s*"https:\/\/hafamily-prod\.cloudflareaccess\.com"/);
	assert.match(wrangler, /"ACCESS_AUD"\s*:\s*"28d2ba9a0bfaf752acc6845ab4755dbfb60d549dc229db6748514d78a8317569"/);
	const env = read("env.d.ts");
	assert.match(env, /ACCESS_TEAM_DOMAIN\?: string/);
	assert.match(env, /ACCESS_AUD\?: string/);
	assert.match(env, /ACCESS_DEV_EMAIL\?: string/);
	assert.match(read(".dev.vars.example"), /ACCESS_DEV_EMAIL/);
	assert.doesNotMatch(read("package.json"), /"jose"/, "the Access verification stays on WebCrypto");
});

function apiRouteFiles(dir = "src/app/api", found = []) {
	for (const entry of readdirSync(join(root, dir))) {
		const relative = join(dir, entry).split("\\").join("/");
		if (statSync(join(root, relative)).isDirectory()) apiRouteFiles(relative, found);
		else if (entry === "route.ts") found.push(relative);
	}
	return found;
}

function expandRouteSource(file) {
	let src = read(file);
	const dir = dirname(file);
	const reexport = /export\s*\{[^}]*\}\s*from\s*"(\.[^"]+)"/g;
	let match;
	while ((match = reexport.exec(src))) {
		try {
			src += `\n${read(join(dir, `${match[1]}.ts`))}`;
		} catch {
			// A dangling re-export stays a compile error; the source scan only enforces the guard.
		}
	}
	return src;
}

test("every browser mutating API route enforces a same-origin CSRF check", () => {
	// API-key routes (/api/v1/**) do not use the Access cookie and have their own auth.
	const mutatingRoute = /export\s+(?:async\s+)?function\s+(POST|PUT|PATCH|DELETE)\b/;
	const reexportingMutation = /export\s*\{[^}]*\b(POST|PUT|PATCH|DELETE)\b[^}]*\}\s*from\s*"/;
	const offenders = [];
	for (const file of apiRouteFiles()) {
		if (file.startsWith("src/app/api/v1/")) continue;
		const routeSource = read(file);
		if (!mutatingRoute.test(routeSource) && !reexportingMutation.test(routeSource)) continue;
		if (!/hasValidSessionMutationOrigin|requireSameOrigin/.test(expandRouteSource(file))) {
			offenders.push(file);
		}
	}
	assert.deepEqual(offenders, [], `these mutating routes have no same-origin check: ${offenders.join(", ")}`);
});

test("the origin guard does not trust a Bearer token", () => {
	const src = read("src/lib/auth/origin.ts");
	assert.doesNotMatch(src, /headers\.get\("Authorization"\)/);
	assert.doesNotMatch(src, /Bearer/);
	assert.match(src, /export function requireSameOrigin\(request: Request\)/);
	assert.match(src, /Sec-Fetch-Site/);
});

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

test("bcryptjs is only imported for API key hashing", () => {
	const importsBcrypt = /from\s+["']bcryptjs["']|require\(["']bcryptjs["']\)/;
	const offenders = sourceFiles().filter((file) => importsBcrypt.test(read(file)) && file !== "src/lib/api-keys.ts");
	assert.deepEqual(offenders, []);
});

test("local auth routes, pages and dead auth modules stay deleted", () => {
	for (const path of [
		"src/app/api/auth/login",
		"src/app/api/auth/logout",
		"src/app/api/auth/register",
		"src/app/api/auth/mfa",
		"src/app/api/auth/password-reset",
		"src/app/api/settings/password",
		"src/app/api/settings/mfa",
		"src/app/api/setup",
		"src/app/(auth)/login",
		"src/app/(auth)/register",
		"src/app/(auth)/forgot-password",
		"src/app/(auth)/reset-password",
		"src/app/(settings)/settings/security",
		"src/components/auth/turnstile.tsx",
		"src/lib/auth/password.ts",
		"src/lib/auth/session.ts",
		"src/lib/auth/mfa.ts",
		"src/lib/auth/totp.ts",
		"src/lib/auth/login-challenge.ts",
		"src/lib/auth/password-reset.ts",
		"src/lib/auth/recovery-codes.ts",
		"src/lib/auth/rate-limit.ts",
		"src/lib/auth/turnstile.ts",
		"src/lib/email/system-mail.ts",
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
	assert.doesNotMatch(env, /LOGIN_RATE_LIMIT/);
	const pkg = read("package.json");
	assert.doesNotMatch(pkg, /"qrcode"|"@types\/qrcode"|TURNSTILE/);
	assert.doesNotMatch(read("src/lib/security/headers.ts"), /challenges\.cloudflare\.com/);
});

test("backup lists match the Access-only schema", () => {
	for (const file of ["src/lib/backups/export.ts", "src/lib/backups/table-groups.ts", "src/lib/backups/types.d.ts"]) {
		const src = read(file);
		for (const table of ["sessions", "password_reset_tokens", "mfa_recovery_codes", "login_challenges"]) {
			assert.doesNotMatch(src, new RegExp(`["']${table}["']`), `${file} still lists ${table}`);
		}
	}
	assert.match(read("src/lib/backups/legacy-tables.ts"), /sessions/);
	assert.match(read("src/lib/backups/legacy-tables.ts"), /LEGACY_BACKUP_TABLES/);
	const schema = read("src/db/schema/index.ts");
	assert.doesNotMatch(schema, /passwordHash|password_hash|totpSecret|totpEnabled|resetEmail/);
	const migration = read("drizzle/migrations/0044_access_only_auth.sql");
	assert.match(migration, /DROP TABLE `sessions`/);
	assert.match(migration, /DROP TABLE `password_reset_tokens`/);
	assert.match(migration, /DROP TABLE `mfa_recovery_codes`/);
	assert.match(migration, /DROP TABLE `login_challenges`/);
	assert.match(migration, /ALTER TABLE `users` DROP COLUMN `password_hash`/);
	assert.match(migration, /ALTER TABLE `users` DROP COLUMN `reset_email`/);
	assert.match(migration, /ALTER TABLE `users` DROP COLUMN `totp_secret`/);
	assert.match(migration, /ALTER TABLE `users` DROP COLUMN `totp_enabled`/);
	assert.match(migration, /ALTER TABLE `users` DROP COLUMN `totp_confirmed_at`/);
	assert.doesNotMatch(migration, /CREATE TABLE|DROP TABLE `users`/, "users is altered in place, not rebuilt");
});
