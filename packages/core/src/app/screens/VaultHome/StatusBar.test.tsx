/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { VaultSyncSummary } from "../../../vault/sync-summary";
import { StatusBar } from "./StatusBar";

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
afterEach(cleanup);

function mount(sync: VaultSyncSummary, onOpenSync = vi.fn()) {
	render(
		<I18nProvider i18n={i18n}>
			<StatusBar
				count={2}
				atRisk={0}
				showingAtRisk={false}
				onToggleAtRisk={() => {}}
				sync={sync}
				onOpenSync={onOpenSync}
				pinned={false}
			/>
		</I18nProvider>,
	);
	return onOpenSync;
}

// #385: the log was four clicks away, for a line people read to see whether sync works.
it("opens the sync log from the sync line", () => {
	const open = mount({ kind: "synced", devices: 2, at: Date.now() });
	fireEvent.click(screen.getByRole("button", { name: /^Synced/ }));
	expect(open).toHaveBeenCalledOnce();
});

it("opens it when sync stopped too: the log says why", () => {
	const open = mount({ kind: "stopped" });
	fireEvent.click(screen.getByRole("button", { name: "Not syncing" }));
	expect(open).toHaveBeenCalledOnce();
});

it("leaves a vault on this device only as text: it has no sync log", () => {
	mount({ kind: "local" });
	expect(screen.getByText("This device only")).toBeTruthy();
	expect(screen.queryByRole("button", { name: "This device only" })).toBeNull();
});
