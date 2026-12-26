/**
 * Same-origin CSRF guard for mutating route handlers. The browser credential is
 * a cookie (Cloudflare Access's CF_Authorization), so every POST/PUT/PATCH/DELETE
 * handler authenticated by that cookie must reject cross-site requests.
 */
export function requireSameOrigin(request: Request): Response | null {
	if (hasValidSessionMutationOrigin(request)) return null;
	return Response.json({ error: "Invalid origin" }, { status: 403 });
}

export function hasValidSessionMutationOrigin(request: Request): boolean {
	const fetchSite = request.headers.get("Sec-Fetch-Site");
	if (fetchSite === "same-origin") return true;
	if (fetchSite === "cross-site" || fetchSite === "same-site") return false;
	const origin = request.headers.get("Origin");
	return origin !== null && origin === new URL(request.url).origin;
}
