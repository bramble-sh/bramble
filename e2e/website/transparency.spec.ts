// bramble.sh/transparency fills each check's row from /api/checks (website/functions/api/checks.ts),
// and each volunteer's from their newest entry in /attest/log.jsonl (bramble-attest). Astro's dev
// server has neither, so each test answers those calls itself.

import { expect, type Page, test } from "@playwright/test";

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const JOB = "https://github.com/bramble-sh/bramble/actions/runs/1/job/1";

// Within the page's own content: the footer has a link named Mailbox too.
const row = (page: Page, name: string) =>
	page.getByRole("main").getByRole("listitem").filter({ hasText: name });

test("shows each check's result, and an old pass as not checked recently", async ({ page }) => {
	await page.route("**/api/checks", (route) =>
		route.fulfill({
			json: {
				checks: [
					{ id: "chromium", status: "pass", at: hoursAgo(3), url: JOB },
					{ id: "firefox", status: "fail", at: hoursAgo(5) },
					// Daily checks get two days, since GitHub starts scheduled runs late.
					{ id: "android", status: "pass", at: hoursAgo(60) },
					{ id: "desktop-amd64", status: "pass", at: hoursAgo(1) },
					{ id: "desktop-arm64", status: "pass", at: hoursAgo(1) },
					{ id: "sigsum", status: "pass", at: hoursAgo(2) },
					// Hourly ones get four hours.
					{ id: "mailbox", status: "pass", at: hoursAgo(5) },
					{ id: "relay", status: "none" },
					{ id: "attest", status: "pass", at: hoursAgo(20) },
				],
			},
		}),
	);
	await page.goto("/transparency");

	await expect(row(page, "Chrome extension")).toContainText("Passing, checked 3 hours ago");
	await expect(
		row(page, "Chrome extension").getByRole("link", { name: "Report for Chrome extension" }),
	).toHaveAttribute("href", JOB);
	await expect(row(page, "Firefox extension")).toContainText("Failing, checked 5 hours ago");
	await expect(row(page, "Android app")).toContainText("Not checked recently");
	await expect(row(page, "Mailbox")).toContainText("Not checked recently");
	await expect(row(page, "Signalling relay")).toContainText("Not running yet");
	await expect(
		page.getByText("5 passing, 1 failing, 2 not checked recently, 1 not running yet."),
	).toBeVisible();
});

test("says when the results can't be loaded, and still links every report", async ({ page }) => {
	await page.route("**/api/checks", (route) =>
		route.fulfill({ status: 503, json: { error: "unavailable" } }),
	);
	await page.goto("/transparency");

	await expect(page.getByText("The latest results couldn't be loaded.")).toBeVisible();
	await expect(row(page, "Mailbox")).toContainText("Couldn't load");
	await expect(
		row(page, "Mailbox").getByRole("link", { name: "Report for Mailbox" }),
	).toHaveAttribute("href", /\/actions\/workflows\/server-watch\.yml$/);
});

const OWNER = "aa".repeat(32);
/** One line of app1's public log: a volunteer's signed result, as bramble_attest.py appends it. */
const entry = (key: string, time: string, verdicts: [string, string][]) =>
	JSON.stringify({
		result: { time, key, checks: verdicts.map(([name, verdict]) => ({ name, verdict })) },
		key,
		signature: "00",
	});

async function volunteers(page: Page, log: string[]): Promise<void> {
	await page.route("**/api/checks", (route) =>
		route.fulfill({
			json: {
				checks: [{ id: "attest", status: "pass", at: hoursAgo(2) }],
				volunteers: [
					{ key: OWNER, name: "Bramble (our own check)" },
					{ key: "bb".repeat(32), name: "Ama" },
				],
			},
		}),
	);
	await page.route("**/attest/log.jsonl", (route) =>
		route.fulfill({ contentType: "application/x-ndjson", body: `${log.join("\n")}\n` }),
	);
	await page.goto("/transparency");
}

test("shows each volunteer's newest result from the public log", async ({ page }) => {
	await volunteers(page, [
		entry(OWNER, hoursAgo(30), [["nothing else runs", "fail"]]),
		entry(OWNER, hoursAgo(3), [
			["the same machine serves mailbox.bramble.sh", "pass"],
			["nothing else runs", "pass"],
		]),
		// A key no volunteer has is no one's row.
		entry("cc".repeat(32), hoursAgo(1), [["nothing else runs", "fail"]]),
	]);

	await expect(row(page, "Results match the public log")).toContainText(
		"Passing, checked 2 hours ago",
	);
	const owner = row(page, "Bramble (our own check)");
	await expect(owner).toContainText("All 2 checks passed, checked 3 hours ago");
	await expect(
		owner.getByRole("link", { name: "Report for Bramble (our own check)" }),
	).toHaveAttribute("href", "/attest/log.jsonl");
	await expect(row(page, "Ama")).toContainText("No results yet");
	await expect(page.getByRole("main").getByRole("listitem")).toHaveCount(11);
});

test("names what a volunteer's newest result failed, or couldn't check", async ({ page }) => {
	await volunteers(page, [
		entry(OWNER, hoursAgo(1), [
			["nothing else runs", "fail"],
			["no request logs", "could not check"],
			["no packet copying", "pass"],
		]),
	]);

	await expect(row(page, "Bramble (our own check)")).toContainText(
		"Failed: nothing else runs. Couldn't check: no request logs, checked 1 hour ago",
	);
});

test("skips a malformed entry, and an old pass isn't recent", async ({ page }) => {
	await volunteers(page, [
		entry(OWNER, hoursAgo(24 * 9), [["nothing else runs", "pass"]]),
		// Newer, but not a result: no checks, or checks that aren't a list.
		JSON.stringify({ result: { time: hoursAgo(2), key: OWNER, checks: [] }, key: OWNER }),
		JSON.stringify({ result: { time: hoursAgo(1), key: OWNER, checks: { a: 1 } }, key: OWNER }),
		// And Ama's only line, with a time no browser can read: a 60th second.
		entry("bb".repeat(32), "2026-12-25T05:59:60Z", [["nothing else runs", "fail"]]),
	]);

	await expect(row(page, "Bramble (our own check)")).toContainText("Not checked recently");
	await expect(row(page, "Ama")).toContainText("No results yet");
	await expect(page.getByText(/not running yet\.$/)).toBeVisible();
});

test("counts the volunteers' rows in the summary", async ({ page }) => {
	await volunteers(page, [entry(OWNER, hoursAgo(1), [["nothing else runs", "fail"]])]);

	// The daily check passes, the owner's newest failed, Ama has none: with the eight other checks
	// this test leaves unanswered.
	await expect(page.getByText("1 passing, 1 failing, 9 not running yet.")).toBeVisible();
});
