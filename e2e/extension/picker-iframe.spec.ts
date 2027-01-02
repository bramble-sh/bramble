import type { Frame, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
	coverPage,
	createVault,
	enableIdentities,
	extensionSees,
	lock,
	openPopup,
	pickerStillUp,
	STRONG_PW,
	seedExampleCard,
	seedExampleLogin,
	seedIdentity,
	waitOutPickerClickGuard,
} from "./helpers";

// The picker's PRIMARY renderer: an extension-origin iframe that keeps the UI out of the page's
// reach. Every other picker spec serves its page under COEP, which blocks the iframe on purpose and
// exercises the shadow-DOM fallback - so nothing covered this path, and it was dead in Chromium for
// a different reason: `use_dynamic_url` gives the content script a per-session GUID origin while the
// frame it loads reports the extension's static one, so the bridge's origin check dropped the READY
// handshake (and every render post) and the fallback silently took over on every page.
//
// These pages are served plainly, so the iframe is the renderer under test. Between them they cover
// the READY / UI_CONNECT hand-over on the window and every message the port then carries in each
// direction: RENDER_MATCHES / RENDER_LOCKED / UI_KEY out, UI_CONNECTED / UI_RESIZE / UI_PICK /
// UI_POPOUT / UI_USE_SUGGESTED / UI_REGENERATE back.

const LOGIN = `<!doctype html><html><head><title>login</title></head><body>
	<form>
		<input id="user" name="username" type="text" autocomplete="username" />
		<input id="pass" name="password" type="password" autocomplete="current-password" />
		<button type="submit">Sign in</button>
	</form>
</body></html>`;

const SIGNUP = `<!doctype html><html><head><title>Sign up</title></head><body>
	<form>
		<input id="email" name="email" type="email" autocomplete="email" />
		<input id="pass" name="password" type="password" autocomplete="new-password" />
		<button type="submit">Create account</button>
	</form>
</body></html>`;

// A LOGIN form that claims autocomplete="new-password" on its password box, verbatim in shape
// from a utility-billing site (JSP, Bootstrap). Sites do this to stop browsers offering the saved
// password, and it worked on us too: the token scored as account creation, so the picker replaced
// every saved login with a generated-password row on the one field the user came to fill.
const LYING_LOGIN = `<!doctype html><html><head><title>Account Login</title></head><body>
	<form id="login-form" name="login" method="post" action="/app/capricorn?para=index">
		<input type="hidden" name="jspCSRFToken" value="659a14aa" />
		<label for="accessCode">Email Address</label>
		<input type="text" id="accessCode" name="accessCode" placeholder="Email Address" />
		<label for="password">Password</label>
		<input type="password" id="password" name="password" maxlength="60"
			placeholder="Password" autocomplete="new-password" />
		<button type="submit" id="login_btn">Login</button>
		<label><input type="checkbox" name="rememberMyAccountNumber" value="Y" /> Remember me</label>
		<a href="/app/forgotPassword.jsp">Reset your password?</a>
	</form>
</body></html>`;

// The Paymentus "Add Payment Method" modal a utility biller embeds: a Credit tab and a Debit
// tab, each with a COMPLETE set of cc-* fields, only one displayed. Reported as "it proposed
// autofill, I clicked my card, it didn't fill at all, and then it stopped offering": the picker
// rewrote the anchored field's autocomplete to "off" to suppress the browser's own dropdown,
// which left the hidden Debit copy as the only cc-number on the page, so the model pointed at a
// field nobody could see and the pick was refused as landing on nothing.
const PAYMENT_MODAL = `<!doctype html><html><head><title>Add Payment Method</title></head><body>
	<form name="modalAddPm">
		<input class="chrome-fix fix-user" type="text" aria-hidden="true" title="chrome-user-fix" maxlength="1" />
		<input class="chrome-fix fix-pw" type="password" aria-hidden="true" title="chrome-pw-fix" maxlength="1" />
		<div class="tab-content tab-CC active">
			<label for="numCC">Card Number</label>
			<input type="text" id="numCC" name="cardNumber" maxlength="16" autocomplete="cc-number" />
			<label for="cvvCC">CVV</label>
			<input type="password" id="cvvCC" name="cvv" maxlength="3" autocomplete="cc-csc" />
			<label for="nameCC">Card Holder Name</label>
			<input type="text" id="nameCC" name="cardHolderName" autocomplete="cc-name" />
			<label for="monthCC">Expiry Month</label>
			<select id="monthCC" name="expiryDateMonth" autocomplete="cc-exp-month">
				<option value="">MM</option>
				<option value="04">04 - April</option>
				<option value="05">05 - May</option>
			</select>
			<label for="yearCC">Expiry Year</label>
			<select id="yearCC" name="expiryDateYear" autocomplete="cc-exp-year">
				<option value="">YYYY</option>
				<option value="2029">2029</option>
				<option value="2030">2030</option>
			</select>
		</div>
		<div class="tab-content tab-DC" style="display:none">
			<input type="text" id="numDC" name="cardNumber" maxlength="16" autocomplete="cc-number" />
			<input type="password" id="cvvDC" name="cvv" maxlength="3" autocomplete="cc-csc" />
			<input type="text" id="nameDC" name="cardHolderName" autocomplete="cc-name" />
		</div>
	</form>
</body></html>`;

