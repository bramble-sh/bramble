import { afterEach, describe, expect, it, vi } from "vitest";
import { ParseCrashed, parseOffThread } from "./parse-off-thread";
import type { ImportParserContext } from "./types";

// A runtime error the parser itself never meant, thrown on the page when set.
const pageParse = vi.hoisted(() => ({ throws: null as unknown }));
vi.mock("./index", async (original) => {
	const real = await original<typeof import("./index")>();
	return {
		...real,
		parseImport: (...args: Parameters<typeof real.parseImport>) => {
			if (pageParse.throws) throw pageParse.throws;
			return real.parseImport(...args);
		},
	};
});

// The page side of the import worker: one worker per file, ended once it answers; the worker's
// one crypto call answered here; leaving ends it; and only a worker that never started falls
// back to parsing on the page.

type Step = { data: unknown } | "crash";

function fakeWorker(steps: Step[]) {
	const w = {
		terminated: false,
		posted: [] as unknown[],
		onmessage: null as ((e: { data: unknown }) => void) | null,
		onerror: null as ((e: { preventDefault(): void }) => void) | null,
		onmessageerror: null as ((e: unknown) => void) | null,
		postMessage(msg: unknown) {
			w.posted.push(msg);
			if (w.posted.length > 1) return;
			queueMicrotask(() => {
				for (const step of steps) {
					if (w.terminated) return;
					if (step === "crash") w.onerror?.({ preventDefault() {} });
					else w.onmessage?.({ data: step.data });
				}
			});
		},
		terminate() {
			w.terminated = true;
		},
	};
	return w;
}

const ready = { data: { ready: true } };
const context: ImportParserContext = {
	passkeyImportPkcs8: async () => {
		throw new Error("not called");
	},
};
const CSV = "name,url,username,password,note\nExample,https://example.com,octocat,hunter2,\n";
const spawning = (w: ReturnType<typeof fakeWorker>) => () => w as unknown as Worker;

afterEach(() => {
	vi.unstubAllGlobals();
	pageParse.throws = null;
});

describe("parseOffThread", () => {
	// happy-dom has no Worker; the page's own parse is what runs here unless one is stubbed in.
	const withWorker = () => vi.stubGlobal("Worker", class {});

	it("parses on the page where there is no Worker at all", async () => {
		const res = await parseOffThread("google", CSV, context);
		expect(res.imported.map((e) => e.name)).toEqual(["Example"]);
	});

	it("hands the file to the worker and returns its answer", async () => {
		withWorker();
		const result = { imported: [], byType: {}, skipped: 0, warnings: ["from the worker"] };
		const w = fakeWorker([ready, { data: { result } }]);
		const res = await parseOffThread(
			"google",
			CSV,
			{ ...context, identities: true },
			undefined,
			spawning(w),
		);
		expect(res).toEqual(result);
		expect(w.posted).toEqual([{ provider: "google", raw: CSV, identities: true }]);
		expect(w.terminated).toBe(true);
	});

	it("passes a parser's error on as it is", async () => {
		withWorker();
		const w = fakeWorker([ready, { data: { error: "That isn't a Google Password Manager CSV." } }]);
		await expect(parseOffThread("google", CSV, context, undefined, spawning(w))).rejects.toThrow(
			"That isn't a Google Password Manager CSV.",
		);
		expect(w.terminated).toBe(true);
	});

	it("says a file the worker failed on without a parser's word is unreadable", async () => {
		withWorker();
		const w = fakeWorker([ready, { data: { crashed: true } }]);
		await expect(
			parseOffThread("google", CSV, context, undefined, spawning(w)),
		).rejects.toBeInstanceOf(ParseCrashed);
		expect(w.terminated).toBe(true);
	});

	it("keeps a runtime's own error from the user on the page too, and a parser's", async () => {
		pageParse.throws = new RangeError("Map maximum size exceeded");
		await expect(parseOffThread("google", CSV, context)).rejects.toBeInstanceOf(ParseCrashed);
		pageParse.throws = new Error("That isn't a Google Password Manager CSV.");
		await expect(parseOffThread("google", CSV, context)).rejects.not.toBeInstanceOf(ParseCrashed);
		await expect(parseOffThread("google", CSV, context)).rejects.toThrow(
			"That isn't a Google Password Manager CSV.",
		);
	});

	it("answers the worker's passkey call from the page", async () => {
		withWorker();
		const imported = { alg: -7, privateKey: "k", publicKeyCose: "p" };
		const ctx = { ...context, passkeyImportPkcs8: vi.fn(async () => imported) };
		const w = fakeWorker([ready, { data: { call: 4, pkcs8: "MIGH" } }]);
		const pending = parseOffThread("google", CSV, ctx, undefined, spawning(w));
		await vi.waitFor(() => expect(w.posted).toHaveLength(2));
		expect(ctx.passkeyImportPkcs8).toHaveBeenCalledWith("MIGH");
		expect(w.posted[1]).toEqual({ call: 4, result: imported });
		w.onmessage?.({ data: { result: { imported: [], byType: {}, skipped: 0, warnings: [] } } });
		await expect(pending).resolves.toMatchObject({ skipped: 0 });
	});

	it("says a worker that stopped after starting crashed, and doesn't parse on the page", async () => {
		withWorker();
		const w = fakeWorker([ready, "crash"]);
		await expect(
			parseOffThread("google", CSV, context, undefined, spawning(w)),
		).rejects.toBeInstanceOf(ParseCrashed);
		expect(w.terminated).toBe(true);
	});

	it("parses on the page when the worker never started", async () => {
		withWorker();
		const w = fakeWorker(["crash"]);
		const res = await parseOffThread("google", CSV, context, undefined, spawning(w));
		expect(res.imported.map((e) => e.name)).toEqual(["Example"]);
	});

	it("ends the worker when the import is left", async () => {
		withWorker();
		const w = fakeWorker([ready]);
		const leave = new AbortController();
		const pending = parseOffThread("google", CSV, context, leave.signal, spawning(w));
		leave.abort();
		await expect(pending).rejects.toMatchObject({ name: "AbortError" });
		expect(w.terminated).toBe(true);
	});
});
