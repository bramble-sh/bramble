// bramble-relay on workers.dev once the relay runs on app1 (docs/hosted-service-transparency.md):
// released apps connect here, and each request, WebSocket included, goes on unchanged to the
// relay's own address. The relay counts TURN allowances per requester, so who asked goes along in
// a header that app1 believes only with this Worker's key. Nothing is read, kept or logged here.

export interface ForwarderEnv {
	/** The relay's own address, https://relay.bramble.sh. */
	UPSTREAM: string;
	/** Shared with app1's Caddy: the requester header counts only with it. */
	FORWARDER_KEY: string;
}

export const CLIENT_HEADER = "x-bramble-client";
export const KEY_HEADER = "x-bramble-forwarder";

/** The request as it goes to the relay: same method, path, query, headers and body. */
export function forwarded(request: Request, env: ForwarderEnv): Request {
	const url = new URL(request.url);
	const headers = new Headers(request.headers);
	// Whatever a requester put in these is theirs to make up: replaced, never passed on.
	headers.set(CLIENT_HEADER, request.headers.get("cf-connecting-ip") ?? "");
	headers.set(KEY_HEADER, env.FORWARDER_KEY);
	// `duplex` for a streamed body: required by Node's fetch (the tests), ignored by Workers.
	const init: RequestInit & { duplex?: "half" } = {
		method: request.method,
		headers,
		body: request.body,
		redirect: "manual",
		...(request.body ? { duplex: "half" } : {}),
	};
	return new Request(new URL(url.pathname + url.search, env.UPSTREAM), init);
}
