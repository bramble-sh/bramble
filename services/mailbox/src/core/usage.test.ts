import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDb } from "../node/db.ts";
import {
	ack,
	activate,
	createMailbox,
	gatedBodies,
	inbox,
	postMessage,
	replaceMessages,
	setup,
	type TestServer,
	uploadBlob,
} from "../test/harness.ts";
import { DELIVERY_BYTES, heldBytes, ROW_BYTES } from "./quota.ts";
import { mailboxes } from "./schema.ts";
import { sweep } from "./sweep.ts";
import { DAY_MS } from "./time.ts";

// What reading an inbox costs, and the total each mailbox keeps of what it holds: both stay the
// same size of work however much is waiting, since one process answers every mailbox.

const clientOf = (server: TestServer) =>
	(server.deps.db as unknown as { $client: InstanceType<typeof Database> }).$client;

async function group(n: number, opts: Parameters<typeof setup>[1] = {}) {
	const { server, devices } = await setup(n, opts);
	const [owner, ...others] = devices;
	const id = await createMailbox(owner!, others);
	await activate(id, ...others);
	return { server, devices, id };
}

const held = (server: TestServer, id: string) => heldBytes(server.deps.db, eq(mailboxes.id, id));

/** The total recounted from the rows, as the kept one must always equal. */
function recount(server: TestServer, id: string): number {
	const one = (sql: string) => (clientOf(server).prepare(sql).get(id) as { n: number }).n;
	return (
		one(
			`select coalesce(sum(size), 0) + count(*) * ${ROW_BYTES} n from messages where mailbox_id = ?`,
		) +
		one(
			`select coalesce(sum(size), 0) + count(*) * ${ROW_BYTES} n from blobs where mailbox_id = ?`,
		) +
		one(`select count(*) * ${ROW_BYTES} n from blob_wants where mailbox_id = ?`) +
		one(`select count(*) * ${DELIVERY_BYTES} n from deliveries where mailbox_id = ?`) +
		one(`select count(*) * ${DELIVERY_BYTES} n from blob_deliveries where mailbox_id = ?`)
	);
}

const newHash = () => randomBytes(32).toString("hex");

describe("reading an inbox", () => {
	it("walks an index in order for every list, and never sorts or scans what is waiting", async () => {
		const { server, devices, id } = await group(3);
		const [a, b, c] = devices as [(typeof devices)[0], (typeof devices)[0], (typeof devices)[0]];
		await postMessage(a, id);
		await uploadBlob(a, id, randomBytes(8), { to: [b] });
		await c.request("PUT", `/v1/mailboxes/${id}/wants`, { hashes: [newHash()] });
		const client = clientOf(server);
		const prepare = vi.spyOn(client, "prepare");
		const box = await inbox(b, id);
		const asked = prepare.mock.calls.map(([sql]) => sql).filter((sql) => /^select/i.test(sql));
		prepare.mockRestore();
		expect([box.messages.length, box.blobs.length, box.wanted.length]).toEqual([1, 1, 1]);
		const costly = asked.flatMap((sql) => {
			const plan = client
				.prepare(`explain query plan ${sql}`)
				.all(...Array.from(sql.matchAll(/\?/g), () => "x")) as { detail: string }[];
			return plan
				.filter(({ detail }) => /^SCAN|TEMP B-TREE/.test(detail))
				.map(({ detail }) => `${detail}: ${sql}`);
		});
		expect(asked.length).toBeGreaterThan(5);
		expect(costly).toEqual([]);
	});

	it("lists messages and blobs oldest first", async () => {
		const { server, devices, id } = await group(2);
		const [a, b] = devices as [(typeof devices)[0], (typeof devices)[0]];
		const posted: string[] = [];
		const uploaded: string[] = [];
		for (let i = 0; i < 6; i++) {
			posted.push((await postMessage(a, id)).msgId);
			uploaded.push((await uploadBlob(a, id, randomBytes(8), { to: [b] })).hash);
			server.clock.now += 1000;
		}
		const box = await inbox(b, id);
		expect(box.messages.map((m) => m.id)).toEqual(posted);
		expect(box.blobs.map((m) => m.hash)).toEqual(uploaded);
	});

	it("a message posted again keeps its place for a member it newly reaches", async () => {
		const { server, devices, id } = await group(3);
		const [a, b, c] = devices as [(typeof devices)[0], (typeof devices)[0], (typeof devices)[0]];
		const bytes = randomBytes(8);
		const first = await postMessage(a, id, { bytes, to: [b] });
		server.clock.now += 1000;
		const second = await postMessage(a, id);
		server.clock.now += 1000;
		await postMessage(a, id, { bytes, msgId: first.msgId, to: [c] });
		expect((await inbox(c, id)).messages.map((m) => m.id)).toEqual([first.msgId, second.msgId]);
	});

	it("records no want for a blob already waiting for its wanter", async () => {
		const { server, devices, id } = await group(2);
		const [a, b] = devices as [(typeof devices)[0], (typeof devices)[0]];
		const { hash } = await uploadBlob(a, id, randomBytes(8), { to: [b] });
		const other = newHash();
		const res = await b.request("PUT", `/v1/mailboxes/${id}/wants`, { hashes: [hash, other] });
		expect(res.status).toBe(204);
		expect(clientOf(server).prepare("select hash from blob_wants").all()).toEqual([
			{ hash: other },
		]);
	});
});

