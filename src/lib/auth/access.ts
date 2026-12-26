import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { users } from "@/db/schema";
import { recordAuthActivity } from "@/lib/auth/activity";
import { hasAdminAccount } from "@/lib/auth/setup";
import { isMissingUsersTableError } from "@/lib/auth/setup-utils";
import { newId } from "@/lib/ids";
import { applyPendingMigrations } from "@/lib/migrations/service";

/**
 * Cloudflare Access identity resolver.
 *
 * Framework-free on purpose: route handlers (`getCurrentUser`), server
 * components and `worker.ts` (WebSocket upgrades) all import this module, so it
 * must never import `next/headers`.
 */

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

const JWKS_TTL_MS = 6 * 60 * 60 * 1000;
const JWKS_MIN_REFRESH_MS = 60 * 1000;

type JwksCacheEntry = {
	fetchedAt: number;
	lastAttemptAt: number;
	keys: AccessJwk[];
};

const jwksCache = new Map<string, JwksCacheEntry>();
const jwksInFlight = new Map<string, Promise<AccessJwk[] | null>>();
const importedKeys = new Map<string, CryptoKey>();

/** All candidate tokens: the header first, then every CF_Authorization cookie value. */
export function getAccessTokens(request: Request): string[] {
	const headerToken = request.headers.get(ACCESS_JWT_HEADER)?.trim();
	// Fail closed: when the asserting header is present it is the only candidate,
	// so an invalid header is never rescued by a cookie value.
	if (headerToken) return [headerToken];

	const cookieHeader = request.headers.get("Cookie");
	if (!cookieHeader) return [];

	const tokens: string[] = [];
	for (const part of cookieHeader.split(";")) {
		const trimmed = part.trim();
		if (!trimmed) continue;
		const separator = trimmed.indexOf("=");
		if (separator === -1) continue;
		const name = trimmed.slice(0, separator).trim();
		if (name !== ACCESS_JWT_COOKIE) continue;
		const rawValue = trimmed.slice(separator + 1).trim();
		if (!rawValue) continue;
		let value = rawValue;
		try {
			value = decodeURIComponent(rawValue);
		} catch {
			// Keep the undecoded value; verification rejects anything that is not a JWT.
		}
		if (value) tokens.push(value);
	}
	return tokens;
}

/** Header token, or the first CF_Authorization cookie value. */
export function getAccessToken(request: Request): string | undefined {
	return getAccessTokens(request)[0];
}

/**
 * Pure verification seam (unit-testable with a generated RSA keypair + JWKS):
 * checks header alg, RS256 signature against the JWKS key with matching kid,
 * then iss, aud, exp, nbf, type and email.
 */
export async function verifyAccessToken(
	token: string,
	jwks: AccessJwk[],
	options: { teamDomain: string; aud: string; now?: number },
): Promise<AccessIdentity | null> {
	const decoded = decodeJwt(token);
	if (!decoded) return null;

	const { header, payload, signature, signingInput } = decoded;
	if (header.alg !== "RS256") return null;
	if (typeof header.kid !== "string" || header.kid.length === 0) return null;

	const candidates = selectKeys(jwks, header.kid);
	if (candidates.length === 0) return null;

	const signingBytes = new TextEncoder().encode(signingInput);
	let verified = false;
	for (const jwk of candidates) {
		const key = await importJwk(jwk);
		if (!key) continue;
		try {
			verified = await crypto.subtle.verify(
				"RSASSA-PKCS1-v1_5",
				key,
				signature,
				signingBytes,
			);
		} catch {
			verified = false;
		}
		if (verified) break;
	}
	if (!verified) return null;

	const teamDomain = normalizeTeamDomain(options.teamDomain);
	const aud = options.aud?.trim();
	if (!teamDomain || !aud) return null;

	const now = options.now ?? Math.floor(Date.now() / 1000);
	if (payload.iss !== teamDomain) return null;
	const tokenAud = payload.aud;
	const audMatches =
		typeof tokenAud === "string"
			? tokenAud === aud
			: Array.isArray(tokenAud) && tokenAud.some((value) => value === aud);
	if (!audMatches) return null;
	if (typeof payload.exp !== "number" || !(payload.exp > now)) return null;
	if (payload.nbf !== undefined && (typeof payload.nbf !== "number" || payload.nbf > now)) {
		return null;
	}
	if (payload.type !== "app") return null;
	if (typeof payload.email !== "string") return null;
	const email = payload.email.trim().toLowerCase();
	if (!email.includes("@")) return null;

	const sub = typeof payload.sub === "string" ? payload.sub : "";
	const name = typeof payload.name === "string" && payload.name.trim() ? payload.name.trim() : undefined;
	return name ? { email, sub, name } : { email, sub };
}

