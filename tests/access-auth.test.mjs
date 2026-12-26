import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

import { SqliteDatabase, applyMigrations } from "./helpers/d1-sqlite.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(tmpdir(), "mailflare-access-auth-test-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: [join(root, "src/lib/auth/access.ts")],
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	logLevel: "silent",
});

const access = await import(pathToFileURL(join(outDir, "entry.mjs")).href);

const encoder = new TextEncoder();

function b64url(value) {
	const bytes = value instanceof Uint8Array ? value : encoder.encode(value);
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const DEFAULT_DOMAIN = "https://hafamily-prod.cloudflareaccess.com";
const DEFAULT_AUD = "28d2ba9a0bfaf752acc6845ab4755dbfb60d549dc229db6748514d78a8317569";
const NOW = Math.floor(Date.now() / 1000);

async function generateKey(kid = "test-kid") {
	const pair = await crypto.subtle.generateKey(
		{
			name: "RSASSA-PKCS1-v1_5",
			modulusLength: 2048,
			publicExponent: new Uint8Array([1, 0, 1]),
			hash: "SHA-256",
		},
		true,
		["sign", "verify"],
	);
	const exported = await crypto.subtle.exportKey("jwk", pair.publicKey);
	return { pair, jwk: { ...exported, kid, alg: "RS256", use: "sig" } };
}

async function signToken(
	{ pair, kid: signerKid = "test-kid" },
	{ header = {}, payload = {}, now = NOW, teamDomain = DEFAULT_DOMAIN, aud = DEFAULT_AUD, kid } = {},
) {
	const fullHeader = { alg: "RS256", kid: kid ?? signerKid, typ: "JWT", ...header };
	const fullPayload = {
		iss: teamDomain,
		aud: [aud],
		exp: now + 300,
		nbf: now - 30,
		type: "app",
		email: "Dha@Hafamily.tech",
		sub: "user-1",
		name: "Dha",
		...payload,
	};
	// JSON.stringify drops undefined keys, which is how claims are omitted on purpose.
	const signingInput = `${b64url(JSON.stringify(fullHeader))}.${b64url(JSON.stringify(fullPayload))}`;
	const signature = new Uint8Array(
		await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, encoder.encode(signingInput)),
	);
	return `${signingInput}.${b64url(signature)}`;
}

function requestWith(headers = {}) {
	return new Request("https://mail.hafamily.tech/api/auth/me", { headers });
}

async function withFetch(handler, fn) {
	const original = globalThis.fetch;
	globalThis.fetch = handler;
	try {
		return await fn();
	} finally {
		globalThis.fetch = original;
	}
}

async function quietly(fn) {
	const original = console.error;
	const entries = [];
	console.error = (...args) => entries.push(args);
	try {
		return await fn();
	} finally {
		console.error = original;
	}
}

const { verifyAccessToken, getAccessTokens, getAccessToken, getAccessIdentity, getAccessUser } = access;

let keyA;
let keyB;

before(async () => {
	keyA = await generateKey("test-kid");
	keyB = await generateKey("other-kid");
});

test("a valid Access token is accepted and normalized", async () => {
	const token = await signToken(keyA);
	const identity = await verifyAccessToken(token, [keyA.jwk], {
		teamDomain: `${DEFAULT_DOMAIN}/`,
		aud: DEFAULT_AUD,
		now: NOW,
	});
	assert.deepEqual(identity, { email: "dha@hafamily.tech", sub: "user-1", name: "Dha" });
});

test("aud may be a string equal to ACCESS_AUD or an array containing it", async () => {
	const stringAud = await signToken(keyA, { payload: { aud: DEFAULT_AUD } });
	assert.equal(
		(await verifyAccessToken(stringAud, [keyA.jwk], { teamDomain: DEFAULT_DOMAIN, aud: DEFAULT_AUD, now: NOW }))?.email,
		"dha@hafamily.tech",
	);
	const arrayAud = await signToken(keyA, { payload: { aud: ["another-app", DEFAULT_AUD] } });
	assert.equal(
		(await verifyAccessToken(arrayAud, [keyA.jwk], { teamDomain: DEFAULT_DOMAIN, aud: DEFAULT_AUD, now: NOW }))?.email,
		"dha@hafamily.tech",
	);
});

