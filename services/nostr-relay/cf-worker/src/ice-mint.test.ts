import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mintTurn } from "./ice-mint.ts";

const minted = { iceServers: [{ urls: ["turn:t.example"], username: "u", credential: "c" }] };
const mint = (get: typeof fetch, timeoutMs?: number) =>
	mintTurn("id", "token", 9000, get, timeoutMs);

describe("mintTurn", () => {
	it("returns Cloudflare's answer to one request for this lifetime", async () => {
		const asked: { url: string; init?: RequestInit }[] = [];
		const answer = await mint((async (url: string, init?: RequestInit) => {
			asked.push({ url, init });
			return Response.json(minted);
		}) as typeof fetch);
		assert.deepEqual(answer, { minted });
		assert.equal(asked.length, 1);
		assert.equal(
			asked[0]?.url,
			"https://rtc.live.cloudflare.com/v1/turn/keys/id/credentials/generate-ice-servers",
		);
		assert.equal(asked[0]?.init?.body, JSON.stringify({ ttl: 9000 }));
		assert.equal(new Headers(asked[0]?.init?.headers).get("authorization"), "Bearer token");
	});

	it("says why there is no answer, and never throws", async () => {
		const failed = (get: () => Promise<Response>) => mint(get as unknown as typeof fetch);
		assert.deepEqual(await failed(async () => new Response("no", { status: 503 })), {
			error: "turn 503",
		});
		assert.deepEqual(await failed(async () => new Response("<html>")), {
			error: "turn unreachable",
		});
		assert.deepEqual(
			await failed(async () => {
				throw new TypeError("network down");
			}),
			{ error: "turn unreachable" },
		);
	});

	it("gives up on a mint that hangs, before or after its headers", async () => {
		const untilAborted = (signal?: AbortSignal | null) =>
			new Promise<never>((_, reject) => {
				signal?.addEventListener("abort", () => reject(signal.reason));
			});
		const noHeaders = ((_: string, init?: RequestInit) =>
			untilAborted(init?.signal)) as typeof fetch;
		const noBody = (async (_: string, init?: RequestInit) => ({
			ok: true,
			json: () => untilAborted(init?.signal),
		})) as unknown as typeof fetch;
		assert.deepEqual(await mint(noHeaders, 20), { error: "turn unreachable" });
		assert.deepEqual(await mint(noBody, 20), { error: "turn unreachable" });
	});
});