describe("what a mailbox holds", () => {
	it("stays right through every way rows come and go", async () => {
		const { server, devices, id } = await group(5);
		const [a, b, c, d, e] = devices as Array<(typeof devices)[0]> as [
			(typeof devices)[0],
			(typeof devices)[0],
			(typeof devices)[0],
			(typeof devices)[0],
			(typeof devices)[0],
		];
		const check = async (step: string) => {
			expect({ step, held: await held(server, id) }).toEqual({
				step,
				held: recount(server, id),
			});
		};
		const one = await postMessage(a, id, { bytes: randomBytes(100) });
		const two = await postMessage(a, id, { bytes: randomBytes(50), to: [b] });
		const three = await postMessage(b, id, { bytes: randomBytes(70) });
		expect(await held(server, id)).toBe(220 + 3 * ROW_BYTES + 9 * DELIVERY_BYTES);
		await check("posts");
		const { hash } = await uploadBlob(a, id, randomBytes(30), { to: [b, c] });
		await a.request("POST", `/v1/mailboxes/${id}/blobs/${hash}/deliveries`, { to: [d.sigKey] });
		await check("a blob, then delivered on");
		await c.request("PUT", `/v1/mailboxes/${id}/wants`, { hashes: [newHash(), newHash()] });
		await c.request("PUT", `/v1/mailboxes/${id}/wants`, { hashes: [newHash()] });
		await check("wants, replaced");
		await ack(b, id, { messages: [one.msgId, two.msgId], blobs: [hash] });
		await check("acks");
		const snapshot = await postMessage(a, id, { bytes: randomBytes(10) });
		await replaceMessages(a, id, snapshot.msgId, [one.msgId]);
		await check("compaction");
		await d.request("POST", `/v1/mailboxes/${id}/activation`, { active: false });
		await check("a member switched off");
		await a.request("POST", `/v1/mailboxes/${id}/members`, { remove: [c.sigKey] });
		await check("a member removed");
		await ack(e, id, { messages: [three.msgId] });
		await check("the last ack");
		server.clock.now += 366 * DAY_MS;
		await sweep(server.deps);
		await check("expiry");
		expect(await held(server, id)).toBe(0);
	});

	it("counts each recipient, so a message to many costs more than a message to one", async () => {
		const { server, devices, id } = await group(4);
		const [a, b] = devices as [(typeof devices)[0], (typeof devices)[0]];
		await postMessage(a, id, { bytes: new Uint8Array(0), to: [b] });
		expect(await held(server, id)).toBe(ROW_BYTES + DELIVERY_BYTES);
		await postMessage(a, id, { bytes: new Uint8Array(0) });
		expect(await held(server, id)).toBe(2 * ROW_BYTES + 4 * DELIVERY_BYTES);
	});
});