test("a token signed by another key, with a tampered payload, or with a wrong kid is rejected", async () => {
	const options = { teamDomain: DEFAULT_DOMAIN, aud: DEFAULT_AUD, now: NOW };
	// Same kid as the trusted key, but signed by a different private key.
	const foreignSignature = await signToken({ pair: keyB.pair, kid: keyA.jwk.kid });
	assert.equal(await verifyAccessToken(foreignSignature, [keyA.jwk], options), null);

	const valid = await signToken(keyA);
	const [headerPart, payloadPart, signaturePart] = valid.split(".");
	const payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8"));
	payload.email = "attacker@example.com";
	const tampered = `${headerPart}.${b64url(JSON.stringify(payload))}.${signaturePart}`;
	assert.equal(await verifyAccessToken(tampered, [keyA.jwk], options), null);

	const wrongKid = await signToken({ pair: keyA.pair, kid: "missing-kid" });
	assert.equal(await verifyAccessToken(wrongKid, [keyA.jwk], options), null);
});

test("alg none and HS256 are rejected", async () => {
	const options = { teamDomain: DEFAULT_DOMAIN, aud: DEFAULT_AUD, now: NOW };
	const noneToken = await signToken(keyA, { header: { alg: "none" } });
	assert.equal(await verifyAccessToken(noneToken, [keyA.jwk], options), null);
	const hsToken = await signToken(keyA, { header: { alg: "HS256" } });
	assert.equal(await verifyAccessToken(hsToken, [keyA.jwk], options), null);
});

test("issuer, audience, expiry, nbf, type and email claims are all enforced", async () => {
	const options = { teamDomain: DEFAULT_DOMAIN, aud: DEFAULT_AUD, now: NOW };
	const cases = [
		["wrong issuer", { iss: "https://other.cloudflareaccess.com" }],
		["wrong aud", { aud: ["some-other-aud"] }],
		["expired", { exp: NOW - 1 }],
		["future nbf", { nbf: NOW + 60 }],
		["org token", { type: "org" }],
		["missing email", { email: undefined }],
		["service token", { email: undefined, sub: "" }],
	];
	for (const [label, payload] of cases) {
		const token = await signToken(keyA, { payload });
		assert.equal(await verifyAccessToken(token, [keyA.jwk], options), null, `${label} must be rejected`);
	}

	const withoutNbf = await signToken(keyA, { payload: { nbf: undefined } });
	assert.ok(await verifyAccessToken(withoutNbf, [keyA.jwk], options));
});

test("malformed tokens do not throw", async () => {
	const options = { teamDomain: DEFAULT_DOMAIN, aud: DEFAULT_AUD, now: NOW };
	for (const token of ["", "abc", "a.b", "a.b.c.d", "a.!!!.c", "e30.e30.e30"]) {
		assert.equal(await verifyAccessToken(token, [keyA.jwk], options), null);
	}
});

test("getAccessTokens prefers the header and falls back to every CF_Authorization cookie", () => {
	assert.deepEqual(
		getAccessTokens(requestWith({ "Cf-Access-Jwt-Assertion": "header-token", Cookie: "CF_Authorization=cookie-token" })),
		["header-token"],
	);
	assert.deepEqual(
		getAccessTokens(requestWith({ Cookie: "CF_Authorization=first; other=value; CF_Authorization=second" })),
		["first", "second"],
	);
	assert.deepEqual(
		getAccessTokens(requestWith({ Cookie: "CF_Authorization=encoded%2Etoken" })),
		["encoded.token"],
	);
	assert.deepEqual(getAccessTokens(requestWith({ Cookie: "other=value" })), []);
	assert.equal(getAccessToken(requestWith({ "Cf-Access-Jwt-Assertion": "header-token" })), "header-token");
	assert.equal(getAccessToken(requestWith({ "Cf-Access-Authenticated-User-Email": "spoof@example.com" })), undefined);
});

