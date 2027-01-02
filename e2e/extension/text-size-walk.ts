import { expect, type Page } from "@playwright/test";
import { addLogin, entryRow, lock, unlock } from "./helpers";

// Text size (docs/display-accessibility.md): text grows and the layout reflows around it. At every
// size the app must not scroll sideways or past its own end, must keep every control on screen (bar
// the tab strips, which scroll), must not squeeze a box smaller than what it holds, and above the
// default size must show entry names in full. Shared by the popup's spec, the phone's
// (e2e/sync/text-size-phone.spec.ts) and the Android device's (e2e/android/text-size.spec.ts),
// which render the same screens.

const LONG = "Royal Bank of Canada online banking";
const SIZES = [1, 2, 3.1];

/** Switch the size the way another window of the app would, which the page follows at once. */
/** The root font size at the default text size: Bramble's text is 14% larger than the web's 16px. */
export const BASE_FONT_PX = 16 * 1.14;

/** The root font size at a text size, as the browser reports it. */
export const rootFontAt = (size: number) => `${Number((BASE_FONT_PX * size).toFixed(3))}px`;

export async function setTextSize(page: Page, size: number | "system") {
	await page.evaluate((s) => {
		if (s === "system") localStorage.removeItem("vault-text-size");
		else localStorage.setItem("vault-text-size", String(s));
		window.dispatchEvent(new StorageEvent("storage", { key: "vault-text-size" }));
	}, size);
	if (size !== "system") {
		await expect
			.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).fontSize))
			.toBe(rootFontAt(size));
	}
}

/** What is wrong with the screen showing now: sideways scrolling, blank page below the app, controls
 * off the side, and (above the default size) the long name cut off. */
export function layoutProblems(page: Page, namesInFull: boolean): Promise<string[]> {
	return page.evaluate(
		([long, namesInFull]) => {
			const width = document.documentElement.clientWidth;
			const problems: string[] = [];
			const overflow = document.documentElement.scrollWidth - width;
			if (overflow > 1) problems.push(`the page scrolls sideways by ${overflow}px`);
			// The page ends with the window, or with the app where that is longer (setup). Hidden text
			// (sr-only is absolute) that its scrolling area doesn't hold makes it go on below them.
			const end = Math.max(window.innerHeight, document.getElementById("root")?.offsetHeight ?? 0);
			const blank = document.documentElement.scrollHeight - end;
			if (blank > 1) problems.push(`${blank}px of blank page below the app`);
			const shown = (el: Element) => {
				const r = el.getBoundingClientRect();
				return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
			};
			// The settings tabs and the type chips scroll sideways by design.
			const inStrip = (el: Element) => {
				for (let p = el.parentElement; p; p = p.parentElement) {
					if (getComputedStyle(p).touchAction === "pan-x") return true;
				}
				return false;
			};
			const name = (el: Element) =>
				(el.getAttribute("aria-label") || el.textContent || el.tagName).trim().slice(0, 40);
			for (const el of document.querySelectorAll(
				"button, a[href], input, select, textarea, [role=switch]",
			)) {
				if (!shown(el) || inStrip(el)) continue;
				const r = el.getBoundingClientRect();
				if (r.right > width + 1 || r.left < -1) {
					problems.push(`off screen: ${name(el)} (${Math.round(r.left)}..${Math.round(r.right)})`);
				}
			}
			// A bordered box squeezed below what it holds, so a child spills out past its border.
			// Children rather than text: a line set solid (leading-none) overflows its line box
			// without anything showing outside.
			for (const el of document.querySelectorAll("body *")) {
				const style = getComputedStyle(el);
				const top = Number.parseFloat(style.borderTopWidth);
				const bottom = Number.parseFloat(style.borderBottomWidth);
				if (style.overflowY !== "visible" || !(top > 0 && bottom > 0) || !shown(el)) continue;
				const box = el.getBoundingClientRect();
				for (const child of el.children) {
					const position = getComputedStyle(child).position;
					if (position === "absolute" || position === "fixed" || !shown(child)) continue;
					const r = child.getBoundingClientRect();
					const spill = Math.max(box.top + top - r.top, r.bottom - (box.bottom - bottom));
					if (spill > 1) {
						problems.push(`squeezed: ${name(el)} (${Math.round(spill)}px out)`);
						break;
					}
				}
			}
			if (namesInFull) {
				const vault = document.querySelector('[data-testid="active-vault-label"]');
				if (vault && shown(vault) && vault.scrollWidth > vault.clientWidth + 1) {
					problems.push("cut off: the vault's name");
				}
				for (const el of document.querySelectorAll("body *")) {
					if (el.children.length > 0 || el.textContent?.trim() !== long || !shown(el)) continue;
					if (el.scrollWidth > el.clientWidth + 1) problems.push(`cut off: ${long}`);
				}
			}
			return problems;
		},
		[LONG, namesInFull] as const,
	);
}