describe("a full mailbox", () => {
	const room = ROW_BYTES + DELIVERY_BYTES;

	it("refuses a post whose recipients don't fit", async () => {
		const { devices, id } = await group(4, { quotaBytes: room });
		const [a, b] = devices as [(typeof devices)[0], (typeof devices)[0]];
		const empty = new Uint8Array(0);
		expect((await postMessage(a, id, { bytes: empty })).res.status).toBe(507);
		expect((await postMessage(a, id, { bytes: empty, to: [b] })).res.status).toBe(200);
	});

	it("takes a repeat of a post, but no more recipients for it", async () => {
		const { devices, id } = await group(3, { quotaBytes: room });
		const [a, b] = devices as [(typeof devices)[0], (typeof devices)[0]];
		const bytes = new Uint8Array(0);
		const { msgId } = await postMessage(a, id, { bytes, to: [b] });
		expect((await postMessage(a, id, { bytes, msgId, to: [b] })).res.status).toBe(200);
		expect((await postMessage(a, id, { bytes, msgId })).res.status).toBe(507);
	});

	it("never says stored when what it was to deliver has just gone", async () => {
		const { server, devices, id } = await group(3);
		const [a, b, c] = devices as [(typeof devices)[0], (typeof devices)[0], (typeof devices)[0]];
		const bytes = randomBytes(8);
		const { msgId } = await postMessage(a, id, { bytes, to: [b] });
		const { hash } = await uploadBlob(a, id, bytes, { to: [b] });
		// Asked between finding the row and delivering it: the last recipient's ack lands there.
		server.deps.entitlement.usage = async () => {
			await ack(b, id, { messages: [msgId], blobs: [hash] });
			return { usedBytes: 0, quotaBytes: null };
		};
		const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
		expect((await postMessage(a, id, { bytes, msgId, to: [c] })).res.status).toBe(500);
		server.deps.entitlement.usage = async () => {
			await ack(b, id, { blobs: [hash] });
			return { usedBytes: 0, quotaBytes: null };
		};
		await uploadBlob(a, id, bytes, { to: [b] });
		expect((await uploadBlob(a, id, bytes, { to: [c] })).res.status).toBe(500);
		quiet.mockRestore();
	});

	it("sends a held blob on only where there is room for the delivery", async () => {
		const { devices, id } = await group(3, { quotaBytes: room });
		const [a, b, c] = devices as [(typeof devices)[0], (typeof devices)[0], (typeof devices)[0]];
		const bytes = new Uint8Array(0);
		const { res, hash } = await uploadBlob(a, id, bytes, { to: [b] });
		expect(res.status).toBe(200);
		const deliver = (to: string[]) =>
			a.request("POST", `/v1/mailboxes/${id}/blobs/${hash}/deliveries`, { to });
		expect((await deliver([b.sigKey])).status).toBe(200);
		expect((await deliver([b.sigKey, c.sigKey])).status).toBe(507);
		expect((await uploadBlob(a, id, bytes, { to: [b, c] })).res.status).toBe(507);
	});

	it("still takes a list of wants that doesn't grow, even over its quota", async () => {
		const opts = { quotaBytes: 10 * ROW_BYTES };
		const { server, devices, id } = await group(2, opts);
		const [, b] = devices as [(typeof devices)[0], (typeof devices)[0]];
		const hashes = [newHash(), newHash()];
		await b.request("PUT", `/v1/mailboxes/${id}/wants`, { hashes });
		server.deps.entitlement.usage = async () => ({ usedBytes: 11, quotaBytes: 10 });
		const put = (list: string[]) => b.request("PUT", `/v1/mailboxes/${id}/wants`, { hashes: list });
		expect((await put(hashes.slice(1))).status).toBe(204);
		expect((await put(hashes)).status).toBe(507);
	});
});