test("an invalid asserting header fails closed even when a valid cookie is present", async () => {
	const domain = "https://fail-closed.cloudflareaccess.com";
	const key = await generateKey("fc-kid");
	const token = await signToken(key, { teamDomain: domain, kid: "fc-kid" });
	const env = { ACCESS_TEAM_DOMAIN: domain, ACCESS_AUD: DEFAULT_AUD };
	await withFetch(
		async () => new Response(JSON.stringify({ keys: [key.jwk] }), { status: 200 }),
		async () => {
			const identity = await getAccessIdentity(
				requestWith({ "Cf-Access-Jwt-Assertion": "not-a-jwt", Cookie: `CF_Authorization=${token}` }),
				env,
			);
			assert.equal(identity, null);
			const cookieOnly = await getAccessIdentity(requestWith({ Cookie: `CF_Authorization=broken; CF_Authorization=${token}` }), env);
			assert.equal(cookieOnly?.email, "dha@hafamily.tech");
		},
	);
});

test("getAccessIdentity verifies a token through the cached JWKS", async () => {
	const domain = "https://cached-jwks.cloudflareaccess.com";
	const key = await generateKey("cached-kid");
	let fetchCalls = 0;
	const env = { ACCESS_TEAM_DOMAIN: domain, ACCESS_AUD: DEFAULT_AUD };
	await withFetch(
		async () => {
			fetchCalls += 1;
			return new Response(JSON.stringify({ keys: [key.jwk] }), { status: 200 });
		},
		async () => {
			const first = await signToken(key, { teamDomain: domain, kid: "cached-kid" });
			const second = await signToken(key, {
				teamDomain: domain,
				kid: "cached-kid",
				payload: { email: "second@hafamily.tech" },
			});
			const one = await getAccessIdentity(requestWith({ "Cf-Access-Jwt-Assertion": first }), env);
			const two = await getAccessIdentity(requestWith({ "Cf-Access-Jwt-Assertion": second }), env);
			assert.equal(one?.email, "dha@hafamily.tech");
			assert.equal(two?.email, "second@hafamily.tech");
			assert.equal(fetchCalls, 1, "the 6-hour JWKS cache serves both requests");
		},
	);
});

test("coalesced JWKS fetches share one request", async () => {
	const domain = "https://coalesced-jwks.cloudflareaccess.com";
	const key = await generateKey("coalesced-kid");
	let fetchCalls = 0;
	const env = { ACCESS_TEAM_DOMAIN: domain, ACCESS_AUD: DEFAULT_AUD };
	await withFetch(
		async () => {
			fetchCalls += 1;
			await new Promise((resolve) => setTimeout(resolve, 10));
			return new Response(JSON.stringify({ keys: [key.jwk] }), { status: 200 });
		},
		async () => {
			const token = await signToken(key, { teamDomain: domain, kid: "coalesced-kid" });
			const request = () => requestWith({ "Cf-Access-Jwt-Assertion": token });
			const [first, second] = await Promise.all([
				getAccessIdentity(request(), env),
				getAccessIdentity(request(), env),
			]);
			assert.equal(first?.email, "dha@hafamily.tech");
			assert.equal(second?.email, "dha@hafamily.tech");
			assert.equal(fetchCalls, 1);
		},
	);
});

test("unknown kid refetches at most once every 60 seconds", async () => {
	const domain = "https://rotation-jwks.cloudflareaccess.com";
	const oldKey = await generateKey("rotation-old");
	const newKey = await generateKey("rotation-new");
	let fetchCalls = 0;
	const env = { ACCESS_TEAM_DOMAIN: domain, ACCESS_AUD: DEFAULT_AUD };
	await withFetch(
		async () => {
			fetchCalls += 1;
			const keys = fetchCalls === 1 ? [oldKey.jwk] : [oldKey.jwk, newKey.jwk];
			return new Response(JSON.stringify({ keys }), { status: 200 });
		},
		async () => {
			const oldToken = await signToken(oldKey, { teamDomain: domain, kid: "rotation-old" });
			const newToken = await signToken(newKey, { teamDomain: domain, kid: "rotation-new" });
			assert.equal(
				(await getAccessIdentity(requestWith({ "Cf-Access-Jwt-Assertion": oldToken }), env))?.email,
				"dha@hafamily.tech",
			);
			assert.equal(fetchCalls, 1);

			// A key rotated moments ago is not fetched yet: the 60s floor prevents a storm.
			assert.equal(await getAccessIdentity(requestWith({ "Cf-Access-Jwt-Assertion": newToken }), env), null);
			assert.equal(fetchCalls, 1);

			const realNow = Date.now;
			Date.now = () => realNow() + 61_000;
			try {
				assert.equal(
					(await getAccessIdentity(requestWith({ "Cf-Access-Jwt-Assertion": newToken }), env))?.email,
					"dha@hafamily.tech",
				);
				assert.equal(fetchCalls, 2);
			} finally {
				Date.now = realNow;
			}
		},
	);
});

