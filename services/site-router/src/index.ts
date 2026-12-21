// bramble.sh is two sites behind one address: the app side (help, account, legal pages and
// everything the apps call) built from this repository, and the marketing pages built from a
// private one. This Worker sends each request to one of them and passes the answer back unchanged.
// docs/website-split.md has the why and the cutover.

/**
 * Paths the app side answers. A page name matches itself, its `.html` file and anything under it;
 * an entry ending in `/` matches what's under it. Everything else goes to the marketing pages.
 */
export const APP_PATHS = [
	"/docs",
	"/account",
	"/privacy",
	"/support",
	"/transparency",
	"/audit",
	"/code-signing",
	"/diagnose-linux.sh",
	"/install-cli.sh",
	"/desktop/",
	"/ios/",
	"/android/",
	"/whats-new/",
	"/api/",
	"/latest/",
	"/.well-known/",
	// The app side's built files (astro.config.mjs, build.assets); the marketing pages keep /_astro/.
	"/_app/",
];

export type Env = { APP_ORIGIN: string; MARKETING_ORIGIN: string };
type Fetch = (request: Request) => Promise<Response>;

export function isAppPath(pathname: string): boolean {
	return APP_PATHS.some((p) =>
		p.endsWith("/")
			? pathname.startsWith(p)
			: pathname === p || pathname.startsWith(`${p}/`) || pathname.startsWith(`${p}.`),
	);
}

async function forward(
	request: Request,
	origin: string,
	visitor: URL,
	env: Env,
	get: Fetch,
): Promise<Response> {
	const target = new URL(visitor.pathname + visitor.search, origin);
	const upstream = await get(new Request(target, requestInit(request)));
	const headers = new Headers(upstream.headers);
	// Each pages.dev address asks not to be indexed; bramble.sh must not pass that on.
	headers.delete("X-Robots-Tag");
	const location = headers.get("Location");
	if (location) headers.set("Location", toVisitor(location, visitor, env));
	return new Response(upstream.body, {
		status: upstream.status,
		statusText: upstream.statusText,
		headers,
	});
}

/** The visitor's request as is, minus its Host, and with redirects handed back to the visitor. */
function requestInit(request: Request): RequestInit & { duplex?: "half" } {
	const headers = new Headers(request.headers);
	headers.delete("Host");
	const init: RequestInit & { duplex?: "half" } = {
		method: request.method,
		headers,
		redirect: "manual",
	};
	if (request.method !== "GET" && request.method !== "HEAD") {
		init.body = request.body;
		init.duplex = "half";
	}
	return init;
}

/** A redirect to either pages.dev address points back at the address the visitor used. */
export function toVisitor(location: string, visitor: URL, env: Env): string {
	let url: URL;
	try {
		url = new URL(location, visitor);
	} catch {
		return location;
	}
	const backends = [new URL(env.APP_ORIGIN).host, new URL(env.MARKETING_ORIGIN).host];
	if (!backends.includes(url.host)) return location;
	url.protocol = visitor.protocol;
	url.host = visitor.host;
	return url.toString();
}

export async function route(request: Request, env: Env, get: Fetch = fetch): Promise<Response> {
	const visitor = new URL(request.url);
	if (!isAppPath(visitor.pathname)) {
		return forward(request, env.MARKETING_ORIGIN, visitor, env, get);
	}
	const answer = await forward(request, env.APP_ORIGIN, visitor, env, get);
	// Unknown pages show the home page, as they did before the split (Pages, with no 404.html, answers
	// any unknown path with it). Only reads: a form post that 404s stays a 404.
	if (answer.status === 404 && (request.method === "GET" || request.method === "HEAD")) {
		await answer.body?.cancel();
		return forward(request, env.MARKETING_ORIGIN, visitor, env, get);
	}
	return answer;
}

export default {
	fetch: (request: Request, env: Env) => route(request, env),
};
