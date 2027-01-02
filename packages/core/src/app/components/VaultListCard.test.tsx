/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CardSlotProvider } from "../hooks/useCardSlot";
import type { MailboxExpiry } from "../hooks/useMailboxExpiry";
import { MailboxExpiryCard } from "./MailboxExpiryCard";
import { VaultListCard, type VaultListCards } from "./VaultListCard";

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});

afterEach(cleanup);

const ENDS = Date.UTC(2026, 11, 8, 12);

/** Every card on offer at once, each going away once acted on, as their hooks' state does. */
function Cards({ only }: { only?: (keyof VaultListCards)[] }) {
	const [gone, setGone] = useState<Set<string>>(new Set());
	const end = (k: string) => () => setGone((g) => new Set(g).add(k));
	const offer = (k: keyof VaultListCards) => !gone.has(k) && (!only || only.includes(k));
	return (
		<VaultListCard
			cards={{
				// Only when asked for: it goes ahead of every other card.
				restoredCopy:
					only?.includes("restoredCopy") && offer("restoredCopy")
						? { onClose: end("restoredCopy") }
						: null,
				appUpdate: offer("appUpdate")
					? { version: "0.34.0", url: "https://example.com/a.apk", onDismiss: end("appUpdate") }
					: null,
				whatsNew: offer("whatsNew")
					? {
							version: "1.42.0",
							notes: { version: "1.42.0", headline: "Headline.", items: ["One."] },
							url: "https://bramble.sh/whats-new/chromium/1.42.0",
							onClose: end("whatsNew"),
						}
					: null,
				mailboxExpiry: offer("mailboxExpiry")
					? {
							stage: "ending",
							paidThrough: ENDS,
							buyUrl: "https://bramble.sh/account",
							onClose: end("mailboxExpiry"),
							onStop: async () => end("mailboxExpiry")(),
							renewal: null,
							appStore: null,
						}
					: null,
				supportAsk: offer("supportAsk")
					? {
							url: "https://ko-fi.com/bramble_sh",
							onShown: () => {},
							onDonate: end("supportAsk"),
							onDismiss: end("supportAsk"),
						}
					: null,
				reviewNudge: offer("reviewNudge")
					? {
							reviewUrl: "https://example.com/r",
							onRated: end("reviewNudge"),
							onDismiss: end("reviewNudge"),
						}
					: null,
				defaultManager: offer("defaultManager")
					? { onAccept: end("defaultManager"), onDismiss: end("defaultManager") }
					: null,
				waitingDevice: offer("waitingDevice")
					? {
							label: "Pixel",
							keyed: false,
							onOpen: end("waitingDevice"),
							onClose: end("waitingDevice"),
						}
					: null,
			}}
		/>
	);
}

function mount(only?: (keyof VaultListCards)[]) {
	return render(
		<I18nProvider i18n={i18n}>
			<CardSlotProvider>
				<Cards only={only} />
			</CardSlotProvider>
		</I18nProvider>,
	);
}

