/** Cloudflare Access owns the browser session; logout clears its cookie. */
export async function logoutClientSession(): Promise<void> {
	if (typeof window !== "undefined") {
		// Access handles the sign-in redirect for this edge path, not a Next.js route.
		// eslint-disable-next-line @next/next/no-location-assign-relative-destination
		window.location.assign("/cdn-cgi/access/logout");
	}
}
