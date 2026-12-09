import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "./fixtures";
import {
	backgroundWorker,
	createVault,
	expectUnlocked,
	gotoBackups,
	lock,
	openPopup,
	unlock,
} from "./helpers";

// A backup target's address is stored in the clear beside its sealed credentials. The address is
// sealed with them, so rewriting it in storage sends the next backup nowhere, and the credentials
// with it, rather than to whatever server it names.

/** A WebDAV server that keeps what is put to it, and every request it was sent. */
async function davServer() {
	const files = new Map<string, number>();
	const requests: { method: string; path: string; auth?: string }[] = [];
	const server: Server = createServer((req, res) => {
		const body: Buffer[] = [];
		req.on("data", (c: Buffer) => body.push(c));
		req.on("end", () => {
			const path = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
			requests.push({ method: req.method ?? "", path, auth: req.headers.authorization });
			res.setHeader("Access-Control-Allow-Origin", "*");
			res.setHeader("Access-Control-Allow-Methods", "GET, PUT, MKCOL, MOVE, PROPFIND, DELETE");
			res.setHeader("Access-Control-Allow-Headers", "*");
			switch (req.method) {
				case "OPTIONS":
					res.writeHead(204).end();
					return;
				case "MKCOL":
					res.writeHead(201).end();
					return;
				case "PUT":
					files.set(path, Buffer.concat(body).length);
					res.writeHead(201).end();
					return;
				case "MOVE": {
					const to = decodeURIComponent(new URL(String(req.headers.destination)).pathname);
					files.set(to, files.get(path) ?? 0);
					files.delete(path);
					res.writeHead(201).end();
					return;
				}
				case "DELETE":
					files.delete(path);
					res.writeHead(204).end();
					return;
				case "PROPFIND": {
					const listed =
						req.headers.depth === "0"
							? [...files].filter(([name]) => name === path)
							: [...files].filter(([name]) => name.startsWith(path));
					const responses = listed
						.map(
							([name, size]) =>
								`<d:response><d:href>${encodeURI(name)}</d:href><d:propstat><d:prop><d:getcontentlength>${size}</d:getcontentlength></d:prop></d:propstat></d:response>`,
						)
						.join("");
					res
						.writeHead(207, { "Content-Type": "application/xml" })
						.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${responses}</d:multistatus>`);
					return;
				}
				default:
					res.writeHead(405).end();
			}
		});
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}/dav/`,
		requests,
		snapshots: () => [...files.keys()].filter((name) => /\/bramble-[^/]*\.bramble$/.test(name)),
		close: () => new Promise((done) => server.close(done)),
	};
}

test("a backup target's address can't be changed without its credentials", async ({
	context,
	extensionId,
}) => {
	test.setTimeout(180_000);
	const own = await davServer();
	const other = await davServer();
	try {
		await createVault(await context.newPage(), extensionId);
		const popup = await context.newPage();
		await openPopup(popup, extensionId);
		await expectUnlocked(popup);
		await gotoBackups(popup);
		await popup.getByRole("button", { name: /Nextcloud/i }).click();
		await popup.getByLabel("WebDAV URL").fill(own.url);
		await popup.getByLabel("Username").fill("alice");
		await popup.getByLabel("Password", { exact: true }).fill("Correct-horse-9");
		await popup.getByLabel(/Backup folder/i).fill("backups");
		await popup.getByRole("button", { name: "Save" }).click();

		// An unlock starts the scheduled run, in the background.
		await lock(popup);
		await unlock(popup);
		await expect.poll(() => own.snapshots().length, { timeout: 60_000 }).toBe(1);
		expect(own.requests.every((r) => r.auth?.startsWith("Basic "))).toBe(true);
		const sw = await backgroundWorker(context);
		const stored = () =>
			sw.evaluate(async () => {
				const all = await chrome.storage.local.get(null);
				const name = Object.keys(all).find((k) => k.startsWith("backup.targets:"));
				return name ? (all[name] as { lastBackupAt?: number; lastError?: string }[])[0] : undefined;
			});
		// The run is over once it has stamped its success.
		await expect.poll(async () => (await stored())?.lastBackupAt, { timeout: 30_000 }).toBeTruthy();

		// Something with access to the extension's storage points the target at another server,
		// and makes it due.
		await sw.evaluate(
			async ([to]) => {
				const all = await chrome.storage.local.get(null);
				const name = Object.keys(all).find((k) => k.startsWith("backup.targets:"));
				if (!name) throw new Error("no backup targets stored");
				const targets = all[name] as Record<string, unknown>[];
				await chrome.storage.local.set({
					[name]: targets.map((t) => ({
						...t,
						serverUrl: to,
						lastBackupAt: undefined,
						lastVaultHash: undefined,
					})),
				});
			},
			[other.url] as const,
		);

		await lock(popup);
		await unlock(popup);
		await expect
			.poll(async () => (await stored())?.lastError, { timeout: 60_000 })
			.toBe("backup/moved-creds");
		expect(other.requests).toEqual([]);
		expect(own.snapshots()).toHaveLength(1);

		// The panel says what happened. The form opens on the address stored now; putting the right
		// one back takes the credentials again, and then backups resume.
		await gotoBackups(popup);
		await expect(
			popup.getByText(/Its address changed since its credentials were saved/),
		).toBeVisible();
		await popup.getByRole("button", { name: "Edit", exact: true }).click();
		await expect(
			popup.getByText(/Leave the credential fields blank to keep the ones you saved/),
		).toBeVisible();
		await popup.getByLabel("WebDAV URL").fill(own.url);
		await expect(
			popup.getByText(/A new address needs its credentials entered again/),
		).toBeVisible();
		await expect(popup.getByRole("button", { name: "Save" })).toBeDisabled();
		await popup.getByLabel("Username").fill("alice");
		await popup.getByLabel("Password", { exact: true }).fill("Correct-horse-9");
		await popup.getByRole("button", { name: "Save" }).click();
		await lock(popup);
		await unlock(popup);
		await expect.poll(() => own.snapshots().length, { timeout: 60_000 }).toBe(2);
		expect(other.requests).toEqual([]);
	} finally {
		await own.close();
		await other.close();
	}
});
