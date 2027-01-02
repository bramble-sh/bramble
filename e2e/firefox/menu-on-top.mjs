#!/usr/bin/env node
// The Firefox half of extension/menu-on-top.spec.ts. Firefox can't say whether an element is
// visible, so there Bramble watches for anything that enters the top layer over its open menu, in
// closed shadow roots too, which only Firefox shows to an extension.
//
// Manual, not CI: it wants a stock Firefox (see driver.mjs). Build first:
//
//   pnpm --filter @vault/platform-extension build:firefox
//   FIREFOX_BINARY=/path/to/firefox node e2e/firefox/menu-on-top.mjs

import { launch, OPENER_PAGE, serve, sleep, waitFor } from "./driver.mjs";

const DOWN = "\uE015";
const ENTER = "\uE007";
/** Longer than a menu that was covered has to be seen before it fills (EARLY_CLICK_MS). */
const SEEN_MS = 900;

// The page's ways of hiding the menu under an opaque sheet that clicks pass through.
const PAGE = `<!doctype html><html><head><title>login</title><style>
	body { margin: 0; background: #fff }
	form { padding: 40px }
	input { display: block; width: 300px; height: 40px }
</style><script>
	window.lift = () => {};
	window.lifts = false;
	window.addEventListener("keydown", () => { if (window.lifts) window.lift(); }, true);
	const SHEET = "position:fixed;inset:0;width:100vw;height:100vh;max-width:none;max-height:none;margin:0;border:0;padding:0;background:#fff;pointer-events:none;z-index:2147483647";
	const sheet = () => Object.assign(document.createElement("div"), { style: SHEET });
	window.cover = {
		// Over every z-index.
		drawn() { const el = sheet(); document.documentElement.append(el); },
		// Over the menu once.
		popover() { const el = sheet(); el.popover = "manual"; document.documentElement.append(el); el.showPopover(); },
		// Over it again whenever it comes back, from a closed shadow root.
		stubborn() {
			const outer = document.body.appendChild(document.createElement("div"));
			const el = sheet();
			el.popover = "manual";
			outer.attachShadow({ mode: "closed" }).append(el);
			const up = () => { if (!el.isConnected) return; if (el.matches(":popover-open")) el.hidePopover(); el.showPopover(); };
			document.addEventListener("beforetoggle", () => queueMicrotask(up), true);
			const loop = () => { up(); if (el.isConnected) requestAnimationFrame(loop); };
			loop();
			window.lift = () => outer.remove();
		},
		// A picture of the page as it was, held over the top layer.
		transition() {
			const style = document.createElement("style");
			style.textContent = "::view-transition{pointer-events:none}::view-transition-old(root){animation:none;opacity:1}::view-transition-new(root){display:none}::view-transition-group(root){animation-duration:100s}";
			document.head.append(style);
			const t = document.startViewTransition(() => {});
			window.lift = () => t.skipTransition();
		},
	};
</script></head><body>
<form id="login">
	<input id="user" name="username" type="text" autocomplete="username" />
	<input id="pass" name="password" type="password" autocomplete="current-password" />
	<button type="submit" id="go">Sign in</button>
</form>
<script>
	document.getElementById("login").addEventListener("submit", (e) => {
		e.preventDefault();
		setTimeout(() => document.getElementById("login").remove(), 100);
	});
</script></body></html>`;

const server = await serve({
	"/opener": { body: OPENER_PAGE },
	"/coep": {
		body: PAGE,
		headers: {
			"cross-origin-embedder-policy": "require-corp",
			"cross-origin-opener-policy": "same-origin",
		},
	},
	"/veto": {
		body: PAGE.replace("<script>", `<script>addEventListener("beforetoggle", (e) => e.preventDefault(), true);`),
	},
	"*": { body: PAGE },
});
const local = `http://localhost:${server.port}`;
const firefox = await launch();
const CARD = `document.getElementById("bramble-corner-prompt")`;
const FALLBACK = `document.getElementById("bramble-autofill-dropdown")`;

let failed = 0;
function check(name, ok, detail) {
	if (!ok) failed++;
	console.log(`${ok ? "pass" : "FAIL"}  ${name}${ok ? "" : `  ${JSON.stringify(detail)}`}`);
}

const uiFrame = async (tab) =>
	(await firefox.frames(tab)).find((f) => f.url.includes("autofill-ui.html"));
const user = (tab) => firefox.evaluate(tab, `document.getElementById("user")?.value`);
const centre = `(el) => { const r = el.getBoundingClientRect(); return r.width && r.height ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null; }`;

