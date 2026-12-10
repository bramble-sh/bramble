// The built app's Content-Security-Policy. 'wasm-unsafe-eval' is for a browser running the build,
// whose crypto is WASM; a device's is native. Capacitor's bridge script is outside it: iOS and
// current Android WebViews add it as a user script, and older Android WebViews write it into the
// page before this tag. ws: and http: are for a relay a person runs without TLS (Settings > Sync >
// Advanced takes one) and its ICE servers; with any https: host allowed, connect-src limits nothing
// an injected script could use, and script-src is what stops one. e2e/sync/mobile-csp.spec.ts drives
// a build under it.

export const CSP = [
	"default-src 'self'",
	"script-src 'self' 'wasm-unsafe-eval'",
	"style-src 'self' 'unsafe-inline'",
	"img-src 'self' data:",
	"connect-src 'self' https: wss: http: ws:",
	"object-src 'none'",
	"base-uri 'none'",
	"frame-src 'none'",
	"form-action 'none'",
].join("; ");

/** The policy as the head's first tag, on builds only: the dev server's React refresh preamble is
 * an inline script. */
export function cspPlugin() {
	return {
		name: "bramble-csp",
		apply: "build",
		transformIndexHtml: () => [
			{
				tag: "meta",
				attrs: { "http-equiv": "Content-Security-Policy", content: CSP },
				injectTo: "head-prepend",
			},
		],
	};
}