/** Check the screen showing at every size, then go back to the default. */
async function checkAtEverySize(page: Page, screen: string, found: string[]) {
	for (const size of SIZES) {
		await setTextSize(page, size);
		for (const problem of await layoutProblems(page, size > 1)) {
			found.push(`${screen} at ${Math.round(size * 100)}%: ${problem}`);
		}
	}
	await setTextSize(page, 1);
}

/**
 * Walk an unlocked vault's screens at every size: the list, an entry, its edit form, each new-entry
 * form, the generator, every Settings tab and the unlock screen. Returns what went wrong.
 */
export async function walkScreensAtEverySize(page: Page): Promise<string[]> {
	await addLogin(page, LONG);
	await addLogin(page, "GitHub");
	await page.getByRole("button", { name: "Go to vault" }).click();

	const found: string[] = [];
	// Each screen is waited for: measured straight after the click, it would be the one before.
	const formShown = () => expect(page.getByRole("button", { name: "Cancel" })).toBeVisible();
	await checkAtEverySize(page, "vault list", found);

	await entryRow(page, LONG).click();
	await expect(page.getByRole("button", { name: "Edit entry" })).toBeVisible();
	await checkAtEverySize(page, "entry", found);

	await page.getByRole("button", { name: "Edit entry" }).click();
	await formShown();
	await checkAtEverySize(page, "edit", found);
	await page.getByRole("button", { name: "Cancel" }).click();

	// Back on the entry, whose screen has its own header: back to the list.
	await page.getByRole("button", { name: "Go back" }).click();
	await page.getByRole("button", { name: "Add New" }).click();
	await expect(page.getByRole("button", { name: /^Login / })).toBeVisible();
	await checkAtEverySize(page, "add menu", found);
	await page.getByRole("button", { name: "Add New" }).click();
	for (const type of ["Login", "Payment card", "Secure note", "SSH key"]) {
		await page.getByRole("button", { name: "Add New" }).click();
		// The menu item ("Login Add a new login"), not the list's type tab of the same name.
		await page.getByRole("button", { name: new RegExp(`^${type} `) }).click();
		await formShown();
		await checkAtEverySize(page, `new ${type}`, found);
		await page.getByRole("button", { name: "Cancel" }).click();
	}

	await page.getByRole("button", { name: "Generator" }).click();
	await expect(page.getByRole("heading", { name: "Generate password" })).toBeVisible();
	await checkAtEverySize(page, "generator", found);

	await page.getByRole("button", { name: "Settings", exact: true }).click();
	const tabs = page.getByRole("navigation", { name: "Settings sections" }).getByRole("button");
	await expect(tabs.first()).toBeVisible();
	for (let i = 0; i < (await tabs.count()); i++) {
		const tab = tabs.nth(i);
		const label = await tab.innerText();
		await tab.click();
		await expect(tab).toHaveAttribute("aria-current", "true");
		await checkAtEverySize(page, `settings ${label}`, found);
	}

	await page.getByRole("button", { name: "Go to vault" }).click();
	await lock(page);
	await checkAtEverySize(page, "unlock", found);
	await unlock(page);
	return found;
}
