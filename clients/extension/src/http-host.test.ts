import "fake-indexeddb/auto";
import { MAX_BLOB_BYTES } from "@core/sync/mailbox/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { putHandoff } from "./files/idb";
import { pollHttpJob, startHttpJob } from "./http-host";

// A backup run waits on its requests, and the next run on the backup, so a request has to end even
// when the server never does.

const MINUTE = 60_000;
const URL_ = "https://dav.example/backup";

/** A server that takes the request and says nothing, until the request is given up. */
const silent = (_url: string, init: RequestInit) =>
	new Promise<Response>((_, reject) => {
		init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
	});

/** One that answers, sends a first byte, and stops there. */
const stopsHalfway = async (_url: string, init: RequestInit) =>
	new Response(
		new ReadableStream({
			start(controller) {
				controller.enqueue(new Uint8Array([1]));
				init.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
			},
		}),
	);

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("a request the server doesn't finish", () => {
	it("ends when no answer comes", async () => {
		vi.stubGlobal("fetch", vi.fn(silent));
		const id = await startHttpJob({ method: "GET", url: URL_ });
		await vi.advanceTimersByTimeAsync(MINUTE - 1);
		expect(pollHttpJob(id)).toEqual({ done: false });
		await vi.advanceTimersByTimeAsync(1);
		expect(pollHttpJob(id)).toEqual({ done: true, error: "the server took too long to answer" });
	});

	it("ends when the answer stops partway", async () => {
		vi.stubGlobal("fetch", vi.fn(stopsHalfway));
		const id = await startHttpJob({ method: "GET", url: URL_ });
		await vi.advanceTimersByTimeAsync(9 * MINUTE);
		expect(pollHttpJob(id)).toEqual({ done: false });
		await vi.advanceTimersByTimeAsync(MINUTE);
		expect(pollHttpJob(id)).toEqual({ done: true, error: "the server took too long to answer" });
	});

	it("gives an attachment the time the largest one needs on a slow line", async () => {
		vi.stubGlobal("fetch", vi.fn(stopsHalfway));
		const sink = { vaultId: "v", hash: "0".repeat(64) };
		const id = await startHttpJob({ method: "GET", url: URL_, sink });
		await vi.advanceTimersByTimeAsync(10 * MINUTE + (MAX_BLOB_BYTES / (64 * 1024)) * 1000 - 1000);
		expect(pollHttpJob(id)).toEqual({ done: false });
		await vi.advanceTimersByTimeAsync(1000);
		expect(pollHttpJob(id)).toMatchObject({ done: true, error: expect.any(String) });
	});

	it("gives an upload ten minutes, and a second more for every 64 KiB", async () => {
		vi.stubGlobal("fetch", vi.fn(silent));
		const handoff = await putHandoff(new Blob([new Uint8Array(64 * 1024 * 60)]));
		const id = await startHttpJob({ method: "PUT", url: URL_, body: { handoff } });
		await vi.advanceTimersByTimeAsync(11 * MINUTE - 1);
		expect(pollHttpJob(id)).toEqual({ done: false });
		await vi.advanceTimersByTimeAsync(1);
		expect(pollHttpJob(id)).toMatchObject({ done: true, error: expect.any(String) });
	});
});