test("a JWKS fetch failure fails closed and is retried on the next request", async () => {
	const domain = "https://failed-jwks.cloudflareaccess.com";
	const key = await generateKey("retry-kid");
	let fetchCalls = 0;
	const env = { ACCESS_TEAM_DOMAIN: domain, ACCESS_AUD: DEFAULT_AUD };
	await withFetch(
		async () => {
			fetchCalls += 1;
			if (fetchCalls === 1) return new Response("upstream error", { status: 502 });
			return new Response(JSON.stringify({ keys: [key.jwk] }), { status: 200 });
		},
		async () => {
			const token = await signToken(key, { teamDomain: domain, kid: "retry-kid" });
			await quietly(async () => {
				assert.equal(await getAccessIdentity(requestWith({ "Cf-Access-Jwt-Assertion": token }), env), null);
			});
			assert.equal(fetchCalls, 1);
			assert.equal(
				(await getAccessIdentity(requestWith({ "Cf-Access-Jwt-Assertion": token }), env))?.email,
				"dha@hafamily.tech",
			);
			assert.equal(fetchCalls, 2);
		},
	);
});

test("missing ACCESS_TEAM_DOMAIN or ACCESS_AUD fails closed with no bypass", async () => {
	await quietly(async () => {
		const token = await signToken(keyA);
		assert.equal(
			await getAccessIdentity(requestWith({ "Cf-Access-Jwt-Assertion": token }), { ACCESS_AUD: DEFAULT_AUD }),
			null,
		);
		assert.equal(
			await getAccessIdentity(requestWith({ "Cf-Access-Jwt-Assertion": token }), { ACCESS_TEAM_DOMAIN: DEFAULT_DOMAIN }),
			null,
		);
	});
});

test("ACCESS_DEV_EMAIL only authenticates outside production and never overrides a token", async () => {
	const previousNodeEnv = process.env.NODE_ENV;
	delete process.env.NODE_ENV;
	try {
		const env = { ACCESS_DEV_EMAIL: "Dev@Example.com" };
		assert.deepEqual(await getAccessIdentity(requestWith(), env), {
			email: "dev@example.com",
			sub: "dev:dev@example.com",
		});

		// A token candidate (even an invalid one) disables the dev seam.
		assert.equal(await getAccessIdentity(requestWith({ "Cf-Access-Jwt-Assertion": "broken" }), env), null);

		process.env.NODE_ENV = "production";
		assert.equal(await getAccessIdentity(requestWith(), env), null);
	} finally {
		if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
		else process.env.NODE_ENV = previousNodeEnv;
	}
});

function openDatabase(t, { migrated = true } = {}) {
	const directory = mkdtempSync(join(tmpdir(), "mailflare-access-users-"));
	const database = new SqliteDatabase(join(directory, "mailflare.sqlite"));
	t.after(() => {
		try {
			database.db.close();
		} catch {}
		rmSync(directory, { recursive: true, force: true });
	});
	if (migrated) {
		return applyMigrations(database, join(root, "drizzle", "migrations")).then(() => database);
	}
	return Promise.resolve(database);
}

function accessRequest() {
	return new Request("https://mail.hafamily.tech/api/auth/me");
}

