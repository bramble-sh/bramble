import { describe, expect, it, vi } from "vitest";
import type { IceAnswer } from "./ice";
import { iceCredentials } from "./ice-cache";

const MIN = 60_000;
const turn = (n: number): RTCIceServer[] => [
	{ urls: ["turn:turn.example:3478?transport=udp"], username: `u${n}`, credential: "c" },
];

/** A relay that answers each request with fresh servers, on a clock the test moves. */
function relay(ttlSeconds: number | null = 9000, servers: (n: number) => RTCIceServer[] = turn) {
	let t = 0;
	let n = 0;
	const fetch = vi.fn(
		async (_ticket: string | null): Promise<IceAnswer> => ({ servers: servers(++n), ttlSeconds }),
	);
	return {
		fetch,
		ask: iceCredentials(fetch, () => t),
		at(ms: number) {
			t = ms;
		},
	};
}

describe("iceCredentials", () => {
	it("reuses an answer for a fifth of its lifetime", async () => {
		const r = relay(9000);
		const first = await r.ask("t-1", "a");
		r.at(30 * MIN - 1000);
		expect(await r.ask("t-2", "a")).toBe(first);
		expect(r.fetch).toHaveBeenCalledTimes(1);
		expect(r.fetch).toHaveBeenCalledWith("t-1");

		const short = relay(600);
		await short.ask(null, "a");
		short.at(2 * MIN - 1000);
		await short.ask(null, "a");
		expect(short.fetch).toHaveBeenCalledTimes(1);
	});

	it("asks again once that passes", async () => {
		const r = relay(9000);
		const first = await r.ask(null, "a");
		r.at(30 * MIN);
		expect(await r.ask(null, "a")).not.toBe(first);
		expect(r.fetch).toHaveBeenCalledTimes(2);

		const short = relay(600);
		await short.ask(null, "a");
		short.at(2 * MIN);
		await short.ask(null, "a");
		expect(short.fetch).toHaveBeenCalledTimes(2);
	});

	it("never keeps one longer than 30 minutes", async () => {
		const r = relay(86400);
		await r.ask(null, "a");
		r.at(30 * MIN - 1000);
		await r.ask(null, "a");
		expect(r.fetch).toHaveBeenCalledTimes(1);
		r.at(30 * MIN);
		await r.ask(null, "a");
		expect(r.fetch).toHaveBeenCalledTimes(2);
	});

	it("keeps nothing without a ttl", async () => {
		const r = relay(null);
		await r.ask(null, "a");
		await r.ask(null, "a");
		expect(r.fetch).toHaveBeenCalledTimes(2);
	});

	it("keeps nothing STUN-only, empty or failed", async () => {
		const answers: [number | null, () => RTCIceServer[]][] = [
			[9000, () => [{ urls: "stun:stun.example:3478" }]],
			[9000, () => [{ urls: "turn:turn.example:3478" }]],
			[9000, () => []],
			[null, () => []],
		];
		for (const [ttl, servers] of answers) {
			const r = relay(ttl, servers);
			await r.ask(null, "a");
			await r.ask(null, "a");
			expect(r.fetch).toHaveBeenCalledTimes(2);
		}
	});

	it("keeps a separate answer per key", async () => {
		const r = relay();
		const a = await r.ask(null, "a");
		const b = await r.ask(null, "b");
		expect(b).not.toEqual(a);
		expect(r.fetch).toHaveBeenCalledTimes(2);
		r.at(10 * MIN);
		expect(await r.ask(null, "a")).toBe(a);
		expect(await r.ask(null, "b")).toBe(b);
		expect(r.fetch).toHaveBeenCalledTimes(2);
	});

	it("asks again when the clock went backwards", async () => {
		const r = relay();
		r.at(10 * MIN);
		await r.ask(null, "a");
		r.at(5 * MIN);
		await r.ask(null, "a");
		expect(r.fetch).toHaveBeenCalledTimes(2);
	});
});