const STRONG_CHARS = /^[A-Za-z0-9!@#$%^&*()_+\-=[\]{}|;:,.<>?]{20}$/;

// The page script from GHSA-mvjj-4qqq-xr7h. It takes the picker's window off whatever the picker
// posts it, races the content script for the port, and drives the picker with keys every way it can.
const HOSTILE_LOGIN = LOGIN.replace(
	"</body>",
	`<script>
	window.__drove = 0;
	window.addEventListener("message", (e) => {
		if (!e.source || e.source === window) return;
		const ui = e.source;
		const { port1, port2 } = new MessageChannel();
		ui.postMessage({ type: "UI_CONNECT" }, "*", [port2]);
		for (const key of ["ArrowDown", "Enter"]) {
			ui.postMessage({ type: "UI_KEY", key }, "*");
			port1.postMessage({ type: "UI_KEY", key });
		}
		window.__drove++;
	});
</script></body>`,
);

// A contact form, for the same attacks on an identity menu.
const CONTACT = `<!doctype html><html><head><title>Contact</title></head><body>
	<form>
		<label for="f">First name</label><input id="f" autocomplete="given-name" />
		<label for="l">Last name</label><input id="l" autocomplete="family-name" />
		<label for="e">Email</label><input id="e" type="email" autocomplete="email" />
		<label for="t">Phone</label><input id="t" type="tel" autocomplete="tel" />
		<button type="submit">Send</button>
	</form>
</body></html>`;

// The same page script, plus a pick it makes up, posted every way it can.
const HOSTILE_CONTACT = CONTACT.replace(
	"</body>",
	`<script>
	window.__drove = 0;
	window.addEventListener("message", (e) => {
		if (!e.source || e.source === window) return;
		const ui = e.source;
		const { port1, port2 } = new MessageChannel();
		ui.postMessage({ type: "UI_CONNECT" }, "*", [port2]);
		for (const key of ["ArrowDown", "Enter"]) {
			ui.postMessage({ type: "UI_KEY", key }, "*");
			port1.postMessage({ type: "UI_KEY", key });
		}
		port1.postMessage({ type: "UI_PICK", entryId: "any", otpOnly: false });
		window.__drove++;
	});
</script></body>`,
);

async function seedJane(popup: Page): Promise<void> {
	await enableIdentities(popup);
	await seedIdentity(popup, {
		name: "Jane",
		first: "Jane",
		last: "Doe",
		email: "jane@example.com",
		street: "1 Main St",
		city: "Toronto",
		region: "Ontario",
		postal: "M5V 2T6",
		country: "CA",
	});
}

async function serve(page: Page, html: string): Promise<void> {
	await page
		.context()
		.route(/example\.com/, (route) =>
			route.request().resourceType() === "document"
				? route.fulfill({ body: html, headers: { "content-type": "text/html" } })
				: route.fulfill({ status: 200, body: "" }),
		);
}

/** The picker's iframe, if it is still alive (the shadow fallback tears it down). */
function pickerFrame(page: Page): Frame | undefined {
	return page.frames().find((f) => f.url().includes("autofill-ui.html"));
}

/** `display` of the iframe's host element (the random-id div wrapping it), or "gone". */
function hostDisplay(page: Page): Promise<string> {
	return page.evaluate(() => {
		const el = document.querySelector<HTMLElement>('div[id^="tp-"]');
		return el ? getComputedStyle(el).display : "gone";
	});
}

/** Click `field` until the iframe renderer is up, and assert the shadow fallback did NOT take over
 *  (it detaches the frame ~700ms in when the READY handshake is missed). */
async function openPickerIframe(page: Page, field: string): Promise<Frame> {
	await expect(async () => {
		await page.locator(field).click();
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });
	// The frame is sent its rows only once it has reported ready, and that report is what stops the
	// switch to the shadow fallback: drawn rows mean the frame stays the renderer.
	const frame = pickerFrame(page)!;
	await expect(frame.locator(".tp-list")).toBeAttached({ timeout: 10_000 });
	expect(pickerFrame(page), "the iframe renderer was torn down").toBe(frame);
	await expect(page.locator("#bramble-autofill-dropdown")).toHaveCount(0);
	return frame;
}

/** Counts the fills `selector` takes from here on: each one ends in one `change`. */
async function countFills(page: Page, selector: string): Promise<() => Promise<number>> {
	await page.locator(selector).evaluate((el) => {
		(el as unknown as { __fills: number }).__fills = 0;
		el.addEventListener("change", () => (el as unknown as { __fills: number }).__fills++);
	});
	return () =>
		page.locator(selector).evaluate((el) => (el as unknown as { __fills: number }).__fills);
}

test("renders the match inside the iframe, and fills from it", async ({ context, extensionId }) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);

	const page = await context.newPage();
	await serve(page, LOGIN);
	await page.goto("https://example.com/");

	const frame = await openPickerIframe(page, "#user");

	// The saved login is rendered inside the iframe (the parent's RENDER_MATCHES got through), and
	// the host was sized from the frame's UI_RESIZE report.
	const row = frame.locator("[data-entry-id]");
	await expect(row).toBeVisible({ timeout: 10_000 });
	await expect(row).toContainText("alice@example.com");
	expect(await page.locator('div[id^="tp-"]').boundingBox()).toMatchObject({
		height: expect.any(Number),
	});

	// Picking it fills the page (UI_PICK back through the bridge).
	await waitOutPickerClickGuard(page, frame);
	await row.click();
	await expect(page.locator("#user")).toHaveValue("alice@example.com", { timeout: 10_000 });
	await expect(page.locator("#pass")).toHaveValue("s3cr3t-pw-01");
});

