import type { DatabaseBackupTable } from "./types";

/**
 * Tables that backup documents written before migration 0044 list in
 * `includedTables` and `tables`. Cloudflare Access replaced local sign-in, so
 * 0044 drops these tables. Old documents must still validate; restore ignores
 * their rows because it only iterates BACKUP_TABLES.
 *
 * Kept out of export.ts / table-groups.ts / types.d.ts so those three files
 * never name a dropped table again; tests/manual-dns-mode.test.mjs guards them.
 */
export const LEGACY_BACKUP_TABLES = [
	"sessions",
	"password_reset_tokens",
	"mfa_recovery_codes",
	"login_challenges",
] as const;

export type LegacyBackupTable = (typeof LEGACY_BACKUP_TABLES)[number];
export type DatabaseBackupTableName = DatabaseBackupTable | LegacyBackupTable;
