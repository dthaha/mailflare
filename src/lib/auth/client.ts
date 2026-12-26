"use client";

import type { AuthFetchOptions } from "./client-types";

/** Cloudflare Access clears its session cookie here; the next visit re-authenticates. */
const ACCESS_LOGOUT_URL = "/cdn-cgi/access/logout";

export async function authFetch(input: RequestInfo | URL, init: AuthFetchOptions = {}): Promise<Response> {
	const { redirectOnUnauthorized = true, ...requestInit } = init;
	const response = await fetch(input, requestInit);

	if (response.status === 401 && redirectOnUnauthorized && typeof window !== "undefined") {
		// Access handles the sign-in redirect for this edge path, not a Next.js route.
		// eslint-disable-next-line @next/next/no-location-assign-relative-destination
		window.location.assign(ACCESS_LOGOUT_URL);
	}

	return response;
}