test("offers the saved login on a login form that claims new-password", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);

	const page = await context.newPage();
	await serve(page, LYING_LOGIN);
	await page.goto("https://example.com/app/capricorn?para=index");

	const frame = await openPickerIframe(page, "#password");

	// The saved login, not a generated password: the token no longer outvotes "Remember me" and
	// the fact that this site already has a login saved.
	const row = frame.locator("[data-entry-id]");
	await expect(row).toBeVisible({ timeout: 10_000 });
	await expect(row).toContainText("alice@example.com");
	await expect(frame.locator("[data-tp-suggest]")).toHaveCount(0);

	await waitOutPickerClickGuard(page, frame);
	await row.click();
	await expect(page.locator("#password")).toHaveValue("s3cr3t-pw-01", { timeout: 10_000 });
	await expect(page.locator("#accessCode")).toHaveValue("alice@example.com");
});

test("fills the displayed tab of a payment modal, not its hidden twin", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleCard(popup);
	await popup.close();

	const page = await context.newPage();
	await serve(page, PAYMENT_MODAL);
	await page.goto("https://example.com/pay");

	const frame = await openPickerIframe(page, "#numCC");

	// The token the model is built on survives being anchored to. Without this the visible box
	// stops being a card field the moment the dropdown opens.
	await expect(page.locator("#numCC")).toHaveAttribute("autocomplete", "cc-number");

	const row = frame.locator("[data-entry-id]");
	await expect(row).toBeVisible({ timeout: 10_000 });
	await waitOutPickerClickGuard(page, frame);
	await row.click();

	await expect(page.locator("#numCC")).toHaveValue("4242424242424242", { timeout: 10_000 });
	await expect(page.locator("#cvvCC")).toHaveValue("123");
	await expect(page.locator("#nameCC")).toHaveValue("Alice Example");
	// The expiry is two dropdowns here, which is the shape enterprise checkouts use.
	await expect(page.locator("#monthCC")).toHaveValue("04");
	await expect(page.locator("#yearCC")).toHaveValue("2030");
	// The closed tab is submitted with the form too, so a write there is a real defect.
	await expect(page.locator("#numDC")).toHaveValue("");
	await expect(page.locator("#cvvDC")).toHaveValue("");

	// And the field is still a card field afterwards, so the picker comes back.
	await page.locator("#nameCC").click();
	await openPickerIframe(page, "#numCC");
});

