import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ImportParserContext } from "./types";

// The worker side of an import: it says it's ready, answers once per file, asks the page for its
// one crypto call, and tells a parser's refusal apart from a runtime's failure.

const parse = vi.hoisted(() => ({
	run: null as ((context: ImportParserContext) => unknown) | null,
}));
vi.mock("./index", async (original) => {
	const real = await original<typeof import("./index")>();
	return {
		...real,
		parseImport: (...args: Parameters<typeof real.parseImport>) =>
			parse.run ? parse.run(args[2]) : real.parseImport(...args),
	};
});

const worker = {
	posted: [] as unknown[],
	onmessage: null as ((e: { data: unknown }) => Promise<void>) | null,
	postMessage(m: unknown) {
		worker.posted.push(m);
	},
};
const send = (data: unknown) => worker.onmessage?.({ data });
const CSV = "name,url,username,password,note\nExample,https://example.com,octocat,hunter2,\n";

beforeAll(async () => {
	vi.stubGlobal("self", worker);
	await import("./parse-worker");
});
beforeEach(() => {
	parse.run = null;
	worker.posted.length = 0;
});

describe("parse-worker", () => {
	it("says it's ready once loaded", async () => {
		vi.resetModules();
		await import("./parse-worker");
		expect(worker.posted).toEqual([{ ready: true }]);
	});

	it("answers with the parse", async () => {
		await send({ provider: "google", raw: CSV });
		expect(worker.posted).toHaveLength(1);
		const [{ result }] = worker.posted as [{ result: { imported: { name: string }[] } }];
		expect(result.imported.map((e) => e.name)).toEqual(["Example"]);
	});

	it("passes a parser's refusal on", async () => {
		parse.run = () => {
			throw new Error("That isn't a Google Password Manager CSV.");
		};
		await send({ provider: "google", raw: CSV });
		expect(worker.posted).toEqual([{ error: "That isn't a Google Password Manager CSV." }]);
	});

	it("says it crashed when the runtime failed, not the parser", async () => {
		parse.run = () => {
			throw new RangeError("Map maximum size exceeded");
		};
		await send({ provider: "google", raw: CSV });
		expect(worker.posted).toEqual([{ crashed: true }]);
	});

	it("doesn't take an inherited object name for a provider", async () => {
		await send({ provider: "constructor", raw: CSV });
		expect(worker.posted).toEqual([{ crashed: true }]);
	});

	it("asks the page for the passkey key and waits for its answer", async () => {
		const key = { alg: -7, privateKey: "k", publicKeyCose: "p" };
		parse.run = async (context) => ({
			imported: [],
			byType: {},
			skipped: 0,
			warnings: [JSON.stringify(await context.passkeyImportPkcs8("MIGH"))],
		});
		const done = send({ provider: "proton", raw: "{}", identities: true });
		await vi.waitFor(() => expect(worker.posted).toHaveLength(1));
		const [{ call, pkcs8 }] = worker.posted as [{ call: number; pkcs8: string }];
		expect(pkcs8).toBe("MIGH");
		await send({ call, result: key });
		await done;
		expect(worker.posted[1]).toEqual({
			result: { imported: [], byType: {}, skipped: 0, warnings: [JSON.stringify(key)] },
		});
	});

	it("passes the page's crypto failure to the parser", async () => {
		parse.run = async (context) => context.passkeyImportPkcs8("MIGH");
		const done = send({ provider: "proton", raw: "{}" });
		await vi.waitFor(() => expect(worker.posted).toHaveLength(1));
		const [{ call }] = worker.posted as [{ call: number }];
		await send({ call, error: "That key couldn't be imported." });
		await done;
		expect(worker.posted[1]).toEqual({ error: "That key couldn't be imported." });
	});
});
