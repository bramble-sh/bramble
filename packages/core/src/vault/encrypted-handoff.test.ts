import { describe, expect, it, vi } from "vitest";
import { drainHandoff, type EncryptedRecord, returnToHandoff } from "./encrypted-handoff";

const rec = (ciphertext: string) => ({ iv: "IV", ciphertext });

describe("drainHandoff", () => {
	it("decrypts each record, and puts back what another vault sealed", async () => {
		const restore = vi.fn(async () => {});
		const out = await drainHandoff(
			{ consume: async () => ({ pending: [rec("mine"), rec("theirs")] }), restore },
			async (_iv, ct) => {
				if (ct === "theirs") throw new Error("aead");
				return JSON.stringify({ id: ct });
			},
			(json) => json as { id: string },
		);
		expect(out).toEqual([{ id: "mine" }]);
		expect(restore).toHaveBeenCalledWith({ keep: [rec("theirs")] });
	});

	it("drops a record that decrypts but no vault could use", async () => {
		const restore = vi.fn(async () => {});
		const out = await drainHandoff(
			{ consume: async () => ({ pending: [rec("junk")] }), restore },
			async () => "not json",
			(json) => json,
		);
		expect(out).toEqual([]);
		expect(restore).not.toHaveBeenCalled();
	});

	it("answers nothing when the native side can't be read", async () => {
		const out = await drainHandoff(
			{ consume: async () => Promise.reject(new Error("gone")), restore: async () => {} },
			async () => "{}",
			(json) => json,
		);
		expect(out).toEqual([]);
	});
});

describe("returnToHandoff", () => {
	it("queues drained items again so the next drain reads them the same", async () => {
		let queued: EncryptedRecord[] = [rec(JSON.stringify({ id: "a" })), rec('{"id":"b"}')];
		const bridge = {
			consume: async () => ({ pending: queued.splice(0) }),
			restore: async ({ keep }: { keep: EncryptedRecord[] }) => {
				queued = [...keep, ...queued];
			},
		};
		const read = (json: unknown) => json;
		const open = async (_iv: string, ct: string) => ct;
		const drained = await drainHandoff(bridge, open, read);
		expect(queued).toEqual([]);
		await returnToHandoff(bridge, async (plaintext) => rec(plaintext), drained.slice(1));
		expect(await drainHandoff(bridge, open, read)).toEqual([{ id: "b" }]);
	});
});