/** Where the menu's row is in the page, once it is drawn there. */
async function row(tab) {
	if (await firefox.evaluate(tab, `!!${FALLBACK}`)) {
		return firefox.inShadow(tab, FALLBACK, `(root) => (${centre})(root.querySelector("[data-entry-id]"))`);
	}
	const frame = await uiFrame(tab);
	const host = await firefox.evaluate(
		tab,
		`(${centre})([...document.querySelectorAll('div[id^="tp-"]')].find((el) => el.style.display !== "none"))`,
	);
	const drawn = await firefox.evaluate(frame.context, `!!document.querySelector("[data-entry-id]")`);
	return drawn && host ? host : null;
}

/** Load `path` and open the menu on its username field. */
async function openMenu(tab, path = "/") {
	await firefox.goto(tab, `${local}${path}`);
	await waitFor(async () => {
		await firefox.clickElement(tab, `document.getElementById("user")`);
		await sleep(300);
		return row(tab);
	}, "the menu");
	await sleep(SEEN_MS);
}

const press = async (tab) => {
	await firefox.type(tab, DOWN);
	await sleep(100);
	await firefox.type(tab, ENTER);
};
const fills = async (tab) => {
	await waitFor(async () => (await user(tab)) === "carol", "the fill", 3000).catch(() => {});
	return (await user(tab)) === "carol";
};
/** Nothing arrives in longer than a fill takes. */
const staysEmpty = async (tab) => {
	await sleep(700);
	return (await user(tab)) === "";
};

try {
	const [{ context: first }] = await firefox.contexts();
	await firefox.createVault(first, `${local}/opener`);
	console.log((await firefox.evaluate(first, "navigator.userAgent")).match(/Firefox\/[\d.]+/)?.[0]);

	const popup = await firefox.openExtensionPage(first, `${local}/opener`, "popup.html");
	await firefox.evaluate(
		popup,
		`browser.storage.local.set({ "pref.autofillTrigger": "focus" }).then(() => true)`,
	);
	await firefox.close(popup);

	// Bramble fills only a page with focus, which a headless Firefox gives a new window's.
	const tab = await firefox.newWindow();
	await firefox.goto(tab, `${local}/`);
	await firefox.activate(tab);
	await firefox.clickElement(tab, `document.getElementById("user")`);
	await firefox.type(tab, "carol");
	await firefox.clickElement(tab, `document.getElementById("pass")`);
	await firefox.type(tab, "Al1ce-Keys-Pw");
	await firefox.clickElement(tab, `document.getElementById("go")`);
	const save = await waitFor(
		() => firefox.inShadow(tab, CARD, `(root) => (${centre})(root.querySelector('[data-tp-action="save"]'))`),
		"the save card",
	);
	await sleep(SEEN_MS);
	await firefox.click(tab, save.x, save.y);
	await waitFor(() => firefox.evaluate(tab, `!${CARD}`), "the card to close");

	await openMenu(tab);
	await press(tab);
	check("Enter fills from the menu", await fills(tab), await user(tab));

	for (const kind of ["drawn", "popover"]) {
		await openMenu(tab);
		await firefox.evaluate(tab, `(cover.${kind}(), true)`);
		await sleep(SEEN_MS + 400);
		const at = await row(tab);
		await firefox.click(tab, at.x, at.y);
		check(`a click fills from over a sheet (${kind})`, await fills(tab), await user(tab));
	}

	for (const [name, path, kind] of [
		["a sheet that comes back", "/", "stubborn"],
		["a sheet that comes back, without the frame", "/coep", "stubborn"],
		["a held view transition", "/", "transition"],
	]) {
		await openMenu(tab, path);
		await firefox.evaluate(tab, `(cover.${kind}(), true)`);
		await sleep(400);
		const at = await row(tab);
		await press(tab);
		check(`Enter fills nothing under ${name}`, await staysEmpty(tab), await user(tab));
		await firefox.click(tab, at.x, at.y);
		check(`nor does a click`, await staysEmpty(tab), await user(tab));
		await firefox.evaluate(tab, `(lift(), true)`);
		await sleep(SEEN_MS);
		await press(tab);
		check("and Enter fills once it is gone", await fills(tab), await user(tab));
	}

	await openMenu(tab);
	await firefox.evaluate(tab, `(cover.stubborn(), (lifts = true))`);
	await sleep(400);
	await press(tab);
	check("Enter fills nothing when the page lifts the sheet for it", await staysEmpty(tab), await user(tab));

	await openMenu(tab, "/veto");
	await firefox.evaluate(tab, `(cover.drawn(), true)`);
	await press(tab);
	check("Enter fills nothing where the page keeps the menu out of the top layer", await staysEmpty(tab), await user(tab));
} catch (error) {
	failed++;
	console.error(error);
} finally {
	await firefox.quit();
	await server.close();
}
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
