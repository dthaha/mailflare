/**
 * This build never talks to the Cloudflare API, so the app holds no API token,
 * no global key and no account id. DNS and Email Routing belong to whoever runs
 * nameservers: they are configured by hand in the dashboard, and every domain
 * Mailflare stores is recorded as manually managed.
 *
 * Callers use this to decide whether they may configure a zone for you. It is a
 * function, and a constant, so those branches keep compiling and always take the
 * manual path.
 */
export function hasCloudflareCredentials(_env?: unknown): false {
	return false;
}
