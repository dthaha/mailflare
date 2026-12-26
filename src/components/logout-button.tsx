"use client";

import { Button } from "@/components/ui/button";
import { logoutClientSession } from "@/lib/auth/logout";

export function LogoutButton() {
	return (
		<Button
			variant="outline"
			className="w-full"
			onClick={() => {
				void logoutClientSession();
			}}
		>
			Log out
		</Button>
	);
}