describe("bytes still arriving", () => {
	const size = 1000;
	const one = size + ROW_BYTES + DELIVERY_BYTES;

	async function held(quotaBytes: number) {
		const gate = gatedBodies();
		const made = await group(2, { quotaBytes, wrapBodies: gate.wrap });
		return { gate, ...made, a: made.devices[0]!, b: made.devices[1]! };
	}

	it("count against the quota while the body is on its way, and once when it has landed", async () => {
		const { gate, server, a, b, id } = await held(2 * one);
		gate.hold();
		const slow = postMessage(a, id, { bytes: randomBytes(size) });
		await gate.entered();
		const next = postMessage(a, id, { bytes: randomBytes(size) });
		await vi.waitFor(() => expect(server.deps.arriving.of([id])).toBe(2 * one));
		const third = await postMessage(a, id, { bytes: randomBytes(size) });
		expect(third.res.status).toBe(507);
		expect((await uploadBlob(a, id, randomBytes(size), { to: [b] })).res.status).toBe(507);
		const wants = await b.request("PUT", `/v1/mailboxes/${id}/wants`, { hashes: [newHash()] });
		expect(wants.status).toBe(507);
		gate.release();
		expect([(await slow).res.status, (await next).res.status]).toEqual([200, 200]);
		expect(server.deps.arriving.of([id])).toBe(0);
		expect((await postMessage(a, id, { bytes: new Uint8Array(0) })).res.status).toBe(507);
	});

	it("are given back when the upload fails", async () => {
		const { server, a, id } = await held(one);
		const bytes = randomBytes(size);
		const wrong = await postMessage(a, id, {
			bytes,
			request: { sendBytes: randomBytes(size) },
		});
		expect(wrong.res.status).toBe(401);
		expect(server.deps.arriving.of([id])).toBe(0);
		expect((await postMessage(a, id, { bytes })).res.status).toBe(200);
	});

	it("count for a held blob sent again by a member that doesn't hold it", async () => {
		const gate = gatedBodies();
		const bytes = randomBytes(size);
		const { devices, id } = await group(3, {
			quotaBytes: 2 * one + size / 2,
			wrapBodies: gate.wrap,
		});
		const [a, b, c] = devices as [(typeof devices)[0], (typeof devices)[0], (typeof devices)[0]];
		expect((await uploadBlob(a, id, bytes, { to: [b] })).res.status).toBe(200);
		gate.hold();
		const again = uploadBlob(c, id, bytes, { to: [b] });
		await gate.entered();
		const post = () => postMessage(a, id, { bytes: randomBytes(size), to: [b] });
		expect((await post()).res.status).toBe(507);
		gate.release();
		expect((await again).res.status).toBe(200);
		expect((await post()).res.status).toBe(200);
	});
});

describe("a database from before the kept total", () => {
	let dir: string;
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("comes up with its totals and its order, nothing lost", async () => {
		dir = mkdtempSync(join(tmpdir(), "mailbox-migrate-"));
		const migrations = join(dir, "drizzle");
		cpSync(fileURLToPath(new URL("../../drizzle", import.meta.url)), migrations, {
			recursive: true,
		});
		const journalFile = join(migrations, "meta", "_journal.json");
		const journal = JSON.parse(readFileSync(journalFile, "utf8"));
		journal.entries = journal.entries.slice(0, 5);
		writeFileSync(journalFile, JSON.stringify(journal));
		const file = join(dir, "mailbox.db");
		const old = new Database(file);
		old.pragma("foreign_keys = ON");
		migrate(drizzle({ client: old }), { migrationsFolder: migrations });
		old.exec(`
			insert into mailboxes (id, retention_days, created_at) values ('one', 365, 1), ('two', 365, 1), ('none', 365, 1);
			insert into members values ('one', 'x', 'active', 1, null), ('one', 'y', 'active', 1, null), ('two', 'x', 'active', 1, null);
			insert into messages values ('one', 'late', 'y', 10, 300, 900), ('one', 'early', 'y', 20, 100, 900), ('two', 'm', 'x', 40, 200, 900);
			insert into deliveries values ('one', 'late', 'x'), ('one', 'early', 'x'), ('one', 'early', 'y'), ('two', 'm', 'x');
			insert into blobs values ('one', 'b1', 5, 'y', 250, 900), ('one', 'a2', 6, 'y', 150, 900);
			insert into blob_deliveries values ('one', 'b1', 'x'), ('one', 'a2', 'x');
			insert into blob_wants values ('one', 'x', 'h', 1);
		`);
		old.close();

		const { db, close } = openDb(file);
		const client = (db as unknown as { $client: InstanceType<typeof Database> }).$client;
		expect(client.prepare("select id, held_bytes held from mailboxes order by id").all()).toEqual([
			{ id: "none", held: 0 },
			{ id: "one", held: 41 + 5 * ROW_BYTES + 5 * DELIVERY_BYTES },
			{ id: "two", held: 40 + ROW_BYTES + DELIVERY_BYTES },
		]);
		expect(
			client
				.prepare(
					"select message_id, member, created_at from deliveries order by created_at, member",
				)
				.all(),
		).toEqual([
			{ message_id: "early", member: "x", created_at: 100 },
			{ message_id: "early", member: "y", created_at: 100 },
			{ message_id: "m", member: "x", created_at: 200 },
			{ message_id: "late", member: "x", created_at: 300 },
		]);
		expect(
			client.prepare("select hash, created_at from blob_deliveries order by created_at").all(),
		).toEqual([
			{ hash: "a2", created_at: 150 },
			{ hash: "b1", created_at: 250 },
		]);
		expect(client.pragma("foreign_key_check")).toEqual([]);
		close();
	});
});
