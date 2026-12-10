import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import { addLogin, createVault, expect, PHONE_SIZE, PW, test } from "./fixtures";

// The phone app as it ships: built, so with its Content-Security-Policy, which the dev server this
// suite serves leaves out. Served on a port of its own, never reused.

const MOBILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../clients/mobile");
const VITE = path.join(MOBILE, "node_modules/.bin/vite");
const OUT = path.join(tmpdir(), "bramble-e2e-mobile-csp");
const PORT = 5299;
const APP_URL = `http://localhost:${PORT}`;

let server: ChildProcess | undefined;

test.beforeAll(async () => {
	execFileSync(VITE, ["build", "--outDir", OUT, "--emptyOutDir", "--logLevel", "error"], {
		cwd: MOBILE,
		stdio: "inherit",
	});
	server = spawn(VITE, ["preview", "--outDir", OUT, "--port", String(PORT), "--strictPort"], {
		cwd: MOBILE,
		stdio: "ignore",
	});
	await expect
		.poll(
			() =>
				fetch(APP_URL).then(
					(r) => r.ok,
					() => false,
				),
			{ timeout: 30_000 },
		)
		.toBe(true);
});

test.afterAll(() => {
	server?.kill();
	rmSync(OUT, { recursive: true, force: true });
});

/** What the policy has stopped since the page loaded, as "directive blocked-url". */
const violations = (page: Page) =>
	page.evaluate(() => (window as unknown as { cspSeen: string[] }).cspSeen);

const ran = (page: Page) =>
	page.evaluate(() => (window as unknown as { ran?: string[] }).ran ?? []);

test("the built phone app runs under its policy, which stops injected scripts", async ({
	browser,
}) => {
	const page = await browser.newPage({ viewport: PHONE_SIZE });
	await page.addInitScript(() => {
		const seen: string[] = [];
		(window as unknown as { cspSeen: string[] }).cspSeen = seen;
		document.addEventListener("securitypolicyviolation", (e) =>
			seen.push(`${e.effectiveDirective} ${e.blockedURI}`),
		);
	});
	await page.goto(APP_URL, { waitUntil: "domcontentloaded" });
	await expect(page.locator('meta[http-equiv="Content-Security-Policy"]')).toHaveCount(1);

	await page.getByRole("button", { name: /Create your vault/i }).click();
	await createVault(page);
	const lock = page.getByRole("button", { name: "Lock vault", exact: true });
	await expect(lock).toBeVisible();
	await addLogin(page, "GitHub");
	await lock.click();
	await page.locator('input[type="password"]').first().fill(PW);
	await page.getByRole("button", { name: "Unlock Vault" }).click();
	await expect(page.getByText("GitHub")).toBeVisible();
	expect(await violations(page)).toEqual([]);

	// What an injected page could try. `.invalid` never resolves, so what the policy allows (a
	// relay's wss:, or ws: and http: for one run without TLS, a backup host's https:) goes nowhere,
	// and only what it stops is reported.
	const at = page.url();
	await page.evaluate(() => {
		const far = "https://elsewhere.invalid";
		const mark = (how: string) => `(window.ran ??= []).push("${how}")`;
		const inline = document.createElement("script");
		inline.textContent = mark("inline");
		document.head.append(inline);
		const remote = document.createElement("script");
		remote.src = `${far}/x.js`;
		document.head.append(remote);
		const holder = document.createElement("div");
		holder.innerHTML = [
			`<img src="data:," onerror='${mark("handler")}'>`,
			`<img src="${far}/p.png">`,
			`<iframe src="/frame"></iframe>`,
			`<object data="/object"></object>`,
		].join("");
		document.body.append(holder);
		const base = document.createElement("base");
		base.href = `${far}/`;
		document.head.append(base);
		void fetch("http://elsewhere.invalid/plain").catch(() => {});
		void fetch(`${far}/backup`).catch(() => {});
		new WebSocket("wss://elsewhere.invalid/relay").onerror = () => {};
		// A relay someone runs without TLS.
		new WebSocket("ws://elsewhere.invalid/relay").onerror = () => {};
		void new FontFace("far", `url(${far}/f.woff2)`).load().catch(() => {});
		const form = document.createElement("form");
		form.action = `${far}/`;
		document.body.append(form);
		form.requestSubmit();
	});
	await expect
		.poll(async () => (await violations(page)).sort())
		.toEqual([
			"base-uri https://elsewhere.invalid/",
			"font-src https://elsewhere.invalid/f.woff2",
			"form-action https://elsewhere.invalid/?",
			`frame-src ${APP_URL}/frame`,
			"img-src https://elsewhere.invalid/p.png",
			`object-src ${APP_URL}/object`,
			"script-src-attr inline",
			"script-src-elem https://elsewhere.invalid/x.js",
			"script-src-elem inline",
		]);
	expect(await ran(page)).toEqual([]);
	expect(page.url()).toBe(at);
	await page.close();
});
