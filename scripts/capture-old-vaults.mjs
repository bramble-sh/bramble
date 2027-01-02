#!/usr/bin/env node
// Have a RELEASED extension make a vault, and keep the files it wrote as fixtures, so a test can
// prove today's code still opens them (clients/cli/src/session/old-vaults.integration.test.ts).
//
//   node scripts/capture-old-vaults.mjs 1.52.0 [1.48.0 ...]
//
// Downloads each release from GitHub, checks it against its SHA256SUMS (from 1.5.0 on), and drives
// it in a throwaway profile: a new vault, one login, a security key (Chromium's virtual one), and
// from 1.41 a backup with an attachment. Writes clients/extension/src/fixtures/old-vaults/<version>.
// Needs `gh`. The password and the login are made up; nothing here comes from a real vault.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium } from "@playwright/test";

const REPO = "bramble-sh/bramble";
const FIXTURES = path.join(
	import.meta.dirname,
	"../clients/extension/src/fixtures/old-vaults",
);
const PASSWORD = "correct-horse-battery-9!Xq";
const LOGIN = {
	name: "Example Login",
	url: "https://example.com",
	username: "alice@example.com",
	password: "s3cr3t-pw-01",
};
const ATTACHMENT = {
	name: "deed.pdf",
	mimeType: "application/pdf",
	buffer: Buffer.from("%PDF-1.4\n% bramble old vault attachment\n%%EOF\n"),
};
const EMERGENCY_CODE = /\b(?:[0-9A-Z]{5}-){5}[0-9A-Z]{5}\b/;

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function download(version, dir) {
	const zip = `bramble_chromium_${version}.zip`;
	const get = (pattern) =>
		execFileSync("gh", ["release", "download", `${version}-chromium`, "-R", REPO, "-D", dir, "-p", pattern]);
	get(zip);
	if (Number(version.split(".")[1]) >= 5 || !version.startsWith("1.")) {
		get("SHA256SUMS");
		const line = readFileSync(path.join(dir, "SHA256SUMS"), "utf8")
			.split("\n")
			.find((l) => l.endsWith(zip));
		if (line?.split(/\s+/)[0] !== sha256(readFileSync(path.join(dir, zip))))
			throw new Error(`${zip} doesn't match its SHA256SUMS`);
	}
	const ext = path.join(dir, "ext");
	mkdirSync(ext);
	execFileSync("unzip", ["-q", path.join(dir, zip), "-d", ext]);
	return ext;
}

/** Runs in every page. Keeps the security key's PRF outputs, so a test can open that slot without
 * the key, and stands in for the file picker 1.0 and 1.1 keep their vault behind. */
function pageHooks() {
	globalThis.__prf = [];
	for (const name of navigator.credentials ? ["create", "get"] : []) {
		const real = navigator.credentials[name].bind(navigator.credentials);
		navigator.credentials[name] = async (options) => {
			const credential = await real(options);
			const first = credential?.getClientExtensionResults?.()?.prf?.results?.first;
			if (first)
				globalThis.__prf.push(
					[...new Uint8Array(first.buffer ?? first)]
						.map((b) => b.toString(16).padStart(2, "0"))
						.join(""),
				);
			return credential;
		};
	}
	const file = async () =>
		(await navigator.storage.getDirectory()).getFileHandle("vault.bramble", { create: true });
	globalThis.showSaveFilePicker = file;
	globalThis.showOpenFilePicker = async () => [await file()];
}

