import { describe, expect, it } from "vitest";
import { accountKey } from "../hosted/accounts.ts";
import { accountsService } from "../hosted/service.ts";
import { activate, createMailbox, inbox, postMessage } from "../test/device.ts";
import { memoryBodies, setup } from "../test/harness.ts";
import { messages } from "./schema.ts";
import { sweep } from "./sweep.ts";
import { DAY_MS, dayOf } from "./time.ts";

// While the data moves to another server (FROZEN), the mailbox answers reads and refuses anything
// that would write, so nothing lands in a copy that is about to be left behind.

async function frozen() {
	const { server, devices } = await setup(2);
	const [a, b] = [devices[0]!, devices[1]!];
	const id = await createMailbox(a, [b]);
	await activate(id, b);
	const { msgId } = await postMessage(a, id, { to: [b] });
	await inbox(b, id);
	const checked = dayOf(server.clock.now);
	server.deps.config.frozen = true;
	return { server, a, b, id, msgId, checked };
}

describe("frozen", () => {
	it("refuses a write with 503 try_again and when to come back, and keeps nothing of it", async () => {
		const { a, b, id, msgId } = await frozen();
		const { res } = await postMessage(a, id, { to: [b] });
		expect(res.status).toBe(503);
		expect(res.headers.get("retry-after")).toBe("300");
		expect(await res.json()).toEqual({ error: "try_again" });
		expect((await inbox(b, id)).messages.map((m) => m.id)).toEqual([msgId]);
	});

	it("still answers reads, without recording the day a device checked in", async () => {
		const { server, a, b, id, msgId, checked } = await frozen();
		server.clock.now += 3 * DAY_MS;
		expect((await inbox(b, id)).messages.map((m) => m.id)).toEqual([msgId]);
		const res = await a.request("GET", `/v1/mailboxes/${id}/members`);
		const { members } = (await res.json()) as {
			members: { sigKey: string; lastCheckedDay: number | null }[];
		};
		expect(members.find((m) => m.sigKey === b.sigKey)?.lastCheckedDay).toBe(checked);
	});

	it("skips the retention sweep", async () => {
		const { server } = await frozen();
		server.clock.now += 400 * DAY_MS;
		const report = await sweep(server.deps);
		expect(report).toEqual({
			messages: 0,
			blobs: 0,
			markers: 0,
			mailboxes: 0,
			orphans: 0,
			more: false,
		});
		expect(await server.deps.db.select().from(messages)).toHaveLength(1);
	});

	it("refuses billing's account changes, and still answers its reads", async () => {
		const { server } = await frozen();
		const key = await accountKey(Buffer.from(new Uint8Array(32).fill(7)).toString("base64"));
		const open = accountsService(server.deps.db, async () => key, memoryBodies());
		const { accountId } = await open.open();
		const service = accountsService(
			server.deps.db,
			async () => key,
			memoryBodies(),
			() => server.clock.now,
			() => true,
		);
		await expect(service.open()).rejects.toThrow(/frozen/);
		await expect(service.credit(accountId, 30, "op-1")).rejects.toThrow(/frozen/);
		await expect(service.freeze(accountId, true)).rejects.toThrow(/frozen/);
		await expect(service.remove(accountId)).rejects.toThrow(/frozen/);
		await expect(service.setRenewal(accountId, null)).rejects.toThrow(/frozen/);
		expect(await service.status(accountId)).toMatchObject({ frozen: false });
	});
});
