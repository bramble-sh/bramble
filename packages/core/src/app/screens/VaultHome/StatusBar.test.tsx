/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../../context/PlatformContext";
import type { Target } from "../../../flags";
import type { VaultSyncSummary } from "../../../vault/sync-summary";
import { StatusBar } from "./StatusBar";

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

function mount(sync: VaultSyncSummary, target: Target = "chromium") {
	const onOpenSync = vi.fn();
	render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={{ target } as unknown as Platform}>
				<StatusBar
					count={2}
					atRisk={0}
					showingAtRisk={false}
					onToggleAtRisk={() => {}}
					sync={sync}
					onOpenSync={onOpenSync}
					pinned={false}
				/>
			</PlatformProvider>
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

it("says the whole sync line in its tooltip, as a narrow list cuts it short", () => {
	mount({ kind: "synced", devices: 2, at: Date.now() - 2 * 60_000 });
	const line = screen.getByRole("button", { name: /^Synced/ });
	expect(line.title).toBe(`${line.textContent}\nShow the sync log`);
});

it("leaves a vault on this device only as text: it has no sync log", () => {
	mount({ kind: "local" });
	expect(screen.getByText("This device only")).toBeTruthy();
	expect(screen.queryByRole("button", { name: "This device only" })).toBeNull();
});

it("shows the keys that lock the vault, as the system writes them", () => {
	mount({ kind: "local" });
	expect(screen.getByText("Lock").textContent).toBe("Ctrl+LLock");
	cleanup();

	vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh)");
	mount({ kind: "local" }, "desktop");
	expect(screen.getByText("Lock").textContent).toBe("⌘LLock");
	// Not L⌘ in Arabic.
	expect(screen.getByText("⌘L").dir).toBe("ltr");
});

it("leaves the keys to the bar beside it in two panes", () => {
	vi.spyOn(document.body, "clientWidth", "get").mockReturnValue(1000);
	mount({ kind: "local" });
	expect(screen.queryByText("Lock")).toBeNull();
});

it("shows no keys on a phone", () => {
	mount({ kind: "local" }, "ios");
	expect(screen.queryByText("Lock")).toBeNull();
});