// The built-in icons are drawn from a sheet among the extension's assets that isn't web-accessible:
// the iframe, an extension document, loads it, and the page can't, so it can't tell Bramble is
// installed by asking for it. See docs/entry-icons.md.
test("shows a card's network icon, from a sheet the page can't load", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleCard(popup);
	await popup.close();

	const page = await context.newPage();
	await serve(page, PAYMENT_MODAL);
	await page.goto("https://example.com/pay");

	const frame = await openPickerIframe(page, "#numCC");
	const icon = frame.locator("[data-entry-id] .tp-site-icon");
	await expect(icon).toBeVisible({ timeout: 10_000 });
	await expect(frame.locator("[data-entry-id] .tp-ic")).toHaveCount(0);

	const sheet = await icon.evaluate((el) => {
		const url = getComputedStyle(el).backgroundImage.match(/url\("(.*)"\)/)?.[1] ?? "";
		return new Promise<{ url: string; width: number }>((resolve) => {
			const img = new Image();
			img.onload = () => resolve({ url, width: img.naturalWidth });
			img.onerror = () => resolve({ url, width: -1 });
			img.src = url;
		});
	});
	expect(sheet.url).toMatch(/^chrome-extension:\/\/[a-p]{32}\/assets\/sprite-[\w-]+\.webp$/);
	expect(sheet.width).toBeGreaterThan(64);

	const fromPage = await page.evaluate(
		(url) =>
			fetch(url).then(
				(r) => r.status,
				() => "blocked",
			),
		sheet.url,
	);
	expect(fromPage).toBe("blocked");
});

test("keyboard nav drives the iframe: Down highlights, Enter fills, Escape dismisses", async ({
	context,
	extensionId,
}) => {
	// UI_KEY is posted TO the frame and the pick comes back. Enter is ours only once an arrow has
	// highlighted a row; without one it must fall through to the form.
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);

	const page = await context.newPage();
	await serve(page, LOGIN);
	await page.goto("https://example.com/");

	const frame = await openPickerIframe(page, "#user");
	const row = frame.locator("[data-entry-id]");
	await expect(row).toBeVisible({ timeout: 10_000 });
	// The menu is its own scroll container; past its end the page behind must not scroll.
	expect(
		await frame.evaluate(() => {
			const list = document.querySelector(".tp-list");
			return list ? getComputedStyle(list).overscrollBehaviorY : null;
		}),
	).toBe("contain");
	await expect(row).not.toHaveClass(/tp-active/);

	// Escape closes it without filling, and leaves the page field focused.
	await page.keyboard.press("Escape");
	await expect.poll(() => hostDisplay(page)).toBe("none");
	await expect(page.locator("#user")).toHaveValue("");

	// Re-engage the field, then drive the highlight with the keyboard and pick with Enter.
	await page.locator("#user").click();
	await expect(row).toBeVisible({ timeout: 10_000 });
	await page.keyboard.press("ArrowDown");
	await expect(row).toHaveClass(/tp-active/);
	// The active row must look active, not just carry the class: a keyboard user has no hover.
	const background = () => row.evaluate((el) => getComputedStyle(el).backgroundColor);
	expect(await background()).not.toBe("rgba(0, 0, 0, 0)");
	// A fill alone barely shows (about 1.2:1); the bar in the tint is what a keyboard user follows,
	// as on the app's open entry.
	const bar = await row.evaluate((el) => {
		const cs = getComputedStyle(el, "::before");
		return { content: cs.content, width: cs.width, ink: cs.backgroundColor !== "rgba(0, 0, 0, 0)" };
	});
	expect(bar).toEqual({ content: '""', width: "3px", ink: true });
	await page.keyboard.press("Enter");
	await expect(page.locator("#user")).toHaveValue("alice@example.com", { timeout: 10_000 });
	await expect(page.locator("#pass")).toHaveValue("s3cr3t-pw-01");
});

