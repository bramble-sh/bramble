import { describe, expect, it } from "vitest";
import { openKdbxInWorker } from "./kdbx-open";

// The page side of the KeePass worker: one worker per open, ended once it answers, its KDBX_*
// error passed on as the message, and a newer open ending one still running.

type Reply = { data: unknown } | { error: true } | null;

function fakeWorker(reply: Reply) {
	const w = {
		terminated: false,
		posted: [] as unknown[],
		onmessage: null as ((e: { data: unknown }) => void) | null,
		onerror: null as ((e: { preventDefault(): void }) => void) | null,
		onmessageerror: null as ((e: unknown) => void) | null,
		postMessage(msg: unknown) {
			w.posted.push(msg);
			queueMicrotask(() => {
				if (reply === null) return;
				if ("error" in reply) w.onerror?.({ preventDefault() {} });
				else w.onmessage?.({ data: reply.data });
			});
		},
		terminate() {
			w.terminated = true;
		},
	};
	return w;
}

const input = { file: new Uint8Array([1, 2, 3]), password: "pw" };
const spawning = (w: ReturnType<typeof fakeWorker>) => () => w as unknown as Worker;

describe("openKdbxInWorker", () => {
	it("hands the database to the worker and returns what it opened", async () => {
		const entries = [{ strings: [{ key: "Title", value: "A", protected: false }] }];
		const attachments = [new Uint8Array([7])];
		const w = fakeWorker({ data: { entries, attachments } });
		const out = await openKdbxInWorker(input, spawning(w));
		expect(w.posted).toEqual([input]);
		expect(out).toEqual({ entries, attachments });
		expect(w.terminated).toBe(true);
	});

	it("passes the worker's KDBX code on as the error", async () => {
		const w = fakeWorker({ data: { error: "KDBX_WRONG_CREDENTIAL" } });
		await expect(openKdbxInWorker(input, spawning(w))).rejects.toThrow("KDBX_WRONG_CREDENTIAL");
		expect(w.terminated).toBe(true);
	});

	it("refuses an answer that isn't entries and attachment bytes", async () => {
		for (const data of [null, { entries: [] }, { entries: [], attachments: ["not bytes"] }]) {
			const w = fakeWorker({ data });
			await expect(openKdbxInWorker(input, spawning(w))).rejects.toThrow("unreadable");
		}
	});

	it("fails, and ends the worker, when it crashes", async () => {
		const w = fakeWorker({ error: true });
		await expect(openKdbxInWorker(input, spawning(w))).rejects.toThrow("failed");
		expect(w.terminated).toBe(true);
	});

	it("ends an open still running when a newer one starts", async () => {
		const stuck = fakeWorker(null);
		const first = openKdbxInWorker(input, spawning(stuck));
		const next = fakeWorker({ data: { entries: [], attachments: [] } });
		await expect(openKdbxInWorker(input, spawning(next))).resolves.toEqual({
			entries: [],
			attachments: [],
		});
		await expect(first).rejects.toThrow("newer");
		expect(stuck.terminated).toBe(true);
	});
});
