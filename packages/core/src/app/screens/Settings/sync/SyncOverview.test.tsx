/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../../../context/PlatformContext";
import { SyncedSettingsContext } from "../../../../hooks/synced-settings";
import { PrefsProvider } from "../../../../hooks/usePrefs";
import type { SyncedSettings } from "../../../../sync";
import type { AccountRecord, MailboxConfig, MailboxStatusRecord } from "../../../../sync/mailbox";
import type { VaultSyncSummary } from "../../../../vault/sync-summary";
import type { CardWaiting } from "../../../hooks/useWaitingDevice";
import { SyncOverview } from "./SyncOverview";

// The Sync tab lists its parts, each with a line saying how it is doing, and opens each one's page.

const DAY = 86_400_000;
const h = vi.hoisted(() => ({
	summary: undefined as VaultSyncSummary | undefined,
	waiting: null as CardWaiting | null,
	record: null as MailboxStatusRecord | null,
	account: undefined as AccountRecord | undefined,
	navigate: vi.fn(),
}));

vi.mock("../../../hooks/useSyncSummary", () => ({ useSyncSummary: () => h.summary }));
vi.mock("../../../hooks/useWaitingDevice", () => ({ useWaitingDevice: () => h.waiting }));
vi.mock("../../../hooks/useMailboxStatus", () => ({
	useMailboxStatus: () => h.record,
	useAccountFor: () => h.account,
}));
vi.mock("../../../../hooks/useVault", () => ({ useVault: () => ({ hasPasswordSlot: true }) }));
vi.mock("../../../../hooks/useVaultRegistry", () => ({
	useVaultRegistry: () => ({ activeId: "vault-a", vaults: [{ id: "vault-a" }], ready: true }),
}));
vi.mock("@tanstack/react-router", async (load) => ({
	...(await load<typeof import("@tanstack/react-router")>()),
	useNavigate: () => h.navigate,
}));

function mount(
	opts: {
		target?: string;
		desktopLink?: { paired: boolean; permitted?: boolean };
		browsers?: number;
		mailbox?: MailboxConfig;
	} = {},
) {
	const platform = {
		target: opts.target ?? "chromium",
		storage: { getMeta: async () => undefined, subscribeMeta: () => () => {} },
		shell: { mailboxSyncNow: vi.fn() },
		...(opts.desktopLink ? { desktopLink: { status: async () => opts.desktopLink } } : {}),
		...(opts.browsers !== undefined
			? { pairing: { list: async () => Array.from({ length: opts.browsers ?? 0 }, () => ({})) } }
			: {}),
	} as unknown as Platform;
	const hlc = { wall: 1, counter: 0, node: "n" };
	const settings: SyncedSettings = opts.mailbox
		? {
				"pref.mailbox": { hlc, value: opts.mailbox },
				"pref.mailboxAccount": { hlc, value: "1".repeat(25) },
			}
		: {};
	const wrapper = ({ children }: { children: ReactNode }) => (
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={platform}>
				<SyncedSettingsContext.Provider value={{ settings, ready: true, set: vi.fn() }}>
					<PrefsProvider>{children}</PrefsProvider>
				</SyncedSettingsContext.Provider>
			</PlatformProvider>
		</I18nProvider>
	);
	render(<SyncOverview />, { wrapper });
}

const rowNames = () =>
	screen.getAllByRole("button").map((b) => b.querySelector("span > span")?.textContent);

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
beforeEach(() => {
	h.summary = { kind: "local" };
	h.waiting = null;
	h.record = null;
	h.account = undefined;
});
afterEach(() => {
	cleanup();
	h.navigate.mockClear();
});

describe("the Sync tab's rows", () => {
	it("in the extension: Devices, Mailbox and the Desktop app", async () => {
		mount({ desktopLink: { paired: false } });
		expect(await screen.findByText("Not linked")).toBeTruthy();
		expect(rowNames()).toEqual(["Devices", "Mailbox", "Desktop app"]);
	});

	it("in the desktop app: Devices, Mailbox and the Browsers", async () => {
		mount({ target: "desktop", browsers: 0 });
		expect(await screen.findByText("Not connected")).toBeTruthy();
		expect(rowNames()).toEqual(["Devices", "Mailbox", "Browsers"]);
	});

	it("on a phone: Devices and Mailbox", () => {
		mount({ target: "ios" });
		expect(rowNames()).toEqual(["Devices", "Mailbox"]);
	});

	it("open each part's own page", () => {
		mount({ desktopLink: { paired: false } });
		fireEvent.click(screen.getByRole("button", { name: /Mailbox/ }));
		expect(h.navigate).toHaveBeenCalledWith({
			to: "/settings",
			search: { tab: "sync", page: "mailbox" },
		});
	});
});

describe("what each row says", () => {
	it("before anything is set up", async () => {
		mount({ desktopLink: { paired: false } });
		expect(screen.getByText("Only this device")).toBeTruthy();
		expect(screen.getByText("Off")).toBeTruthy();
		expect(await screen.findByText("Not linked")).toBeTruthy();
	});

	it("in use: how many devices and when, the paid time, and the link", async () => {
		h.summary = { kind: "synced", devices: 3, at: Date.now() - 120_000 };
		h.account = {
			paidThrough: new Date(2027, 2, 12, 12).getTime(),
			frozen: false,
			usedBytes: 0,
			quotaBytes: 1,
		} as AccountRecord;
		mount({ desktopLink: { paired: true, permitted: true }, mailbox: { kind: "hosted" } });
		expect(screen.getByText("3 devices · synced 2 minutes ago")).toBeTruthy();
		expect(screen.getByText("On · until Mar 12, 2027")).toBeTruthy();
		expect(await screen.findByText("Linked")).toBeTruthy();
	});

	it("says what needs doing in place of how it's doing", async () => {
		h.summary = { kind: "synced", devices: 2 };
		h.waiting = {
			device: { entry: { id: "d", label: "Galaxy Tab", publicKey: "k", addedAt: 1 } },
			keyed: true,
		} as unknown as CardWaiting;
		h.account = {
			paidThrough: Date.now() + 5 * DAY - 1000,
			frozen: false,
			usedBytes: 0,
			quotaBytes: 1,
		} as AccountRecord;
		mount({ desktopLink: { paired: true, permitted: false }, mailbox: { kind: "hosted" } });
		expect(screen.getByText("Galaxy Tab wants to sync")).toBeTruthy();
		expect(screen.getByText("Ends in 5 days")).toBeTruthy();
		expect(await screen.findByText("Permission needed")).toBeTruthy();
	});

	it("says direct sync didn't start even while the mailbox keeps the vault in sync", () => {
		h.summary = { kind: "synced", devices: 2, at: Date.now(), directStopped: true };
		mount({ mailbox: { kind: "hosted" } });
		expect(screen.getByText("Not syncing")).toBeTruthy();
	});

	it("names a mailbox that can't be reached", () => {
		h.record = { status: "retry", at: 1 } as MailboxStatusRecord;
		mount({ mailbox: { kind: "hosted" } });
		expect(screen.getByText("Can't reach the mailbox; trying again soon")).toBeTruthy();
	});
});