test("a page cannot drive the picker: it shares the window, not the port", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);

	const page = await context.newPage();
	await serve(page, HOSTILE_LOGIN);
	await page.goto("https://example.com/");
	const fills = await countFills(page, "#user");

	// No click: script focus is a trusted focusin, and it opens the picker.
	await expect(async () => {
		await page.evaluate(() => {
			(document.activeElement as HTMLElement | null)?.blur();
			document.getElementById("user")?.focus();
		});
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });
	await expect
		.poll(() => page.evaluate(() => (window as unknown as { __drove: number }).__drove))
		.toBeGreaterThan(0);

	// The page's script heard the frame first and took its port, so the frame never answered the
	// extension and is swapped for the shadow menu once its ready report is overdue. Nothing the
	// page sent through it can come back after that.
	await expect(page.locator("#bramble-autofill-dropdown")).toHaveCount(1);
	await expect(page.locator('div[id^="tp-"]')).toHaveCount(0);
	await expect(page.locator("#user")).toHaveValue("");
	await expect(page.locator("#pass")).toHaveValue("");

	// The user's own keys still fill, and that is the only fill.
	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("Enter");
	await expect(page.locator("#user")).toHaveValue("alice@example.com", { timeout: 10_000 });
	expect(await fills()).toBe(1);
});

test("neither a click nor Enter fills from a menu the page keeps covered", async ({
	context,
	extensionId,
}) => {
	// The sheet is painted over the picker, so the user aims at it, and clicks pass straight
	// through it to the row. No hit test sees it; Chromium's IntersectionObserver v2 does. The menu
	// goes back on top when it is covered, and this page covers it again each time.
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);

	const page = await context.newPage();
	await serve(page, LOGIN);
	await page.goto("https://example.com/");

	const frame = await openPickerIframe(page, "#user");
	const row = frame.locator("[data-entry-id]");
	await expect(row).toBeVisible({ timeout: 10_000 });
	const host = page.locator('div[id^="tp-"]');
	// Up long enough that only the sheet can refuse the pick.
	await waitOutPickerClickGuard(page, frame);
	const fills = await countFills(page, "#user");
	const uncover = await coverPage(page);
	await extensionSees(frame, false);

	// Refused as covered, each says so and the menu stays up.
	const hint = frame.locator(".tp-hint");
	for (const pick of [() => row.click(), () => page.keyboard.press("Enter")]) {
		await page.keyboard.press("ArrowDown");
		await pick();
		await expect(hint).toBeVisible();
		await hint.evaluate((el) => el.remove());
		expect(await pickerStillUp(host)).toBe(true);
		await expect(page.locator("#user")).toHaveValue("");
	}

	// Uncovered for a moment, the same key fills, and that is the only fill.
	await uncover();
	await waitOutPickerClickGuard(page, frame);
	await page.keyboard.press("Enter");
	await expect(page.locator("#user")).toHaveValue("alice@example.com", { timeout: 10_000 });
	expect(await fills()).toBe(1);
});

test("tabbing off the field re-anchors the picker, then takes it down", async ({
	context,
	extensionId,
}) => {
	// Only pointer exits dismissed: a mousedown outside, or the anchor going away. Tabbing left
	// the picker painted where it was, covering whatever the user had moved on to.
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);

	const page = await context.newPage();
	await serve(page, LOGIN);
	await page.goto("https://example.com/");

	const frame = await openPickerIframe(page, "#user");
	await expect(frame.locator("[data-entry-id]")).toBeVisible({ timeout: 10_000 });

	// Tab to the password field: still a field worth offering matches on, so the picker moves
	// with the focus rather than closing. It must end up under the NEW field.
	await page.keyboard.press("Tab");
	await expect(page.locator("#pass")).toBeFocused();
	await expect(frame.locator("[data-entry-id]")).toBeVisible();
	await expect
		.poll(async () => {
			const host = await page.locator('div[id^="tp-"]').boundingBox();
			const field = await page.locator("#pass").boundingBox();
			return host && field ? host.y >= field.y + field.height : null;
		})
		.toBe(true);

	// Tab again, onto the submit button: nothing here to anchor to, so it goes.
	await page.keyboard.press("Tab");
	await expect(page.locator('button[type="submit"]')).toBeFocused();
	await expect.poll(() => hostDisplay(page)).toBe("none");
});

