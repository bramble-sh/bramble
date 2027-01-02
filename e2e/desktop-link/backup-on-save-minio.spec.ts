import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { SAVE_COOLDOWN_MS } from "../../packages/core/src/backup/schedule";
import { mc, S3, s3Keys } from "../extension/it-servers";
import { desk, expect, test } from "./fixtures";
import { desktopAddLogin } from "./steps";

// Backing up after each save in the real desktop app, to a real S3 server. The shell signs and
// uploads, and keeps the credentials, so a save the app was locked over still goes up. A vault
// with attachments needs their list for that, kept when the save was written.
//
//   docker compose up -d minio minio-init
//   cargo build --manifest-path clients/desktop/src-tauri/Cargo.toml
//   BRAMBLE_IT=1 pnpm exec playwright test -c playwright.desktop-link.config.ts backup-on-save-minio
test.use({ ownApp: "backup-on-save-minio" });
test.skip(
	!process.env.BRAMBLE_IT,
	"needs MinIO: `docker compose up -d minio minio-init`, then BRAMBLE_IT=1",
);

interface Target {
	lastBackupAt?: number;
	lastError?: string;
}

const STORED = `
	const invoke = window.__TAURI_INTERNALS__.invoke;
	const { vaults: [{ id }] } = await invoke("storage_get_meta", { key: "vault.registry" });
	const key = "backup.targets:" + id;
	const [target] = await invoke("storage_get_meta", { key });
`;
const stored = () => desk<Target>(`${STORED} return target;`);

/** As if the last backup were a cooldown ago. */
const coolDown = () =>
	desk(`${STORED}
		const lastBackupAt = target.lastBackupAt - ${SAVE_COOLDOWN_MS};
		await invoke("storage_set_meta", { key, value: [{ ...target, lastBackupAt }] });
	`);

async function addS3Target(folder: string): Promise<void> {
	await desk(`
		await front();
		await click(/^Settings$/);
		await click(/^Backups$/);
		await click(/Other S3-compatible/);
		await fillLabel(/^Bucket/, ${JSON.stringify(S3.bucket)});
		await fillLabel(/^Access key ID/, ${JSON.stringify(S3.key)});
		await fillLabel(/^Secret access key/, ${JSON.stringify(S3.secret)});
		if (find(/^Advanced$/).getAttribute("aria-expanded") !== "true") await click(/^Advanced$/);
		await fillLabel(/^Endpoint/, ${JSON.stringify(S3.endpoint)});
		await fillLabel(/^Region/, ${JSON.stringify(S3.region)});
		await fillLabel(/^Path prefix/, ${JSON.stringify(folder)});
		await click(/^Save$/);
		await fillLabel(/^Frequency/, "off");
		await click(/^Back up after each save$/);
	`);
}

test("a save goes up by itself, and one the app was locked over goes up locked, with its file", async ({
	desktop,
}, testInfo) => {
	void desktop;
	const folder = `e2e-on-save-desktop-${randomUUID()}`;
	await addS3Target(folder);
	await expect.poll(async () => (await stored()).lastBackupAt, { timeout: 30_000 }).toBeTruthy();
	expect(s3Keys(folder)).toHaveLength(1);

	await coolDown();
	await desktopAddLogin("With a file");
	await expect.poll(() => s3Keys(folder).length, { timeout: 30_000 }).toBe(2);

	// In the cooldown now. The picker is the system's own, so only its answer is stood in for.
	await desk(`
		const { vaults: [{ id }] } = await window.__TAURI_INTERNALS__.invoke("storage_get_meta", {
			key: "vault.registry",
		});
		const { desktopFiles } = await import("/src/adapters/files.ts");
		desktopFiles.forVault(id).pick = async () => ({
			source: { kind: "bytes", bytes: new TextEncoder().encode("a scanned page") },
			name: "scan.txt",
			mime: "text/plain",
		});
		[...document.querySelectorAll("[data-row-open]")].find((el) => /With a file/.test(el.textContent)).click();
		await click(/^Attach a file$/);
		await waitFor(() => document.querySelector("[data-attachment-row]"));
		await click(/^(Back|Go back)/).catch(() => {});
		await click(/^Lock (vault|all vaults)$/);
		await waitFor(() => find(/^Unlock Vault$/));
	`);
	expect(s3Keys(folder)).toHaveLength(2);

	// The cooldown over, at the shell's next tick.
	await coolDown();
	await desk(`await window.__TAURI_INTERNALS__.invoke("plugin:event|emit", {
		event: "backup://tick",
		payload: null,
	});`);
	await expect.poll(() => s3Keys(folder).length, { timeout: 30_000 }).toBe(3);
	expect(await desk<boolean>("return !!find(/^Unlock Vault$/);")).toBe(true);
	await expect.poll(async () => (await stored()).lastError).toBeUndefined();

	const newest = s3Keys(folder).sort().at(-1);
	const file = testInfo.outputPath("backup.bramble");
	writeFileSync(file, mc(`mc cat local/${S3.bucket}/${path.posix.join(folder, newest as string)}`));
	const listing = execFileSync("unzip", ["-l", file], { encoding: "utf8" });
	expect(listing).toContain("vault.bramble");
	expect(listing.match(/blobs\/[0-9a-f]{64}/g)).toHaveLength(1);
});
