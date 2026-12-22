import type { Page } from "@playwright/test";
import { TEXT_SIZE_STEPS } from "../../packages/core/src/app/display";
import { layoutProblems, setTextSize, walkScreensAtEverySize } from "../extension/text-size-walk";
import {
	answerForHostedRelay,
	createVault,
	expect,
	gotoSync,
	openInvite,
	type Peer,
	shortCodeField,
	test,
	useLocalRelay,
} from "./fixtures";

// Text size (docs/display-accessibility.md) at a phone's width, where iOS goes up to 312%. Here
// rather than in the extension suite because this config is the one that serves the phone app's
// web build; it pairs nothing.

test("the phone app reflows at every text size, with entry names in full", async ({ mobile }) => {
	const { page } = mobile;
	await page.setViewportSize({ width: 390, height: 844 });
	await page.getByRole("button", { name: /Create your vault/i }).click();
	await createVault(page);
	await expect(page.getByRole("button", { name: "Lock vault", exact: true })).toBeVisible();
	expect(await walkScreensAtEverySize(page)).toEqual([]);
});

/** A narrow Android phone, the usual iPhone and the widest one. */
const PHONE_WIDTHS = [360, 390, 430];

/** What keeps the short code from being read in full: cut off, past the edge, or split inside a
 * group of four digits. A relay after @ wraps like any address, mid-word when a part of it is
 * wider than the line. */
function shortCodeProblems(page: Page): Promise<string[]> {
	return shortCodeField(page).evaluate((el) => {
		const problems: string[] = [];
		const overflow = el.scrollWidth - el.clientWidth;
		if (overflow > 1) problems.push(`the code is cut off by ${overflow}px`);
		const box = el.getBoundingClientRect();
		if (box.left < -1 || box.right > document.documentElement.clientWidth + 1) {
			problems.push(
				`the code runs off the side (${Math.round(box.left)}..${Math.round(box.right)})`,
			);
		}
		const text = el.textContent ?? "";
		const tops: number[] = [];
		const range = document.createRange();
		const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
		for (let node = walk.nextNode(); node; node = walk.nextNode()) {
			for (let i = 0; i < (node.textContent ?? "").length; i++) {
				range.setStart(node, i);
				range.setEnd(node, i + 1);
				tops.push(Math.round(range.getBoundingClientRect().top));
			}
		}
		const digits = text.split(" @ ")[0] ?? "";
		const lines = [""];
		for (let i = 0; i < digits.length; i++) {
			if (i > 0 && tops[i] !== tops[i - 1]) lines.push("");
			lines[lines.length - 1] += digits[i];
		}
		if (lines.some((line) => !/^(\d{4}-?)+$/.test(line))) {
			problems.push(`a group is split: ${lines.join(" / ")}`);
		}
		return problems;
	});
}

/** The invite's short code at every text size and phone width. */
async function checkShortCodeAtEverySize(peer: Peer): Promise<string[]> {
	const { page } = peer;
	const found: string[] = [];
	for (const width of PHONE_WIDTHS) {
		await page.setViewportSize({ width, height: 844 });
		for (const size of TEXT_SIZE_STEPS) {
			await setTextSize(page, size);
			const problems = [...(await shortCodeProblems(page)), ...(await layoutProblems(page, false))];
			for (const problem of problems)
				found.push(`${width}px at ${Math.round(size * 100)}%: ${problem}`);
		}
	}
	return found;
}

// Issue #423: above 100% the code ran off the right edge of an iPhone, as one line that couldn't
// wrap.
test("the short code shows in full at every text size, wrapping between its groups", async ({
	mobile,
}) => {
	// The hosted relay, which leaves nothing after @: the code most people see.
	await answerForHostedRelay(mobile);
	await mobile.page.getByRole("button", { name: /Create your vault/i }).click();
	await createVault(mobile.page);
	await gotoSync(mobile.page);
	await openInvite(mobile.page);
	await expect(shortCodeField(mobile.page)).toHaveText(/^\d{4}-\d{4}-\d{4}-\d{4}$/);
	expect(await checkShortCodeAtEverySize(mobile)).toEqual([]);
});

test("a short code with a relay after @ shows in full at every text size", async ({ mobile }) => {
	await mobile.page.getByRole("button", { name: /Create your vault/i }).click();
	await createVault(mobile.page);
	await gotoSync(mobile.page);
	await useLocalRelay(mobile.page);
	await openInvite(mobile.page);
	await expect(shortCodeField(mobile.page)).toHaveText(/^\d{4}-\d{4}-\d{4}-\d{4} @ \S+$/);
	expect(await checkShortCodeAtEverySize(mobile)).toEqual([]);
});
