/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Entry, LoginEntryData } from "../../hooks/useVault";
import { loadPasswordScorer } from "../../util/password-strength";
import { acceptRisks } from "../../vault/risk-acceptance";
import { loginMode } from "./login";
import type { PasswordReport } from "./types";

afterEach(cleanup);
beforeAll(async () => {
	i18n.load("en", {});
	i18n.activate("en");
	await loadPasswordScorer();
});

/** Lets the strength estimate land. */
const scored = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

const WEAK = "1234";
const STRONG = "4z8Kq-Vb2Tn-9wRx";
const LEAKED = { leaked: true, checkedAt: Date.now() };

function loginEntry(over: Partial<LoginEntryData> = {}): Entry {
	return {
		id: "e1",
		type: "login",
		name: "Bank",
		urls: [],
		username: "me",
		password: WEAK,
		...over,
	} as Entry;
}

function renderDetail(entry: Entry, report: Partial<PasswordReport> = {}) {
	const onSetAcceptedRisks = vi.fn();
	const Detail = loginMode.Detail;
	render(
		<I18nProvider i18n={i18n}>
			<Detail
				entry={entry}
				copied={null}
				copy={() => {}}
				passwordReport={{ breachChecks: true, reusedBy: 0, onSetAcceptedRisks, ...report }}
			/>
		</I18nProvider>,
	);
	return onSetAcceptedRisks;
}

describe("login detail: Accept risk", () => {
	it("accepts every warning the login has now", async () => {
		const onSet = renderDetail(loginEntry({ breach: LEAKED }), { reusedBy: 1 });
		await scored();
		fireEvent.click(screen.getByRole("button", { name: "Accept risk" }));
		expect(onSet).toHaveBeenCalledWith(["breached", "reused", "weak"]);
	});

	it("isn't offered for a password with no warnings", async () => {
		renderDetail(loginEntry({ password: STRONG }));
		await scored();
		expect(screen.queryByRole("button", { name: "Accept risk" })).toBeNull();
		expect(screen.queryByText(/risk accepted/i)).toBeNull();
	});

	it("once accepted, keeps each warning on one line that says so, with Warn me again", async () => {
		const riskAccepted = acceptRisks({ password: WEAK }, ["breached", "reused", "weak"], 1);
		const onSet = renderDetail(loginEntry({ breach: LEAKED, riskAccepted }), {
			reusedBy: 1,
			onShowReused: () => {},
		});
		await scored();
		expect(screen.getByText("Weak password (risk accepted)")).toBeTruthy();
		expect(screen.getByText("In a known data breach (risk accepted)")).toBeTruthy();
		expect(
			screen.getByRole("button", { name: /^Another login uses this password \(risk\saccepted\)$/ }),
		).toBeTruthy();
		expect(screen.queryByText("Risk accepted")).toBeNull();
		expect(screen.queryByRole("button", { name: "Accept risk" })).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Warn me again" }));
		expect(onSet).toHaveBeenCalledWith([]);
	});

	it("offers it again for a warning that came after, keeping the accepted one", async () => {
		const riskAccepted = acceptRisks({ password: WEAK }, ["weak"], 1);
		const onSet = renderDetail(loginEntry({ breach: LEAKED, riskAccepted }));
		await scored();
		expect(screen.getByText("Weak password (risk accepted)")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Warn me again" })).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Accept risk" }));
		expect(onSet).toHaveBeenCalledWith(["breached", "weak"]);
	});

	it("treats an acceptance for another password as none", async () => {
		const riskAccepted = acceptRisks({ password: "old" }, ["weak"], 1);
		renderDetail(loginEntry({ riskAccepted }));
		await scored();
		expect(screen.getByRole("button", { name: "Accept risk" })).toBeTruthy();
	});
});

describe("login detail alert", () => {
	it("warns about a breach until the breach is accepted", () => {
		expect(loginMode.detailAlert?.(loginEntry({ breach: LEAKED }))).not.toBeNull();
		const riskAccepted = acceptRisks({ password: WEAK }, ["breached"], 1);
		expect(loginMode.detailAlert?.(loginEntry({ breach: LEAKED, riskAccepted }))).toBeNull();
	});
});