/** Reads the header (or CF_Authorization cookie), verifies it, returns the identity or null. */
export async function getAccessIdentity(
	request: Request,
	env: CloudflareEnv,
): Promise<AccessIdentity | null> {
	const tokens = getAccessTokens(request);
	if (tokens.length === 0) {
		const devEmail = getDevEmail(env);
		if (devEmail) return { email: devEmail, sub: `dev:${devEmail}` };
		return null;
	}

	const teamDomain = normalizeTeamDomain(env.ACCESS_TEAM_DOMAIN);
	const aud = env.ACCESS_AUD?.trim();
	if (!teamDomain || !aud) {
		console.error("Access JWT verification is not configured: set ACCESS_TEAM_DOMAIN and ACCESS_AUD");
		return null;
	}

	for (const token of tokens) {
		const identity = await verifyTokenWithJwks(token, teamDomain, aud);
		if (identity) return identity;
	}
	return null;
}

/** Verifies the Access identity and maps it to a users row (auto-provisioning on first sight). */
export async function getAccessUser(
	env: CloudflareEnv,
	request: Request,
): Promise<typeof users.$inferSelect | null> {
	const identity = await getAccessIdentity(request, env);
	if (!identity) return null;

	const email = identity.email.trim().toLowerCase();
	if (!email) return null;
	if (!env.DB) return null;

	let user: typeof users.$inferSelect | null;
	try {
		user = await findUserByEmail(env, email);
	} catch (error) {
		if (!isMissingUsersTableError(error)) throw error;
		await applyPendingMigrations(env.DB);
		user = await findUserByEmail(env, email);
	}

	if (user) return user.disabled ? null : user;

	const firstAdmin = !(await hasAdminAccount(env));
	const name = identity.name?.trim() || email.split("@")[0];
	const db = getDb(env);
	await db
		.insert(users)
		.values({
			id: newId("usr"),
			email,
			name,
			role: firstAdmin ? "admin" : "user",
			// Pre-0044 `users.password_hash` is NOT NULL. Access owns sign-in, so no
			// password can ever match this placeholder; it goes away with migration 0044.
			passwordHash: "!access:" + crypto.randomUUID(),
		})
		.onConflictDoNothing();

	const provisioned = await findUserByEmail(env, email);
	if (!provisioned) return null;
	if (!provisioned.disabled) {
		await recordAuthActivity(env, { action: "auth.login", userId: provisioned.id, request });
	}
	return provisioned.disabled ? null : provisioned;
}

async function findUserByEmail(
	env: CloudflareEnv,
	email: string,
): Promise<typeof users.$inferSelect | null> {
	const db = getDb(env);
	const [row] = await db.select().from(users).where(eq(users.email, email)).limit(1);
	return row ?? null;
}

function normalizeTeamDomain(value: string | undefined): string {
	return (value ?? "").trim().replace(/\/+$/, "");
}

function getDevEmail(env: CloudflareEnv): string | null {
	if (process.env.NODE_ENV === "production") return null;
	const email = env.ACCESS_DEV_EMAIL?.trim().toLowerCase();
	if (!email || !email.includes("@")) return null;
	return email;
}

async function verifyTokenWithJwks(
	token: string,
	teamDomain: string,
	aud: string,
): Promise<AccessIdentity | null> {
	const header = readTokenHeader(token);
	if (!header) return null;
	if (header.alg !== "RS256" || typeof header.kid !== "string" || header.kid.length === 0) {
		return null;
	}
	const kid = header.kid;

	const now = Date.now();
	const cached = jwksCache.get(teamDomain);
	let keys: AccessJwk[] | null;
	if (!cached || now - cached.fetchedAt >= JWKS_TTL_MS) {
		keys = await fetchJwks(teamDomain);
	} else if (selectKeys(cached.keys, kid).length > 0) {
		keys = cached.keys;
	} else if (now - cached.lastAttemptAt >= JWKS_MIN_REFRESH_MS) {
		// A rotated signing key: refetch once, throttled so an unauthenticated
		// request storm cannot hammer the certs endpoint.
		keys = await fetchJwks(teamDomain);
	} else {
		return null;
	}
	if (!keys || keys.length === 0) return null;
	return verifyAccessToken(token, keys, { teamDomain, aud });
}