test("getAccessUser runs pending migrations lazily and makes the first user admin", async (t) => {
	const previousNodeEnv = process.env.NODE_ENV;
	delete process.env.NODE_ENV;
	t.after(() => {
		if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
		else process.env.NODE_ENV = previousNodeEnv;
	});
	const database = await openDatabase(t, { migrated: false });
	const env = { DB: database, ACCESS_DEV_EMAIL: "Owner@Example.com" };

	const user = await getAccessUser(env, accessRequest());
	assert.ok(user, "the first Access identity is provisioned");
	assert.equal(user.email, "owner@example.com");
	assert.equal(user.role, "admin");
	assert.equal(user.name, "owner");
	assert.equal(database.db.prepare("SELECT count(*) AS count FROM users").get().count, 1);
	assert.equal(database.db.prepare("SELECT action FROM audit_logs WHERE action = 'auth.login'").get()?.action, "auth.login");

	const again = await getAccessUser(env, accessRequest());
	assert.equal(again.id, user.id);
	assert.equal(database.db.prepare("SELECT count(*) AS count FROM users").get().count, 1);
	assert.equal(database.db.prepare("SELECT count(*) AS count FROM audit_logs WHERE action = 'auth.login'").get().count, 1);
});

test("getAccessUser provisions later users as users and matches email case-insensitively", async (t) => {
	const previousNodeEnv = process.env.NODE_ENV;
	delete process.env.NODE_ENV;
	t.after(() => {
		if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
		else process.env.NODE_ENV = previousNodeEnv;
	});
	const database = await openDatabase(t);
	const env = { DB: database, ACCESS_DEV_EMAIL: "First@Example.com" };
	const first = await getAccessUser(env, accessRequest());
	assert.equal(first.role, "admin");

	env.ACCESS_DEV_EMAIL = "Second@Example.com";
	const second = await getAccessUser(env, accessRequest());
	assert.equal(second.role, "user");
	assert.equal(second.email, "second@example.com");

	env.ACCESS_DEV_EMAIL = "FIRST@example.com";
	const again = await getAccessUser(env, accessRequest());
	assert.equal(again.id, first.id);
	assert.equal(again.role, "admin");
	assert.equal(database.db.prepare("SELECT count(*) AS count FROM users").get().count, 2);
});

test("getAccessUser rejects a disabled user and returns an enabled existing row", async (t) => {
	const previousNodeEnv = process.env.NODE_ENV;
	delete process.env.NODE_ENV;
	t.after(() => {
		if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
		else process.env.NODE_ENV = previousNodeEnv;
	});
	const database = await openDatabase(t);
	database.db.exec(`
		INSERT INTO users (id, email, name, role, disabled, created_at)
		VALUES ('usr_disabled', 'disabled@example.com', 'Disabled', 'user', 1, 1);
		INSERT INTO users (id, email, name, role, disabled, created_at)
		VALUES ('usr_enabled', 'enabled@example.com', 'Enabled', 'user', 0, 1);
	`);

	const env = { DB: database, ACCESS_DEV_EMAIL: "disabled@example.com" };
	assert.equal(await getAccessUser(env, accessRequest()), null);

	env.ACCESS_DEV_EMAIL = "enabled@example.com";
	const enabled = await getAccessUser(env, accessRequest());
	assert.equal(enabled.id, "usr_enabled");
	assert.equal(database.db.prepare("SELECT count(*) AS count FROM users").get().count, 2);
});

test("migration 0044 leaves users with the 12 Access-only columns and drops the auth tables", async (t) => {
	const database = await openDatabase(t);
	const columns = database.db.prepare("PRAGMA table_info(users)").all().map((column) => column.name);
	assert.deepEqual(columns.sort(), [
		"avatar_key", "can_manage_mailboxes", "created_at", "created_by_user_id",
		"disabled", "email", "forwarding_email", "id", "keyboard_shortcuts_enabled",
		"name", "role", "spam_protection_enabled",
	]);
	for (const table of ["sessions", "password_reset_tokens", "mfa_recovery_codes", "login_challenges"]) {
		assert.equal(
			database.db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name = ?").get(table).count,
			0,
			`${table} must be dropped`,
		);
	}
});
