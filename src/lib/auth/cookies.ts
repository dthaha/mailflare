import { headers } from "next/headers";
import { getAccessUser } from "@/lib/auth/access";

async function getRequestFromHeaders(): Promise<Request> {
	const store = await headers();
	return new Request("https://mailflare.internal/", { headers: new Headers(store) });
}

export async function getCurrentUser(env: CloudflareEnv, request?: Request) {
	return getAccessUser(env, request ?? (await getRequestFromHeaders()));
}

export async function requireUser(env: CloudflareEnv, request?: Request) {
	const user = await getCurrentUser(env, request);
	if (!user) throw new Error("Unauthorized");
	return user;
}
