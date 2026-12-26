"use client";

import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { authFetch } from "@/lib/auth/client";
import type { AuthGuardProps } from "./auth-guard-types";
import { LoadingTransition } from "@/components/loading-transition";

type GuardState = "loading" | "authorized" | "denied";

export function AuthGuard({ children, requireMailbox, requireRole }: AuthGuardProps) {
	const pathname = usePathname();
	const router = useRouter();
	const [state, setState] = useState<GuardState>("loading");

	useEffect(() => {
		let cancelled = false;

		async function checkSession() {
			try {
				const response = await authFetch("/api/auth/me", {
					redirectOnUnauthorized: false,
					cache: "no-store",
					signal: AbortSignal.timeout(5_000),
				});
				if (cancelled) return;

				if (!response.ok) {
					if (response.status === 401) {
						setState("denied");
						return;
					}
					setState("authorized");
					return;
				}

				const data = (await response.json()) as { hasMailboxes?: boolean; isSetup?: boolean; user?: { role?: string } };

				if (requireMailbox && data.hasMailboxes === false && data.user?.role === "admin" && data.isSetup === false && pathname !== "/setup") {
					router.replace("/setup");
					return;
				}

				if (pathname === "/setup" && data.isSetup === true) {
					router.replace("/inbox");
					return;
				}

				if (requireRole && data.user?.role !== requireRole) {
					router.replace("/inbox");
					return;
				}

				setState("authorized");
			} catch {
				if (!cancelled) setState("authorized");
			}
		}

		void checkSession();

		return () => {
			cancelled = true;
		};
	}, [pathname, requireMailbox, requireRole, router]);

	if (state === "denied") {
		return (
			<div className="mx-auto flex min-h-[60vh] max-w-md flex-col items-center justify-center gap-3 px-6 text-center">
				<p className="text-sm text-neutral-700">
					No access — your Mailflare account is disabled. Ask an administrator, or sign out.
				</p>
				<a href="/cdn-cgi/access/logout" className="text-sm font-medium text-blue-600 hover:underline">
					Sign out
				</a>
			</div>
		);
	}

	return <LoadingTransition ready={state === "authorized"}>{children}</LoadingTransition>;
}