const showing = () => ({
	update: !!screen.queryByText(/is available/),
	whatsNew: !!screen.queryByText(/What's new in/),
	mailbox: !!screen.queryByText(/Mailbox (active until|ended)/),
	support: !!screen.queryByText("Support Bramble"),
	review: !!screen.queryByText(/Say something nice/),
	defaultManager: !!screen.queryByText(/default password manager/),
});

describe("the vault's own file", () => {
	const none = {
		appUpdate: null,
		whatsNew: null,
		mailboxExpiry: null,
		supportAsk: null,
		reviewNudge: null,
		defaultManager: null,
		waitingDevice: null,
	};
	const damaged = () => screen.queryByText(/was damaged, so its previous copy was opened/);
	const older = () => screen.queryByText(/so nothing is being saved/);

	it("says a damaged file was replaced, ahead of the other cards, and closes", () => {
		mount(["restoredCopy", "appUpdate"]);
		expect(damaged()).toBeTruthy();
		expect(showing().update).toBe(false);
		fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
		expect(damaged()).toBeNull();
		expect(showing().update).toBe(false);
	});

	it("says what an unlock did to the unlock methods, and closes", () => {
		const onClose = vi.fn();
		render(
			<I18nProvider i18n={i18n}>
				<CardSlotProvider>
					<VaultListCard
						cards={{
							...none,
							slotChanges: { changes: ["out-of-date-removed", "moved-to-password"], onClose },
						}}
					/>
				</CardSlotProvider>
			</I18nProvider>,
		);
		expect(screen.getByText(/no longer opened this vault was removed/)).toBeTruthy();
		expect(screen.getByText(/now take your current master password/)).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(screen.queryByText(/no longer opened/)).toBeNull();
	});

	it("says saves stopped, even after a card was closed, and offers only Lock", () => {
		const onLock = vi.fn();
		const view = render(
			<I18nProvider i18n={i18n}>
				<CardSlotProvider>
					<VaultListCard
						cards={{
							...none,
							appUpdate: {
								version: "0.34.0",
								url: "https://example.com/a.apk",
								onDismiss: () => {},
							},
						}}
					/>
				</CardSlotProvider>
			</I18nProvider>,
		);
		fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
		expect(showing().update).toBe(false);
		view.rerender(
			<I18nProvider i18n={i18n}>
				<CardSlotProvider>
					<VaultListCard
						cards={{ ...none, olderFile: { onLock }, restoredCopy: { onClose() {} } }}
					/>
				</CardSlotProvider>
			</I18nProvider>,
		);
		expect(older()).toBeTruthy();
		expect(damaged()).toBeNull();
		expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Lock" }));
		expect(onLock).toHaveBeenCalledTimes(1);
	});
});

describe("a device waiting to sync", () => {
	const waiting = () => screen.queryByText("Pixel is waiting to sync with this device");

	it("shows a waiting device under the vault list", () => {
		mount(["waitingDevice"]);
		expect(waiting()).toBeTruthy();
		expect(screen.getByRole("button", { name: "Enter master password" })).toBeTruthy();
	});

	it("can be closed, and the vault stays usable", () => {
		mount(["waitingDevice"]);
		fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
		expect(waiting()).toBeNull();
		expect(screen.queryByRole("button")).toBeNull();
	});

	it("on a device with a key, offers a review in Settings, and never lets a device in itself", () => {
		const onOpen = vi.fn();
		const none = {
			appUpdate: null,
			whatsNew: null,
			mailboxExpiry: null,
			supportAsk: null,
			reviewNudge: null,
			defaultManager: null,
		};
		render(
			<I18nProvider i18n={i18n}>
				<CardSlotProvider>
					<VaultListCard
						cards={{
							...none,
							waitingDevice: { label: "Pixel", keyed: true, onOpen, onClose: () => {} },
						}}
					/>
				</CardSlotProvider>
			</I18nProvider>,
		);
		expect(screen.queryByRole("button", { name: "Enter master password" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Let in" })).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Review" }));
		expect(onOpen).toHaveBeenCalledOnce();
		expect(waiting()).toBeNull();
	});

	it("asks for the master password on a device the others can't tell was added", () => {
		const onOpen = vi.fn();
		render(
			<I18nProvider i18n={i18n}>
				<CardSlotProvider>
					<VaultListCard
						cards={{
							appUpdate: null,
							whatsNew: null,
							mailboxExpiry: null,
							supportAsk: null,
							reviewNudge: null,
							defaultManager: null,
							waitingDevice: { self: true, label: "", keyed: false, onOpen, onClose: () => {} },
						}}
					/>
				</CardSlotProvider>
			</I18nProvider>,
		);
		expect(
			screen.getByText("Enter your master password so your other devices can sync with this one."),
		).toBeTruthy();
		expect(screen.queryByText(/is waiting to sync/)).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Enter master password" }));
		expect(onOpen).toHaveBeenCalledOnce();
	});

	it("an app update is shown ahead of a waiting device, which is shown ahead of what's new", () => {
		mount(["appUpdate", "waitingDevice"]);
		expect(waiting()).toBeNull();
		expect(showing().update).toBe(true);
		cleanup();
		mount(["waitingDevice", "whatsNew"]);
		expect(waiting()).toBeTruthy();
		expect(showing().whatsNew).toBe(false);
	});
});

describe("VaultListCard", () => {
	it("shows one card, the update first, then what's new, the review ask, the default manager", () => {
		mount();
		expect(showing()).toEqual({
			update: true,
			whatsNew: false,
			mailbox: false,
			support: false,
			review: false,
			defaultManager: false,
		});
		cleanup();
		mount(["whatsNew", "reviewNudge", "defaultManager"]);
		expect(showing()).toEqual({
			update: false,
			whatsNew: true,
			mailbox: false,
			support: false,
			review: false,
			defaultManager: false,
		});
		cleanup();
		mount(["reviewNudge", "defaultManager"]);
		expect(showing()).toEqual({
			update: false,
			whatsNew: false,
			mailbox: false,
			support: false,
			review: true,
			defaultManager: false,
		});
		cleanup();
		mount(["defaultManager"]);
		expect(showing().defaultManager).toBe(true);
	});

	it("leaves the spot empty for the rest of the open once a card is closed", () => {
		mount();
		fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
		expect(showing()).toEqual({
			update: false,
			whatsNew: false,
			mailbox: false,
			support: false,
			review: false,
			defaultManager: false,
		});
		expect(screen.queryByRole("button")).toBeNull();
	});

	it("counts Read more, a review and accepting as acting on the card", () => {
		mount(["whatsNew", "reviewNudge"]);
		fireEvent.click(screen.getByRole("link", { name: /read more/i }));
		expect(screen.queryByText(/Say something nice/)).toBeNull();
		cleanup();
		mount(["reviewNudge", "defaultManager"]);
		fireEvent.click(screen.getByRole("link", { name: /leave a review/i }));
		expect(showing().defaultManager).toBe(false);
		cleanup();
		mount(["defaultManager"]);
		fireEvent.click(screen.getByRole("button", { name: /make default/i }));
		expect(screen.queryByRole("button")).toBeNull();
	});

	it("still runs the card's own action", () => {
		const onClose = vi.fn();
		render(
			<I18nProvider i18n={i18n}>
				<CardSlotProvider>
					<VaultListCard
						cards={{
							appUpdate: null,
							whatsNew: {
								version: "1.42.0",
								notes: { version: "1.42.0", items: [] },
								url: "https://bramble.sh/whats-new/chromium/1.42.0",
								onClose,
							},
							mailboxExpiry: null,
							supportAsk: null,
							reviewNudge: null,
							defaultManager: null,
							waitingDevice: null,
						}}
					/>
				</CardSlotProvider>
			</I18nProvider>,
		);
		fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
		expect(onClose).toHaveBeenCalledOnce();
	});

	it("starts empty-handed again on the next open", () => {
		mount();
		fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
		cleanup();
		mount(["whatsNew"]);
		expect(showing().whatsNew).toBe(true);
	});

	it("puts the donation card after what's new and ahead of the review ask", () => {
		mount(["supportAsk", "reviewNudge", "defaultManager"]);
		expect(showing()).toEqual({
			update: false,
			whatsNew: false,
			mailbox: false,
			support: true,
			review: false,
			defaultManager: false,
		});
		cleanup();
		mount(["whatsNew", "supportAsk"]);
		expect(showing().support).toBe(false);
	});

	it("leaves the spot empty once the donation card is dismissed or followed", () => {
		mount(["supportAsk", "reviewNudge"]);
		fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
		expect(showing().review).toBe(false);
		cleanup();
		mount(["supportAsk", "reviewNudge"]);
		fireEvent.click(screen.getByRole("link", { name: /Donate/ }));
		expect(showing().review).toBe(false);
		expect(showing().support).toBe(false);
	});

	it("puts the mailbox's paid time after what's new and ahead of the donation card", () => {
		mount(["mailboxExpiry", "supportAsk", "reviewNudge"]);
		expect(showing()).toEqual({
			update: false,
			whatsNew: false,
			mailbox: true,
			support: false,
			review: false,
			defaultManager: false,
		});
		cleanup();
		mount(["whatsNew", "mailboxExpiry"]);
		expect(showing().mailbox).toBe(false);
	});

	it("leaves the spot empty once the mailbox card is closed, followed or stopped", async () => {
		mount(["mailboxExpiry", "supportAsk"]);
		fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
		expect(showing().support).toBe(false);
		cleanup();
		mount(["mailboxExpiry", "supportAsk"]);
		fireEvent.click(screen.getByRole("link", { name: /Extend/ }));
		expect(showing().support).toBe(false);
		cleanup();
		mount(["mailboxExpiry", "supportAsk"]);
		fireEvent.click(screen.getByRole("button", { name: "Stop using the mailbox" }));
		expect(screen.getByText("Every device stops syncing through it.")).toBeTruthy();
		expect(screen.queryByRole("link", { name: /Extend/ })).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Stop" }));
		await waitFor(() => expect(showing().mailbox).toBe(false));
		expect(showing().support).toBe(false);
	});
});

describe("the mailbox card", () => {
	const expiry = (over: Partial<MailboxExpiry>): MailboxExpiry => ({
		stage: "ending",
		paidThrough: ENDS,
		buyUrl: "https://bramble.sh/account#123",
		onClose: () => {},
		onStop: async () => {},
		renewal: null,
		appStore: null,
		...over,
	});
	const show = (e: MailboxExpiry) =>
		render(
			<I18nProvider i18n={i18n}>
				<MailboxExpiryCard expiry={e} onBuy={() => {}} />
			</I18nProvider>,
		);

	it("gives the date and where to buy more", () => {
		show(expiry({}));
		expect(screen.getByText("Mailbox active until Dec 8, 2026")).toBeTruthy();
		expect(screen.getByRole("link", { name: /Extend/ }).getAttribute("href")).toBe(
			"https://bramble.sh/account#123",
		);
	});

	it("can't be closed once the time has ended", () => {
		show(expiry({ stage: "ended", onClose: undefined }));
		expect(screen.getByText("Mailbox ended Dec 8, 2026")).toBeTruthy();
		expect(screen.getByRole("link", { name: "Activate" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
		expect(screen.getByRole("button", { name: "Stop using the mailbox" })).toBeTruthy();
	});

	it("with auto-renew on, says when and for how much it renews, in place of the warning", () => {
		show(
			expiry({
				renewal: { months: 12, state: "on", renewsOn: Date.UTC(2026, 11, 1, 12), via: "card" },
			}),
		);
		expect(screen.getByText("Renews on Dec 1, 2026 for $24.00 plus tax")).toBeTruthy();
		expect(screen.queryByText(/Mailbox active until/)).toBeNull();
		expect(screen.getByRole("link", { name: /Manage auto-renew/ }).getAttribute("href")).toBe(
			"https://bramble.sh/account#123",
		);
		expect(screen.queryByRole("button", { name: "Stop using the mailbox" })).toBeNull();
	});

	it("a card that couldn't be charged says it's trying again before the end", () => {
		show(expiry({ renewal: { months: 12, state: "retrying", renewsOn: ENDS, via: "card" } }));
		expect(
			screen.getByText("Your card couldn't be charged. Trying again before the mailbox ends."),
		).toBeTruthy();
		expect(screen.getByText("Mailbox active until Dec 8, 2026")).toBeTruthy();
		expect(screen.getByRole("link", { name: /Manage auto-renew/ })).toBeTruthy();
	});

	it("a card that needs attention says so, with the account page to save another", () => {
		show(expiry({ renewal: { months: 12, state: "needs_card", renewsOn: ENDS, via: "card" } }));
		expect(screen.getByText("Your card needs attention")).toBeTruthy();
		expect(screen.getByRole("link", { name: /Save a card/ }).getAttribute("href")).toBe(
			"https://bramble.sh/account#123",
		);
	});

	it("a stopped auto-renew says so, then warns as usual", () => {
		show(expiry({ renewal: { months: 12, state: "stopped", renewsOn: ENDS, via: "card" } }));
		expect(screen.getByText("Auto-renew stopped: your card was declined")).toBeTruthy();
		expect(screen.getByText("Mailbox active until Dec 8, 2026")).toBeTruthy();
		expect(screen.getByRole("link", { name: /Extend/ })).toBeTruthy();
	});

	it("on iOS, offers the App Store subscription, or Apple's sheet while it retries a renewal", () => {
		const run = vi.fn();
		show(expiry({ buyUrl: null, appStore: { action: "subscribe", run } }));
		expect(screen.queryByRole("link")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Subscribe" }));
		expect(run).toHaveBeenCalledOnce();
		cleanup();
		show(expiry({ buyUrl: null, appStore: { action: "manage", run } }));
		fireEvent.click(screen.getByRole("button", { name: "Manage subscription" }));
		expect(run).toHaveBeenCalledTimes(2);
	});

	it("states the date and nothing more where buying isn't offered", () => {
		show(expiry({ buyUrl: null }));
		expect(screen.queryByRole("link")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Stop using the mailbox" }));
		expect(screen.queryByText(/account page/)).toBeNull();
	});
});