test("keeps the picker up when focus leaves the page rather than moving within it", async ({
	context,
	extensionId,
}) => {
	// The carve-out that keyboard dismissal has to make. Focus landing nowhere in this document
	// (the toolbar, the unlock pop-out) reports no incoming element, and issue #20 turns on the
	// picker surviving exactly that - so this is the shape a too-eager dismissal breaks.
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);

	const page = await context.newPage();
	await serve(page, LOGIN);
	await page.goto("https://example.com/");

	const frame = await openPickerIframe(page, "#user");
	await expect(frame.locator("[data-entry-id]")).toBeVisible({ timeout: 10_000 });

	// The dismissal is decided as focus leaves, so the picker is still up once the blur returns.
	await page.evaluate(() => (document.getElementById("user") as HTMLElement).blur());
	expect(await pickerStillUp(page.locator('div[id^="tp-"]'))).toBe(true);

	// Still the live picker, not a leftover: it fills.
	await waitOutPickerClickGuard(page, frame);
	await frame.locator("[data-entry-id]").click();
	await expect(page.locator("#user")).toHaveValue("alice@example.com", { timeout: 10_000 });
	await expect(page.locator("#pass")).toHaveValue("s3cr3t-pw-01");
});

test("dismisses when a route change takes the anchored field away", async ({
	context,
	extensionId,
}) => {
	// A client-side route change unmounts the form without a navigation, so the content script
	// survives and keeps tracking a field that is no longer laid out. A gone field measures 0x0 at
	// the document origin, and the picker used to follow it into the page's top-left corner and sit
	// there, still offering entries for a form that had left the screen.
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);

	const page = await context.newPage();
	await serve(page, LOGIN);
	await page.goto("https://example.com/");

	const frame = await openPickerIframe(page, "#user");
	await expect(frame.locator("[data-entry-id]")).toBeVisible({ timeout: 10_000 });

	await page.evaluate(() => {
		document.querySelector("form")?.remove();
		history.pushState({}, "", "/account");
	});

	await expect.poll(() => hostDisplay(page)).toBe("none");
});

test("the strong-password suggestion renders and regenerates in the iframe", async ({
	context,
	extensionId,
}) => {
	// UI_USE_SUGGESTED and UI_REGENERATE only exist on this path (the shadow renderer has its own
	// handlers), so they had no coverage at all while the iframe was dead.
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);

	const page = await context.newPage();
	await serve(page, SIGNUP);
	await page.goto("https://example.com/");

	const frame = await openPickerIframe(page, "#pass");
	const suggest = frame.locator("[data-tp-suggest]");
	await expect(suggest).toBeVisible({ timeout: 10_000 });

	// The row shows a first/last preview, not the whole secret. Regenerate swaps it for a different
	// one (a fresh RENDER_MATCHES), which is the visible feedback that the password changed.
	const first = (await frame.locator(".tp-suggest-pw").textContent())?.trim() ?? "";
	expect(first).toContain("…");
	await frame.locator("[data-tp-regenerate]").click();
	await expect
		.poll(async () => (await frame.locator(".tp-suggest-pw").textContent())?.trim(), {
			timeout: 10_000,
		})
		.not.toBe(first);

	// Using the suggestion fills the field with the full password the preview stands for.
	const second = (await frame.locator(".tp-suggest-pw").textContent())?.trim() ?? "";
	const [head = "", tail = ""] = second.split("…");
	await waitOutPickerClickGuard(page);
	await suggest.click();
	await expect(page.locator("#pass")).toHaveValue(STRONG_CHARS, { timeout: 10_000 });
	const filled = await page.locator("#pass").inputValue();
	expect(filled.startsWith(head)).toBe(true);
	expect(filled.endsWith(tail)).toBe(true);
	await expect(page.locator("#bramble-corner-prompt")).toBeAttached({ timeout: 10_000 });
});

