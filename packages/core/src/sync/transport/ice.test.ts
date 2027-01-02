import { afterEach, describe, expect, it, vi } from "vitest";
import {
	deriveIceUrl,
	fetchIceServers,
	hasTurn,
	ICE_FETCH_TIMEOUT_MS,
	type IceAnswer,
	iceOrDefault,
	iceUrlForRelay,
	sameHost,
} from "./ice";
import { DEFAULT_RELAY, LEGACY_HOSTED_RELAY } from "./relay-url";

const stubFetch = (body: unknown, ok = true) =>
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => ({ ok, json: async () => body }) as Response),
	);

afterEach(() => vi.unstubAllGlobals());

describe("deriveIceUrl", () => {
	it("maps the relay URL to its /ice-servers endpoint", () => {
		expect(deriveIceUrl("wss://r.example/")).toBe("https://r.example/ice-servers");
		expect(deriveIceUrl("ws://localhost:7400")).toBe("http://localhost:7400/ice-servers");
	});
	it("keeps the query, where a private relay's token rides", () => {
		expect(deriveIceUrl("wss://r.example/?token=abcdefghijklmnop")).toBe(
			"https://r.example/ice-servers?token=abcdefghijklmnop",
		);
	});
	it("returns '' for an unparseable URL", () => {
		expect(deriveIceUrl("not a url")).toBe("");
	});
});

describe("iceUrlForRelay", () => {
	const hosted = "wss://bramble-relay.flythenimbus.workers.dev";
	it("moves an endpoint derived from the old relay to the new one", () => {
		expect(iceUrlForRelay(deriveIceUrl(hosted), hosted, "ws://[200::1]:7400/?token=t")).toBe(
			"http://[200::1]:7400/ice-servers?token=t",
		);
	});
	it("keeps an endpoint set by hand", () => {
		expect(
			iceUrlForRelay("https://ice.other.example/ice-servers", hosted, "ws://[200::1]:7400"),
		).toBe("https://ice.other.example/ice-servers");
	});
	it("keeps following while the relay is typed through addresses that don't parse", () => {
		const typing = ["w", "ws://[", "ws://[200::1]", "ws://[200::1]:7400"];
		let prev = hosted;
		let ice = deriveIceUrl(hosted);
		for (const next of typing) {
			ice = iceUrlForRelay(ice, prev, next);
			prev = next;
		}
		expect(ice).toBe("http://[200::1]:7400/ice-servers");
	});
});

describe("iceOrDefault", () => {
	it("is the relay's own endpoint when none is saved", () => {
		expect(iceOrDefault(undefined, "wss://r.example")).toBe("https://r.example/ice-servers");
		expect(iceOrDefault("", "wss://r.example")).toBe("https://r.example/ice-servers");
	});
	// Pairing saved it; it still works, through a forwarder on Cloudflare the new one skips.
	it("moves the hosted relay's old endpoint, saved by an earlier version, to its new one", () => {
		expect(iceOrDefault(deriveIceUrl(LEGACY_HOSTED_RELAY), DEFAULT_RELAY)).toBe(
			"https://relay.bramble.sh/ice-servers",
		);
	});
	it("keeps an endpoint set by hand", () => {
		expect(iceOrDefault("https://ice.other.example/ice-servers", DEFAULT_RELAY)).toBe(
			"https://ice.other.example/ice-servers",
		);
	});
});

describe("sameHost", () => {
	it("matches an ICE endpoint to the relay that serves it, whatever the scheme", () => {
		expect(sameHost("https://r.example/ice-servers", "wss://r.example/")).toBe(true);
		expect(sameHost("http://localhost:7400/ice-servers", "ws://localhost:7400")).toBe(true);
		expect(sameHost("https://ice.other.example/ice-servers", "wss://r.example/")).toBe(false);
		expect(sameHost("https://r.example:8443/ice-servers", "wss://r.example/")).toBe(false);
		expect(sameHost("", "wss://r.example/")).toBe(false);
	});
});

describe("fetchIceServers with a ticket", () => {
	it("sends it in a plain-text body, which needs no CORS preflight", async () => {
		const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ iceServers: [] }) }));
		vi.stubGlobal("fetch", fetchMock);
		await fetchIceServers("https://x/ice", "t-1");
		expect(fetchMock).toHaveBeenCalledWith("https://x/ice", {
			method: "POST",
			headers: { "Content-Type": "text/plain" },
			body: JSON.stringify({ ticket: "t-1" }),
			signal: expect.any(AbortSignal),
		});
		vi.unstubAllGlobals();
	});
});

