export type UserRole = "admin" | "user";

export type SessionUser = {
	id: string;
	email: string;
	forwardingEmail: string | null;
	name: string;
	role: UserRole;
	disabled: boolean;
	canManageMailboxes: boolean;
	keyboardShortcutsEnabled: boolean;
	spamProtectionEnabled: boolean;
	createdByUserId: string | null;
	createdAt: Date;
};
