import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

import { SqliteDatabase, applyMigrations } from "./helpers/d1-sqlite.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(tmpdir(), "mailflare-backup-restore-test-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	stdin: {
		contents: `
			export { restoreDatabaseRecords } from "./src/lib/backups/export.ts";
			export { BACKUP_TABLE_GROUPS } from "./src/lib/backups/table-groups.ts";
		`,
		resolveDir: root,
		sourcefile: "backup-restore-test-entry.ts",
	},
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	logLevel: "silent",
});

const { restoreDatabaseRecords, BACKUP_TABLE_GROUPS } = await import(pathToFileURL(join(outDir, "entry.mjs")).href);

const DROPPED_TABLES = ["sessions", "password_reset_tokens", "mfa_recovery_codes", "login_challenges"];

function pre0044Document() {
	const currentTables = BACKUP_TABLE_GROUPS.flatMap((group) => group.tables);
	const tables = Object.fromEntries(currentTables.map((table) => [table, []]));
	tables.users = [
		{
			id: "usr_legacy",
			email: "legacy@example.com",
			reset_email: "recovery@example.com",
			forwarding_email: "forward@example.com",
			password_hash: "$2a$12$legacyhash",
			name: "Legacy User",
			avatar_key: null,
			role: "admin",
			disabled: 0,
			can_manage_mailboxes: 1,
			keyboard_shortcuts_enabled: 1,
			spam_protection_enabled: 1,
			totp_secret: "JBSWY3DPEHPK3PXP",
			totp_enabled: 1,
			totp_confirmed_at: 1700000000,
			created_by_user_id: null,
			created_at: 1700000000,
		},
	];
	tables.sessions = [{ id: "ses_1", user_id: "usr_legacy", token_hash: "deadbeef", expires_at: 1700003600, created_at: 1700000000 }];
	tables.password_reset_tokens = [{ id: "prt_1", user_id: "usr_legacy", token_hash: "cafe", expires_at: 1700003600, used_at: null, created_at: 1700000000 }];
	tables.mfa_recovery_codes = [{ id: "mrc_1", user_id: "usr_legacy", code_hash: "beef", used_at: null, created_at: 1700000000 }];
	tables.login_challenges = [{ id: "lch_1", user_id: "usr_legacy", token_hash: "f00d", expires_at: 1700003600, created_at: 1700000000 }];
	return {
		format: "mailflare-database-backup",
		version: 1,
		createdAt: "2026-12-01T00:00:00.000Z",
		includedTables: [...currentTables, ...DROPPED_TABLES],
		tables,
	};
}

test("a pre-0044 backup (dropped tables + users auth columns) restores into the Access-only schema", async (t) => {
	const directory = mkdtempSync(join(tmpdir(), "mailflare-backup-restore-"));
	const database = new SqliteDatabase(join(directory, "mailflare.sqlite"));
	t.after(() => {
		try {
			database.db.close();
		} catch {}
		rmSync(directory, { recursive: true, force: true });
	});
	await applyMigrations(database, join(root, "drizzle", "migrations"));

	const content = new TextEncoder().encode(JSON.stringify(pre0044Document()));
	await restoreDatabaseRecords(database, content.buffer);

	const user = database.db.prepare("SELECT * FROM users WHERE id = ?").get("usr_legacy");
	assert.ok(user, "the legacy user row is restored");
	assert.equal(user.email, "legacy@example.com");
	assert.equal(user.name, "Legacy User");
	assert.equal(user.role, "admin");
	assert.equal(user.forwarding_email, "forward@example.com");
	assert.equal(user.can_manage_mailboxes, 1);
	const columns = database.db.prepare("PRAGMA table_info(users)").all().map((column) => column.name);
	assert.equal(columns.length, 12);
	assert.ok(!columns.includes("password_hash") && !columns.includes("reset_email") && !columns.includes("totp_secret"));
	for (const table of DROPPED_TABLES) {
		assert.equal(
			database.db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name = ?").get(table).count,
			0,
		);
	}
});

test("a backup that lists an unknown table in includedTables is still rejected", async (t) => {
	const directory = mkdtempSync(join(tmpdir(), "mailflare-backup-restore-"));
	const database = new SqliteDatabase(join(directory, "mailflare.sqlite"));
	t.after(() => {
		try {
			database.db.close();
		} catch {}
		rmSync(directory, { recursive: true, force: true });
	});
	await applyMigrations(database, join(root, "drizzle", "migrations"));

	const document = pre0044Document();
	document.includedTables.push("not_a_real_table");
	document.tables.not_a_real_table = [];
	const content = new TextEncoder().encode(JSON.stringify(document));
	await assert.rejects(restoreDatabaseRecords(database, content.buffer), /not a valid Mailflare backup/);
});