describe("fetchIceServers", () => {
	const server = { urls: ["turn:t.example:3478"], username: "u", credential: "c" };

	it("accepts the { iceServers: [...] } wrapper", async () => {
		stubFetch({ iceServers: [server] });
		expect((await fetchIceServers("https://x/ice")).servers).toEqual([server]);
	});
	it("accepts a bare array", async () => {
		stubFetch([server]);
		expect((await fetchIceServers("https://x/ice")).servers).toEqual([server]);
	});
	it("accepts a single { iceServers: {...} } object", async () => {
		stubFetch({ iceServers: server });
		expect((await fetchIceServers("https://x/ice")).servers).toEqual([server]);
	});
	it("drops entries without urls", async () => {
		stubFetch({ iceServers: [server, { username: "no-urls" }] });
		expect((await fetchIceServers("https://x/ice")).servers).toEqual([server]);
	});
	it("reads the lifetime from { iceServers, ttl, reuse: true }", async () => {
		stubFetch({ iceServers: [server], ttl: 9000, reuse: true });
		expect(await fetchIceServers("https://x/ice")).toEqual({ servers: [server], ttlSeconds: 9000 });
	});
	it("has no lifetime without reuse: true, as older relays send a ttl on every answer", async () => {
		for (const reuse of [undefined, false, "true", 1]) {
			stubFetch({ iceServers: [server], ttl: 9000, reuse });
			expect(await fetchIceServers("https://x/ice")).toEqual({
				servers: [server],
				ttlSeconds: null,
			});
		}
	});
	it("has no lifetime for a bare array, or a missing, zero, negative or non-numeric ttl", async () => {
		for (const ttl of [undefined, 0, -5, "9000", null, Number.NaN, Number.POSITIVE_INFINITY]) {
			stubFetch({ iceServers: [server], ttl, reuse: true });
			expect(await fetchIceServers("https://x/ice")).toEqual({
				servers: [server],
				ttlSeconds: null,
			});
		}
		stubFetch([server]);
		expect(await fetchIceServers("https://x/ice")).toEqual({ servers: [server], ttlSeconds: null });
	});
	it("answers no servers and no lifetime on a failure", async () => {
		const none: IceAnswer = { servers: [], ttlSeconds: null };
		stubFetch({ iceServers: [server], ttl: 9000 }, false);
		expect(await fetchIceServers("https://x/ice")).toEqual(none);
		expect(await fetchIceServers("")).toEqual(none);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new TypeError("Failed to fetch");
			}),
		);
		expect(await fetchIceServers("https://x/ice")).toEqual(none);
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					({
						ok: true,
						json: async () => {
							throw new Error("bad json");
						},
					}) as unknown as Response,
			),
		);
		expect(await fetchIceServers("https://x/ice")).toEqual(none);
	});
	it("gives up on a relay that doesn't answer in 10 s", async () => {
		vi.useFakeTimers();
		try {
			const hung = vi.fn((_url: string, _init: RequestInit) => new Promise<Response>(() => {}));
			vi.stubGlobal("fetch", hung);
			let answer: IceAnswer | undefined;
			void fetchIceServers("https://x/ice", "t-1").then((a) => {
				answer = a;
			});
			await vi.advanceTimersByTimeAsync(ICE_FETCH_TIMEOUT_MS - 1);
			expect(answer).toBeUndefined();
			await vi.advanceTimersByTimeAsync(1);
			expect(answer).toEqual({ servers: [], ttlSeconds: null });
			expect(ICE_FETCH_TIMEOUT_MS).toBe(10_000);
			expect(hung.mock.calls[0]?.[1].signal?.aborted).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("hasTurn", () => {
	it("knows TURN by a turn: or turns: URL with a username and a credential", () => {
		const creds = { username: "u", credential: "c" };
		expect(hasTurn([{ urls: "turn:t.example:3478", ...creds }])).toBe(true);
		expect(hasTurn([{ urls: ["stun:s.example:3478", "turns:t.example:5349"], ...creds }])).toBe(
			true,
		);
		expect(
			hasTurn([{ urls: "stun:s.example:3478" }, { urls: "turn:t.example:3478", ...creds }]),
		).toBe(true);
		expect(hasTurn([])).toBe(false);
		expect(hasTurn([{ urls: "stun:s.example:3478", ...creds }])).toBe(false);
		expect(hasTurn([{ urls: "turn:t.example:3478" }])).toBe(false);
		expect(hasTurn([{ urls: "turn:t.example:3478", username: "u" }])).toBe(false);
		expect(hasTurn([{ urls: "turn:t.example:3478", credential: "c" }])).toBe(false);
	});
});