async function capture(version) {
	const work = mkdtempSync(path.join(tmpdir(), `bramble-old-${version}-`));
	const ext = download(version, work);
	const minor = version.startsWith("1.") ? Number(version.split(".")[1]) : Number.POSITIVE_INFINITY;
	const out = path.join(FIXTURES, version);
	rmSync(out, { recursive: true, force: true });
	mkdirSync(out, { recursive: true });

	const context = await chromium.launchPersistentContext(path.join(work, "profile"), {
		channel: "chromium",
		locale: "en-US",
		args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, "--no-sandbox"],
	});
	context.setDefaultTimeout(10_000);
	let page;
	try {
		await context.addInitScript(pageHooks);
		const worker =
			context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
		const id = new URL(worker.url()).host;
		const settle = () => page.waitForTimeout(700);
		const button = (name) => page.getByRole("button", { name, exact: typeof name === "string" });

		/** The stored vault: extension storage, or the picked file in 1.0 and 1.1. */
		const stored = async () => {
			const b64 = await worker.evaluate(async () => {
				const all = await chrome.storage.local.get(null);
				return all[Object.keys(all).find((k) => k.startsWith("vault-blob-b64"))];
			});
			if (b64) return Buffer.from(b64, "base64");
			return Buffer.from(
				await page.evaluate(async () => {
					const dir = await navigator.storage.getDirectory();
					const file = await (await dir.getFileHandle("vault.bramble")).getFile();
					return [...new Uint8Array(await file.arrayBuffer())];
				}),
			);
		};
		/** Waits for a save to land: the stored vault differs from `before`. */
		const savedSince = async (before) => {
			for (let i = 0; i < 50; i++) {
				const now = await stored();
				if (!now.equals(before)) {
					await settle();
					return stored();
				}
				await page.waitForTimeout(100);
			}
			throw new Error("the vault was never saved");
		};
		const backUntil = async (target) => {
			for (let i = 0; i < 5 && !(await target.isVisible()); i++) {
				await button(/^(Go back|Back|Close|Cancel)$/).first().click();
				await settle();
			}
		};
		const settings = async (tab) => {
			await backUntil(button("Settings"));
			await button("Settings").click();
			await settle();
			if (await button(tab).count()) await button(tab).first().click();
			await settle();
		};
		const exported = async () => {
			await settings("Backups");
			const [file] = await Promise.all([
				page.waitForEvent("download"),
				button(/Export (an )?encrypted backup|^Export( vault| backup)?$/i).first().click(),
			]);
			return readFileSync(await file.path());
		};

		page = await context.newPage();
		await page.goto(`chrome-extension://${id}/options.html`);
		const password = () => page.locator('input[type="password"]');
		await password().first().waitFor();
		if (await button("Choose file").count()) await button("Choose file").click();
		await password().first().fill(PASSWORD);
		await password().nth(1).fill(PASSWORD);
		await button(/^create vault$/i).click();
		await button(/I've saved it/i).waitFor();
		const [emergencyCode] = (await page.locator("body").innerText()).match(EMERGENCY_CODE);
		await button(/I've saved it/i).click();
		await page.getByRole("heading", { name: /Vault ready/i }).waitFor();
		const empty = await stored();
		writeFileSync(path.join(out, "empty.bramble"), empty);

		page = await context.newPage();
		const cdp = await context.newCDPSession(page);
		await cdp.send("WebAuthn.enable");
		await cdp.send("WebAuthn.addVirtualAuthenticator", {
			options: {
				protocol: "ctap2",
				ctap2Version: "ctap2_1",
				transport: "usb",
				hasResidentKey: true,
				hasUserVerification: true,
				hasPrf: true,
				isUserVerified: true,
				automaticPresenceSimulation: true,
			},
		});
		await page.goto(`chrome-extension://${id}/popup.html?detached=1`);
		await button(/^(Add New|New)$/i).first().click();
		await button(/Add a new login/i)
			.or(page.getByRole("menuitem", { name: /login/i }))
			.or(button(/^Login/))
			.first()
			.click();
		await page.getByLabel("Name", { exact: true }).fill(LOGIN.name);
		if (await button(/Add URL/i).count()) await button(/Add URL/i).click();
		await page.getByLabel("Website URL", { exact: true }).fill(LOGIN.url);
		await page.getByLabel(/^Username/).first().fill(LOGIN.username);
		await page.getByLabel("Password", { exact: true }).fill(LOGIN.password);
		await button(/^Save( Login)?$/i).click();
		const vault = await savedSince(empty);
		writeFileSync(path.join(out, "vault.bramble"), vault);
		// What it exports is the vault as stored, so one file stands for both.
		if (minor >= 5 && !(await exported()).equals(vault))
			throw new Error("the exported backup isn't the stored vault: keep both");

		await settings("Security");
		if (await button("Add").count()) await button("Add").first().click();
		await settle();
		if (await password().count()) await password().last().fill(PASSWORD);
		await button(/^(Register|Security key)$/).first().click();
		const withKey = await savedSince(vault);
		writeFileSync(path.join(out, "vault-with-key.bramble"), withKey);
		const securityKeyPrf = (await page.evaluate(() => globalThis.__prf)).at(-1);

		if (minor >= 41) {
			const row = page.getByText(LOGIN.name).first();
			await backUntil(row);
			await row.click();
			await settle();
			await page.locator('input[type="file"]').first().setInputFiles(ATTACHMENT);
			await page.getByText(ATTACHMENT.name).first().waitFor();
			await savedSince(withKey);
			writeFileSync(path.join(out, "backup-with-attachment.bramble"), await exported());
		}
		writeFileSync(
			path.join(out, "vault.json"),
			`${JSON.stringify({ password: PASSWORD, emergencyCode, securityKeyPrf, login: LOGIN }, null, "\t")}\n`,
		);
		console.log(`${version}: saved`);
	} catch (e) {
		const shot = path.join(tmpdir(), `bramble-old-${version}.png`);
		await page?.screenshot({ path: shot }).catch(() => {});
		console.error(`${version}: ${e.message}\n  the screen it stopped at: ${shot}`);
		rmSync(out, { recursive: true, force: true });
		process.exitCode = 1;
	} finally {
		await context.close();
		rmSync(work, { recursive: true, force: true });
	}
}

const versions = process.argv.slice(2);
if (versions.length === 0) throw new Error("name a release, such as 1.52.0");
if (!existsSync(FIXTURES)) mkdirSync(FIXTURES, { recursive: true });
await Promise.all(versions.map(capture));
