import { redirect } from "next/navigation";
import { AuthGuard } from "@/components/auth/auth-guard";
import { getCurrentUser } from "@/lib/auth/cookies";
import { getEnv } from "@/lib/cloudflare";
import { getPrimaryDomain } from "@/lib/user";
import { OnboardingClient } from "@/app/(auth)/onboarding/onboarding-client";

export const dynamic = "force-dynamic";

export default async function SetupPage() {
	const env = getEnv();
	const user = await getCurrentUser(env);
	if (!user) redirect("/");
	if (user.role !== "admin") redirect("/inbox");
	if (await getPrimaryDomain(env)) redirect("/inbox");
	return (
		<AuthGuard requireRole="admin">
			<OnboardingClient />
		</AuthGuard>
	);
}
