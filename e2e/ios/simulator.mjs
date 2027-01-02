// Shared by the iOS simulator scripts: the app's WKWebView over WebKit's inspector protocol (through
// ios_webkit_debug_proxy, which Playwright can't speak), and the extension in a throwaway profile.
// See clients/mobile/docs/development.md, quirk 21.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium } from "@playwright/test";

const INSPECT = `http://localhost:${process.env.IOS_INSPECT_PORT ?? 9222}/json`;

// --- the app, over WebKit's inspector protocol ---

export async function connectApp() {
	const pages = await (await fetch(INSPECT)).json();
	const page = pages.find((p) => p.webSocketDebuggerUrl);
	if (!page) throw new Error(`no inspectable page: ${JSON.stringify(pages)}`);
	const ws = new WebSocket(page.webSocketDebuggerUrl);
	const pending = new Map();
	let targetId = null;
	let outer = 0;
	let inner = 0;
	ws.onmessage = (ev) => {
		const m = JSON.parse(ev.data);
		if (m.method === "Target.targetCreated" && m.params.targetInfo.type === "page") {
			targetId = m.params.targetInfo.targetId;
		}
		if (m.method === "Target.dispatchMessageFromTarget") {
			const r = JSON.parse(m.params.message);
			const settle = pending.get(r.id);
			pending.delete(r.id);
			if (typeof settle === "function") settle(r);
		}
	};
	await new Promise((resolve, reject) => {
		ws.onopen = resolve;
		ws.onerror = reject;
	});
	for (let i = 0; i < 50 && !targetId; i++) await new Promise((r) => setTimeout(r, 100));
	if (!targetId) throw new Error("the WebView announced no page target");
	const evaluate = (expression) =>
		new Promise((resolve, reject) => {
			const id = ++inner;
			pending.set(id, (r) =>
				r.error || r.result?.wasThrown
					? reject(new Error(JSON.stringify(r.error ?? r.result.result)))
					: resolve(r.result?.result?.value),
			);
			ws.send(
				JSON.stringify({
					id: ++outer,
					method: "Target.sendMessageToTarget",
					params: {
						targetId,
						message: JSON.stringify({
							id,
							method: "Runtime.evaluate",
							params: { expression, returnByValue: true },
						}),
					},
				}),
			);
		});
	// DOM helpers inside the page: click by visible text or accessible name, fill by label or
	// placeholder through React's own value setter, read the page's text.
	// The page can reload under us (a fresh launch does), taking these with it: put them back.
	const helpers = `window.__t = {
		find(re) {
			const rx = new RegExp(re, "i");
			return [...document.querySelectorAll("button, a, [role=button]")].find(
				(b) => rx.test((b.getAttribute("aria-label") || b.textContent || "").trim()) && b.offsetParent,
			);
		},
		has(re) { return Boolean(this.find(re)); },
		click(re) { const b = this.find(re); if (!b) return false; b.click(); return true; },
		fill(re, value) {
			const rx = new RegExp(re, "i");
			let input = [...document.querySelectorAll("input, textarea")].find(
				(i) => rx.test(i.getAttribute("placeholder") || "") || rx.test(i.getAttribute("aria-label") || ""),
			);
			if (!input) {
				const label = [...document.querySelectorAll("label")].find((l) => rx.test(l.textContent || ""));
				input = label && (label.control || label.querySelector("input, textarea"));
			}
			if (!input) return false;
			const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
			Object.getOwnPropertyDescriptor(proto.prototype, "value").set.call(input, value);
			input.dispatchEvent(new Event("input", { bubbles: true }));
			return true;
		},
		fillPassword(value) {
			const input = [...document.querySelectorAll("input[type=password]")].find((i) => i.offsetParent);
			if (!input) return false;
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
			input.dispatchEvent(new Event("input", { bubbles: true }));
			return true;
		},
		// What Copy full code copies, under Need help? on an open invite: null until it is there.
		fullCode() {
			if (window.__copied) return window.__copied;
			if (!this.find("^Copy full code$")) {
				const help = this.find("^Need help\\\\?$");
				if (help?.getAttribute("aria-expanded") === "false") help.click();
				return null;
			}
			navigator.clipboard.writeText = async (text) => { window.__copied = text; };
			this.click("^Copy full code$");
			return null;
		},
		shortCode() {
			const code = [...document.querySelectorAll("[role=textbox][aria-label='Short code']")].find((i) => i.offsetParent);
			return code ? code.textContent : null;
		},
		text() { return document.body.innerText; },
	}; true`;
	await evaluate(helpers);
	const call = async (fn, ...args) => {
		if (!(await evaluate("Boolean(window.__t)"))) await evaluate(helpers);
		return evaluate(`window.__t.${fn}(${args.map((a) => JSON.stringify(a)).join(",")})`);
	};
	const until = async (what, check, timeoutMs = 60_000) => {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (await check()) return;
			await new Promise((r) => setTimeout(r, 250));
		}
		throw new Error(`timed out waiting for ${what}; the app shows: ${(await call("text")).slice(0, 400)}`);
	};
	const clickWhenThere = async (re, timeoutMs) => until(`a button /${re}/`, () => call("click", re), timeoutMs);
	return { call, until, clickWhenThere, evaluate, close: () => ws.close() };
}

// --- the extension ---

export async function launchExtension(extension) {
	const profileDir = mkdtempSync(path.join(tmpdir(), "bramble-ios-"));
	const context = await chromium.launchPersistentContext(profileDir, {
		channel: "chromium",
		locale: "en-US",
		args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
	});
	let [sw] = context.serviceWorkers();
	if (!sw) sw = await context.waitForEvent("serviceworker");
	const id = new URL(sw.url()).host;
	return { context, sw, id, profileDir };
}

/** The short code on an extension page's open invite. */
export async function shortCode(page) {
	await page.getByRole("button", { name: "Computer", exact: true }).click();
	const field = page.getByRole("textbox", { name: "Short code" });
	await field.waitFor();
	return field.textContent();
}

/** The full pairing code on an extension page's open invite: what Copy full code copies, under Need
 * help? on the Computer tab. */
export async function fullCode(page) {
	await page.getByRole("button", { name: "Computer", exact: true }).click();
	await page.getByRole("button", { name: "Need help?" }).click();
	await page.evaluate(() => {
		navigator.clipboard.writeText = async (text) => {
			window.__copied = text;
		};
	});
	await page.getByRole("button", { name: "Copy full code" }).click();
	return (await page.waitForFunction(() => window.__copied)).jsonValue();
}

/** A vault on an extension page at its setup screen. */
export async function createVault(page, password) {
	await page.getByRole("button", { name: /^Create a new vault/ }).click();
	const pw = page.locator('input[type="password"]');
	await pw.nth(0).fill(password);
	await pw.nth(1).fill(password);
	await page.getByRole("button", { name: "Create vault" }).click();
	await page.getByRole("button", { name: /I've saved it/i }).click();
}
