import type { ReactNode } from "react";

export type AuthGuardProps = {
	children: ReactNode;
	requireMailbox?: boolean;
	requireRole?: "admin";
};