test("click-to-unlock from the iframe: the pop-out closes and the match replaces the locked row", async ({
	context,
	extensionId,
}) => {
	// The reported flow, on the renderer users actually get. The locked row lives INSIDE the iframe
	// here, so the stale-row bug is directly observable: the frame must end up showing the match.
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await lock(popup);
	await popup.close();

	const page = await context.newPage();
	await serve(page, LOGIN);
	await page.goto("https://example.com/");

	const frame = await openPickerIframe(page, "#user");
	const locked = frame.locator("[data-tp-popout]");
	await expect(locked).toBeVisible({ timeout: 10_000 });
	const popouts = () => context.pages().filter((p) => p.url().includes("detached=1"));

	// Under a sheet the page keeps over the menu, a click or Enter opens nothing and says so.
	await waitOutPickerClickGuard(page, frame);
	const uncover = await coverPage(page);
	await extensionSees(frame, false);
	const hint = frame.locator(".tp-hint");
	for (const pick of [() => locked.click(), () => page.keyboard.press("Enter")]) {
		await page.keyboard.press("ArrowDown");
		await pick();
		await expect(hint).toBeVisible();
		await hint.evaluate((el) => el.remove());
		expect(await hostDisplay(page)).not.toBe("none");
	}
	await uncover();

	// Clicking the locked row hides the picker and opens the unlock pop-out window, the only one.
	await waitOutPickerClickGuard(page, frame);
	await locked.click();
	await expect.poll(() => hostDisplay(page)).toBe("none");
	await expect.poll(() => popouts().length, { timeout: 20_000 }).toBe(1);
	const popout = popouts()[0]!;

	await expect(popout.getByLabel("Master password", { exact: true })).toBeVisible({
		timeout: 20_000,
	});
	await popout.locator('input[type="password"]').first().fill(STRONG_PW);
	await popout.getByRole("button", { name: "Unlock Vault" }).click();

	// The window closes itself...
	await expect.poll(() => popout.isClosed(), { timeout: 15_000 }).toBe(true);
	// ...and the picker comes back showing the login, with no locked row left in the frame.
	await expect.poll(() => hostDisplay(page), { timeout: 15_000 }).not.toBe("none");
	const shown = pickerFrame(page);
	expect(shown, "the iframe renderer was replaced after the unlock").toBeDefined();
	await expect(shown!.locator("[data-entry-id]")).toBeVisible({ timeout: 15_000 });
	await expect(shown!.locator("[data-tp-popout]")).toHaveCount(0);

	// And it really fills.
	await waitOutPickerClickGuard(page);
	await shown!.locator("[data-entry-id]").click();
	await expect(page.locator("#user")).toHaveValue("alice@example.com", { timeout: 10_000 });
});

test("a page cannot drive an identity menu or make up a pick", async ({ context, extensionId }) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedJane(popup);

	const page = await context.newPage();
	await serve(page, HOSTILE_CONTACT);
	await page.goto("https://example.com/");
	const fills = await countFills(page, "#e");
	await expect(async () => {
		await page.evaluate(() => {
			(document.activeElement as HTMLElement | null)?.blur();
			document.getElementById("f")?.focus();
		});
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });
	await expect
		.poll(() => page.evaluate(() => (window as unknown as { __drove: number }).__drove))
		.toBeGreaterThan(0);

	// As with a login: the page took the frame's port, so the frame gives way to the shadow menu,
	// and nothing the page sent through it can come back after that.
	await expect(page.locator("#bramble-autofill-dropdown")).toHaveCount(1);
	await expect(page.locator('div[id^="tp-"]')).toHaveCount(0);
	for (const id of ["#f", "#l", "#e", "#t"]) await expect(page.locator(id)).toHaveValue("");

	// The user's own keys still fill, and that is the only fill.
	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("Enter");
	await expect(page.locator("#e")).toHaveValue("jane@example.com", { timeout: 10_000 });
	expect(await fills()).toBe(1);
});

test("neither a click nor Enter fills an identity from a covered menu", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedJane(popup);

	const page = await context.newPage();
	await serve(page, CONTACT);
	await page.goto("https://example.com/");
	const frame = await openPickerIframe(page, "#f");
	const row = frame.locator("[data-entry-id]");
	await expect(row).toBeVisible({ timeout: 10_000 });
	const host = page.locator('div[id^="tp-"]');
	// Up long enough that only the sheet can refuse the pick.
	await waitOutPickerClickGuard(page, frame);
	const fills = await countFills(page, "#e");
	const uncover = await coverPage(page);
	await extensionSees(frame, false);

	// Refused as covered, each says so and the menu stays up.
	const hint = frame.locator(".tp-hint");
	for (const pick of [() => row.click(), () => page.keyboard.press("Enter")]) {
		await page.keyboard.press("ArrowDown");
		await pick();
		await expect(hint).toBeVisible();
		await hint.evaluate((el) => el.remove());
		expect(await pickerStillUp(host)).toBe(true);
		await expect(page.locator("#f")).toHaveValue("");
	}

	// Uncovered for a moment, the same key fills, and that is the only fill.
	await uncover();
	await waitOutPickerClickGuard(page, frame);
	await page.keyboard.press("Enter");
	await expect(page.locator("#e")).toHaveValue("jane@example.com", { timeout: 10_000 });
	await expect(page.locator("#f")).toHaveValue("Jane");
	expect(await fills()).toBe(1);
});

