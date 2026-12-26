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
