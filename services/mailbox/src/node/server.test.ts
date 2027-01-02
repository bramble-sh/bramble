import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, readdir, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MembersResponseSchema } from "@vault/core/src/sync/mailbox/protocol.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	activate,
	createMailbox,
	makeRemoteDevice,
	newMessageId,
	postMessage,
} from "../test/harness.ts";
import { startServer } from "./server.ts";

describe("startServer", () => {
	let dataDir: string;
	beforeEach(async () => {
		dataDir = await mkdtemp(join(tmpdir(), "mailbox-server-"));
	});
	afterEach(async () => {
		await rm(dataDir, { recursive: true, force: true });
	});

	it.skipIf(process.getuid?.() === 0)(
		"names a DATA_DIR it can't write instead of failing in the database",
		async () => {
			await chmod(dataDir, 0o500);
			try {
				await expect(startServer({ PORT: "0", DATA_DIR: dataDir })).rejects.toThrow(
					/Can't write to DATA_DIR \(EACCES\)/,
				);
			} finally {
				await chmod(dataDir, 0o700);
			}
		},
	);

	it("answers /version with what the deploy says runs, and nulls without one", async () => {
		const image = `ghcr.io/bramble-sh/mailbox@sha256:${"a".repeat(64)}`;
		const commit = "b".repeat(40);
		const deployed = await startServer({
			PORT: "0",
			DATA_DIR: dataDir,
			BRAMBLE_IMAGE: image,
			BRAMBLE_COMMIT: commit,
		});
		try {
			const res = await fetch(`${deployed.url}/version`);
			expect(res.headers.get("cache-control")).toBe("no-store");
			expect(await res.json()).toEqual({ image, commit });
		} finally {
			await deployed.close();
		}
		const plain = await startServer({ PORT: "0", DATA_DIR: dataDir });
		try {
			expect(await (await fetch(`${plain.url}/version`)).json()).toEqual({
				image: null,
				commit: null,
			});
		} finally {
			await plain.close();
		}
	});

	it("a body held open counts against the quota until its connection goes", async () => {
		const size = 100_000;
		const server = await startServer({
			PORT: "0",
			DATA_DIR: dataDir,
			QUOTA_BYTES: String(2 * size),
		});
		try {
			const [a, b] = [await makeRemoteDevice(server.url), await makeRemoteDevice(server.url)];
			const id = await createMailbox(a, [b]);
			await activate(id, b);
			const path = `/v1/mailboxes/${id}/messages?id=${newMessageId()}`;
			const bytes = randomBytes(size);
			const headers = await a.headers("POST", path, bytes);
			const socket = connect(Number(new URL(server.url).port), "localhost");
			socket.on("error", () => {});
			socket.write(
				`${[
					`POST ${path} HTTP/1.1`,
					"host: localhost",
					`content-length: ${size}`,
					...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
				].join("\r\n")}\r\n\r\n`,
			);
			socket.write(bytes.subarray(0, 10));
			const temps = async () =>
				(await readdir(join(dataDir, "bodies"), { recursive: true }).catch(() => [])).filter(
					(name) => name.includes(".tmp-"),
				).length;
			await vi.waitFor(async () => expect(await temps()).toBe(1));
			const post = async () => (await postMessage(a, id, { bytes: randomBytes(size) })).res.status;
			expect(await post()).toBe(507);
			const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
			socket.destroy();
			await vi.waitFor(async () => expect(await post()).toBe(200));
			expect(await temps()).toBe(0);
			quiet.mockRestore();
		} finally {
			await server.close();
		}
	});

	it("serves health, accepts a signed create, and keeps data across a restart", async () => {
		const env = { PORT: "0", DATA_DIR: dataDir };
		let server = await startServer(env);
		const device = await makeRemoteDevice(() => server.url);
		try {
			expect(await (await fetch(`${server.url}/health`)).text()).toBe("ok");
			const id = randomBytes(32).toString("base64url");
			const created = await device.request("POST", `/v1/mailboxes/${id}`, {
				members: [device.sigKey],
			});
			expect(created.status).toBe(200);

			await server.close();
			server = await startServer(env);

			const res = await device.request("GET", `/v1/mailboxes/${id}/members`);
			expect(res.status).toBe(200);
			expect(MembersResponseSchema.parse(await res.json()).members).toEqual([
				{ sigKey: device.sigKey, status: "active", lastCheckedDay: null },
			]);
		} finally {
			await server.close();
		}
	});
});