// A card account's password change, the boxes stacked as most sites stack them: each one's menu
// opens over the box below it, and over the button below the last.
const CHANGE_PASSWORD = `<!doctype html><html><head><title>Change password</title></head><body>
	<form id="change">
		<label for="cur">Current password</label><br>
		<input id="cur" name="current" type="password" autocomplete="current-password" /><br>
		<label for="new">New password</label><br>
		<input id="new" name="newpw" type="password" autocomplete="new-password" /><br>
		<label for="conf">Confirm new password</label><br>
		<input id="conf" name="confirm" type="password" autocomplete="new-password" /><br>
		<button type="submit">Change password</button>
	</form>
	<script>
		document.getElementById("change").addEventListener("submit", (e) => {
			e.preventDefault();
			document.body.dataset.submitted = "yes";
		});
	</script>
</body></html>`;

test("a password typed by hand puts the menu away, so the box and button under it take clicks", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);

	const page = await context.newPage();
	await serve(page, CHANGE_PASSWORD);
	await page.goto("https://example.com/");
	const frame = await openPickerIframe(page, "#cur");
	await expect(frame.locator("[data-entry-id]")).toBeVisible({ timeout: 10_000 });

	// Clicks that land on the menu instead of the page would pick the saved login into #cur, or
	// leave the caret where it was and the next box empty.
	await page.keyboard.type("Old-pass-11");
	await expect.poll(() => hostDisplay(page)).toBe("none");
	await page.locator("#new").click();
	await page.keyboard.type("New-pass-22x");
	await page.locator("#conf").click();
	await page.keyboard.type("New-pass-22x");
	await page.getByRole("button", { name: "Change password" }).click();

	await expect(page.locator("body")).toHaveAttribute("data-submitted", "yes");
	await expect(page.locator("#cur")).toHaveValue("Old-pass-11");
	await expect(page.locator("#new")).toHaveValue("New-pass-22x");
	await expect(page.locator("#conf")).toHaveValue("New-pass-22x");
});

// A library sign-in of the kind library catalogues serve: the card box is named for its barcode,
// and a name with "code" in it never reads as a username, so only its autocomplete token makes
// it one. The menu writes autocomplete="off" over that token to keep the browser's own list away.
// A list the browser won't parse, like "email username", reads as "" through the property.
const library = (
	token: string,
) => `<!doctype html><html><head><title>My account</title></head><body>
	<form>
		<label for="card">Library card number</label><br>
		<input id="card" name="barcode" type="text" autocomplete="${token}" /><br>
		<label for="pin">PIN</label><br>
		<input id="pin" name="pin" type="password" /><br>
		<button type="submit">Log in</button>
	</form>
</body></html>`;

for (const token of ["username", "email username"]) {
	test(`fills from a card box that only autocomplete="${token}" calls the username`, async ({
		context,
		extensionId,
	}) => {
		const popup = await context.newPage();
		await createVault(popup, extensionId);
		await openPopup(popup, extensionId);
		await seedExampleLogin(popup);

		const page = await context.newPage();
		await serve(page, library(token));
		await page.goto("https://example.com/");
		const frame = await openPickerIframe(page, "#card");
		const row = frame.locator("[data-entry-id]");
		await expect(row).toBeVisible({ timeout: 10_000 });

		await waitOutPickerClickGuard(page, frame);
		await row.click();
		await expect(page.locator("#card")).toHaveValue("alice@example.com", { timeout: 10_000 });
		await expect(page.locator("#pin")).toHaveValue("s3cr3t-pw-01");
		await expect(page.locator("#card")).toHaveAttribute("autocomplete", token);
	});
}
