/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { BreachStatus, Entry } from "../../hooks/useVault";
import { loadPasswordScorer } from "../../util/password-strength";
import { loginMode } from "./login";
import type { PasswordReport } from "./types";

afterEach(cleanup);
beforeAll(async () => {
	i18n.load("en", {});
	i18n.activate("en");
	// Loaded up front, so a score is one tick away and "says nothing" waits for something real.
	await loadPasswordScorer();
});

/** Lets the strength estimate land. */
const scored = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

const DAY = 24 * 60 * 60 * 1000;
const STRONG = "4z8Kq-Vb2Tn-9wRx";

function renderDetail(
	breach?: BreachStatus,
	password = STRONG,
	report: Partial<PasswordReport> | null = {},
) {
	const entry = {
		id: "e1",
		type: "login",
		name: "Site",
		urls: [],
		username: "me",
		password,
		breach,
	} as unknown as Entry;
	const Detail = loginMode.Detail;
	render(
		<I18nProvider i18n={i18n}>
			<Detail
				entry={entry}
				copied={null}
				copy={() => {}}
				passwordReport={report ? { breachChecks: true, reusedBy: 0, ...report } : undefined}
			/>
		</I18nProvider>,
	);
}

describe("login detail: when the password was last checked for breaches", () => {
	it("says how long ago", () => {
		renderDetail({ leaked: false, checkedAt: Date.now() - 3 * DAY });
		expect(screen.getByText("Checked for breaches 3 days ago")).toBeTruthy();
	});

	it("says just now for a fresh result", () => {
		renderDetail({ leaked: false, checkedAt: Date.now() - 5_000 });
		expect(screen.getByText("Checked for breaches just now")).toBeTruthy();
	});

	it("says when there is no result yet", () => {
		renderDetail(undefined);
		expect(screen.getByText("Not checked for breaches yet")).toBeTruthy();
	});

	it("says nothing while breach checks are off", () => {
		renderDetail(undefined, STRONG, { breachChecks: false });
		expect(screen.queryByText(/checked for breaches/i)).toBeNull();
	});

	// An empty password is never sent, so "not checked yet" would never change.
	it("says nothing for a login without a password", () => {
		renderDetail(undefined, "");
		expect(screen.queryByText(/checked for breaches/i)).toBeNull();
	});

	it("says when a check is running", () => {
		renderDetail(undefined, STRONG, { breachCheck: "checking" });
		expect(screen.getByText("Checking for breaches…")).toBeTruthy();
	});

	// The service refused or couldn't be reached: say so, rather than an old result or "not yet".
	it("says a check failed, and tries again on request", () => {
		const onRetryBreachCheck = vi.fn();
		renderDetail({ leaked: false, checkedAt: Date.now() - 9 * DAY }, STRONG, {
			breachCheck: "failed",
			onRetryBreachCheck,
		});
		expect(screen.getByText("Couldn't check for breaches")).toBeTruthy();
		expect(screen.queryByText(/Checked for breaches/)).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Try again" }));
		expect(onRetryBreachCheck).toHaveBeenCalledOnce();
	});
});

describe("login detail: a password other logins use", () => {
	it("says one other login uses it, and lists them on request", () => {
		const onShowReused = vi.fn();
		renderDetail(undefined, STRONG, { reusedBy: 1, onShowReused });
		fireEvent.click(screen.getByRole("button", { name: "Another login uses this password" }));
		expect(onShowReused).toHaveBeenCalledOnce();
	});

	it("counts several", () => {
		renderDetail(undefined, STRONG, { reusedBy: 3 });
		expect(screen.getByText("3 other logins use this password")).toBeTruthy();
	});

	it("says nothing when no other login uses it", () => {
		renderDetail(undefined, STRONG);
		expect(screen.queryByText(/use this password|uses this password/)).toBeNull();
	});
});

// #294: the list says Weak, and the login says why.
describe("login detail: an easily guessed password", () => {
	it("says it is weak", async () => {
		renderDetail(undefined, "letr0237");
		expect(await screen.findByText("Weak password")).toBeTruthy();
	});

	it("says nothing for a strong one", async () => {
		renderDetail(undefined, "correct horse battery staple");
		await scored();
		expect(screen.queryByText("Weak password")).toBeNull();
	});
});

// A conflict's versions are shown without the report.
describe("login detail without a password report", () => {
	it("says nothing about the password's standing", async () => {
		renderDetail(undefined, "letr0237", null);
		await scored();
		expect(screen.queryByText(/breaches|Weak password/)).toBeNull();
	});
});
