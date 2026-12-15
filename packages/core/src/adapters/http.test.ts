import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchTransport, ReplyTooLargeError } from "./http";

/** A reply that arrives in `chunks`, counting how many were read. */
function reply(chunks: number[], headers: Record<string, string> = {}) {
	let read = 0;
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			const size = chunks[read++];
			if (size === undefined) controller.close();
			else controller.enqueue(new Uint8Array(size));
		},
	});
	return { response: new Response(body, { headers }), read: () => read };
}

afterEach(() => vi.unstubAllGlobals());

describe("fetchTransport", () => {
	it("reads a reply within maxBytes whole", async () => {
		const r = reply([300, 200]);
		vi.stubGlobal("fetch", async () => r.response);
		const res = await fetchTransport.send({
			method: "GET",
			url: "https://a.example/",
			maxBytes: 500,
		});
		expect(res.body.length).toBe(500);
	});

	it("stops reading as soon as a reply passes maxBytes", async () => {
		const r = reply([300, 300, 300, 300]);
		vi.stubGlobal("fetch", async () => r.response);
		await expect(
			fetchTransport.send({ method: "GET", url: "https://a.example/", maxBytes: 500 }),
		).rejects.toBeInstanceOf(ReplyTooLargeError);
		expect(r.read()).toBeLessThanOrEqual(3);
	});

	it("refuses a reply whose declared length is too long before reading it", async () => {
		const r = reply([10], { "content-length": "9999" });
		vi.stubGlobal("fetch", async () => r.response);
		await expect(
			fetchTransport.send({ method: "GET", url: "https://a.example/", maxBytes: 500 }),
		).rejects.toBeInstanceOf(ReplyTooLargeError);
	});

	it("sends no cookies, follows no redirect, and gives up after timeoutMs", async () => {
		const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response("ok"));
		vi.stubGlobal("fetch", fetch);
		await fetchTransport.send({ method: "GET", url: "https://a.example/", timeoutMs: 8000 });
		const init = fetch.mock.calls[0]?.[1];
		expect(init).toMatchObject({ credentials: "omit", redirect: "manual" });
		expect(init?.signal).toBeInstanceOf(AbortSignal);
	});
});