async function fetchJwks(teamDomain: string): Promise<AccessJwk[] | null> {
	const inFlight = jwksInFlight.get(teamDomain);
	if (inFlight) return inFlight;

	const existing = jwksCache.get(teamDomain);
	const attemptAt = Date.now();
	const pending = (async () => {
		try {
			const response = await fetch(`${teamDomain}/cdn-cgi/access/certs`, {
				headers: { Accept: "application/json" },
			});
			if (!response.ok) {
				console.error("Access JWKS fetch failed", { status: response.status, teamDomain });
				rememberFailure(teamDomain, existing, attemptAt);
				return null;
			}
			const body = (await response.json()) as { keys?: unknown };
			const keys = Array.isArray(body?.keys) ? body.keys.filter(isAccessJwk) : [];
			if (keys.length === 0) {
				console.error("Access JWKS fetch failed: response has no RSA signing keys", { teamDomain });
				rememberFailure(teamDomain, existing, attemptAt);
				return null;
			}
			jwksCache.set(teamDomain, { fetchedAt: Date.now(), lastAttemptAt: attemptAt, keys });
			return keys;
		} catch (error) {
			console.error("Access JWKS fetch failed", error);
			rememberFailure(teamDomain, existing, attemptAt);
			return null;
		} finally {
			jwksInFlight.delete(teamDomain);
		}
	})();

	jwksInFlight.set(teamDomain, pending);
	return pending;
}

function rememberFailure(
	teamDomain: string,
	existing: JwksCacheEntry | undefined,
	attemptAt: number,
): void {
	// Do not advance `fetchedAt`, so the next request retries the fetch; keep any
	// still-fresh keys from an earlier successful fetch.
	jwksCache.set(teamDomain, {
		fetchedAt: existing?.fetchedAt ?? 0,
		lastAttemptAt: attemptAt,
		keys: existing?.keys ?? [],
	});
}

function isAccessJwk(value: unknown): value is AccessJwk {
	if (!value || typeof value !== "object") return false;
	const jwk = value as AccessJwk;
	return jwk.kty === "RSA" && typeof jwk.n === "string" && typeof jwk.e === "string";
}

function selectKeys(jwks: AccessJwk[], kid: string): AccessJwk[] {
	return jwks.filter(
		(jwk) =>
			jwk.kid === kid &&
			jwk.kty === "RSA" &&
			(jwk.use == null || jwk.use === "sig") &&
			(jwk.alg == null || jwk.alg === "RS256") &&
			typeof jwk.n === "string" &&
			typeof jwk.e === "string",
	);
}

async function importJwk(jwk: AccessJwk): Promise<CryptoKey | null> {
	if (typeof jwk.n !== "string" || typeof jwk.e !== "string") return null;
	const cacheKey = `${jwk.kid ?? ""}:${jwk.n}`;
	const cached = importedKeys.get(cacheKey);
	if (cached) return cached;
	try {
		const key = await crypto.subtle.importKey(
			"jwk",
			{ kty: "RSA", n: jwk.n, e: jwk.e },
			{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
			false,
			["verify"],
		);
		importedKeys.set(cacheKey, key);
		return key;
	} catch {
		return null;
	}
}

type DecodedJwt = {
	header: Record<string, unknown>;
	payload: Record<string, unknown>;
	signature: Uint8Array<ArrayBuffer>;
	signingInput: string;
};

function decodeJwt(token: string): DecodedJwt | null {
	const parts = token.split(".");
	if (parts.length !== 3 || parts.some((part) => part.length === 0)) return null;
	const [headerPart, payloadPart, signaturePart] = parts;
	const headerBytes = base64UrlToBytes(headerPart);
	const payloadBytes = base64UrlToBytes(payloadPart);
	const signature = base64UrlToBytes(signaturePart);
	if (!headerBytes || !payloadBytes || !signature) return null;
	try {
		const header = JSON.parse(new TextDecoder().decode(headerBytes)) as unknown;
		const payload = JSON.parse(new TextDecoder().decode(payloadBytes)) as unknown;
		if (!isRecord(header) || !isRecord(payload)) return null;
		return { header, payload, signature, signingInput: `${headerPart}.${payloadPart}` };
	} catch {
		return null;
	}
}

function readTokenHeader(token: string): Record<string, unknown> | null {
	const parts = token.split(".");
	if (parts.length !== 3 || !parts[0]) return null;
	const bytes = base64UrlToBytes(parts[0]);
	if (!bytes) return null;
	try {
		const header = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
		return isRecord(header) ? header : null;
	} catch {
		return null;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> | null {
	if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
	const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
	const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
	try {
		const binary = atob(padded);
		const bytes = new Uint8Array(new ArrayBuffer(binary.length));
		for (let index = 0; index < binary.length; index += 1) {
			bytes[index] = binary.charCodeAt(index);
		}
		return bytes;
	} catch {
		return null;
	}
}
