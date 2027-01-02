/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The field frame pins the UI by browser-set origin, so the tests need a known one.
const EXT_ORIGIN = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
vi.mock("./content-api", () => ({
	api: {
		runtime: {
			id: "abcdefghijklmnopabcdefghijklmnop",
			getURL: (p: string) => `${EXT_ORIGIN}/${p}`,
		},
	},
}));

import type { FrameRelay, RelayRect } from "./frame-relay";
import {
	closeRelayed,
	installRelayClient,
	keyToRelayed,
	relayedHasHighlight,
	relayedPickerIsLive,
	resetRelayClient,
	showRelayed,
} from "./relay-client";

const RECT: RelayRect = { x: 0, y: 8, width: 432, height: 32 };
const MATCHES = [{ id: "card-1", name: "Personal Visa", secondary: "•••• 4242" }];

const handlers = {
	onPick: vi.fn(),
	onPopout: vi.fn(),
	onHighlight: vi.fn(),
	onUseSuggested: vi.fn(),
	onUseAlias: vi.fn(),
	onRegenerate: vi.fn(),
	onNewLogin: vi.fn(),
	onOpenEntry: vi.fn(),
};

type Sent = { message: unknown; targetOrigin: string; transfer?: Transferable[] };

/** A stand-in for the UI document's window: records what the field frame sends it. */
function fakeUiWindow(): Window & { sent: Sent[] } {
	const sent: Sent[] = [];
	return {
		sent,
		postMessage: (message: unknown, targetOrigin: string, transfer?: Transferable[]) =>
			sent.push({ message, targetOrigin, transfer }),
	} as unknown as Window & { sent: Sent[] };
}

function deliver(data: unknown, source: Window | null, origin: string): void {
	window.dispatchEvent(new MessageEvent("message", { data, source, origin }));
}

const settle = () => new Promise((r) => setTimeout(r, 20));

/** The UI document's end of the port the field frame handed `ui`, recording what arrives on it. */
function takePort(ui: ReturnType<typeof fakeUiWindow>): { port: MessagePort; received: unknown[] } {
	const port = ui.sent[0]?.transfer?.[0] as MessagePort | undefined;
	if (!port) throw new Error("no port was handed over");
	const received: unknown[] = [];
	port.onmessage = (e) => received.push(e.data);
	ports.push(port);
	return { port, received };
}
const ports: MessagePort[] = [];

/** The relayId the client minted, read off the anchor it asked the ancestors for. */
function openedRelayId(relay: { open: ReturnType<typeof vi.fn> }): string {
	return relay.open.mock.calls[0]![0] as string;
}

function makeRelay(): FrameRelay & { open: ReturnType<typeof vi.fn> } {
	return {
		isTop: () => false,
		needsRelay: () => true,
		open: vi.fn(),
		close: vi.fn(),
		onAnchor: vi.fn(),
		onClose: vi.fn(),
		dispose: vi.fn(),
	} as unknown as FrameRelay & { open: ReturnType<typeof vi.fn> };
}

let relay: FrameRelay & { open: ReturnType<typeof vi.fn> };

beforeEach(() => {
	vi.clearAllMocks();
	relay = makeRelay();
	installRelayClient(relay, handlers);
});

afterEach(() => {
	resetRelayClient();
	for (const port of ports.splice(0)) port.close();
});

describe("binding the UI", () => {
	it("hands a UI on an extension origin a port, and sends rows only once it answers there", async () => {
		const ui = fakeUiWindow();
		showRelayed(RECT, { kind: "matches", matches: MATCHES, otpOnly: false });
		expect(relayedPickerIsLive()).toBe(false);

		deliver({ __tp: "tp-ui-here", relayId: openedRelayId(relay) }, ui, EXT_ORIGIN);

		// Only the port goes over the window, pinned to the exact origin, never "*".
		expect(ui.sent).toHaveLength(1);
		expect(ui.sent[0]!.targetOrigin).toBe(EXT_ORIGIN);
		expect(ui.sent[0]!.message).toEqual({ type: "UI_CONNECT", relayId: openedRelayId(relay) });
		const { port, received } = takePort(ui);
		await settle();
		expect(relayedPickerIsLive()).toBe(false);
		expect(received).toEqual([]);

		port.postMessage({ type: "UI_CONNECTED" });
		await vi.waitFor(() =>
			expect(received).toEqual([
				expect.objectContaining({ type: "RENDER_MATCHES", matches: MATCHES }),
			]),
		);
		expect(relayedPickerIsLive()).toBe(true);
	});

	it("sends the vaults the rows are grouped under", async () => {
		const ui = fakeUiWindow();
		const vaults = [{ name: "Home", color: "leaf" }, { name: "Work" }];
		const matches = MATCHES.map((m) => ({ ...m, vault: 1 }));
		showRelayed(RECT, { kind: "matches", matches, vaults, otpOnly: false });
		deliver({ __tp: "tp-ui-here", relayId: openedRelayId(relay) }, ui, EXT_ORIGIN);
		const { port, received } = takePort(ui);
		port.postMessage({ type: "UI_CONNECTED" });
		await vi.waitFor(() =>
			expect(received).toEqual([
				expect.objectContaining({ type: "RENDER_MATCHES", matches, vaults }),
			]),
		);
	});

	it("never trusts a UI that took someone else's port", async () => {
		// Page script heard the announcement too and won the race for the UI's port, so the UI
		// never answers on ours: the picker stays dead and the page gets nothing.
		const ui = fakeUiWindow();
		showRelayed(RECT, { kind: "matches", matches: MATCHES, otpOnly: false });
		deliver({ __tp: "tp-ui-here", relayId: openedRelayId(relay) }, ui, EXT_ORIGIN);
		const { received } = takePort(ui);

		deliver({ type: "UI_CONNECTED" }, ui, EXT_ORIGIN);
		deliver({ type: "UI_PICK", entryId: "card-1" }, ui, EXT_ORIGIN);
		await settle();

		expect(relayedPickerIsLive()).toBe(false);
		expect(received).toEqual([]);
		expect(handlers.onPick).not.toHaveBeenCalled();
	});

	it("refuses a page pretending to be the UI", () => {
		const attacker = fakeUiWindow();
		showRelayed(RECT, { kind: "matches", matches: MATCHES, otpOnly: false });

		// Right relayId (the page can read it off the relay chain), wrong origin.
		deliver(
			{ __tp: "tp-ui-here", relayId: openedRelayId(relay) },
			attacker,
			"https://evil.example",
		);

		expect(relayedPickerIsLive()).toBe(false);
		// The decisive assertion: no port was handed to the attacker.
		expect(attacker.sent).toHaveLength(0);
	});

	it("refuses another extension's origin", () => {
		const other = fakeUiWindow();
		showRelayed(RECT, { kind: "matches", matches: MATCHES, otpOnly: false });

		deliver(
			{ __tp: "tp-ui-here", relayId: openedRelayId(relay) },
			other,
			"chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz",
		);

		expect(relayedPickerIsLive()).toBe(false);
		expect(other.sent).toHaveLength(0);
	});

	it("refuses a reply carrying someone else's relayId", () => {
		const ui = fakeUiWindow();
		showRelayed(RECT, { kind: "matches", matches: MATCHES, otpOnly: false });

		deliver({ __tp: "tp-ui-here", relayId: "not-ours" }, ui, EXT_ORIGIN);

		expect(relayedPickerIsLive()).toBe(false);
		expect(ui.sent).toHaveLength(0);
	});

	it("does not rebind once pinned", async () => {
		const ui = fakeUiWindow();
		const usurper = fakeUiWindow();
		showRelayed(RECT, { kind: "matches", matches: MATCHES, otpOnly: false });
		const id = openedRelayId(relay);
		deliver({ __tp: "tp-ui-here", relayId: id }, ui, EXT_ORIGIN);

		deliver({ __tp: "tp-ui-here", relayId: id }, usurper, EXT_ORIGIN);
		deliver({ type: "UI_PICK", entryId: "card-1" }, usurper, EXT_ORIGIN);
		await settle();

		expect(usurper.sent).toHaveLength(0);
		expect(ui.sent).toHaveLength(1);
		expect(handlers.onPick).not.toHaveBeenCalled();
	});
});

describe("honouring a pick", () => {
	async function bind(): Promise<{ port: MessagePort; received: unknown[] }> {
		const ui = fakeUiWindow();
		showRelayed(RECT, { kind: "matches", matches: MATCHES, otpOnly: false });
		deliver({ __tp: "tp-ui-here", relayId: openedRelayId(relay) }, ui, EXT_ORIGIN);
		const end = takePort(ui);
		end.port.postMessage({ type: "UI_CONNECTED" });
		await vi.waitFor(() => expect(relayedPickerIsLive()).toBe(true));
		return end;
	}

	it("accepts a pick on the port for a rendered entry", async () => {
		const { port } = await bind();

		port.postMessage({ type: "UI_PICK", entryId: "card-1" });

		await vi.waitFor(() => expect(handlers.onPick).toHaveBeenCalledWith("card-1", false));
	});

	it("drops a pick for an entry that was never rendered", async () => {
		// The UI document is reachable by anything in the tab, so a relabelled row must
		// not be able to name an entry we did not offer.
		const { port } = await bind();

		port.postMessage({ type: "UI_PICK", entryId: "some-other-entry" });
		await settle();

		expect(handlers.onPick).not.toHaveBeenCalled();
	});

	it("relays the new-login row from the port, and only from it (#213)", async () => {
		const { port } = await bind();
		port.postMessage({ type: "UI_NEW_LOGIN" });
		await vi.waitFor(() => expect(handlers.onNewLogin).toHaveBeenCalledTimes(1));
		deliver({ type: "UI_NEW_LOGIN" }, window, location.origin);
		await settle();
		expect(handlers.onNewLogin).toHaveBeenCalledTimes(1);
	});

	it("forwards an open-entry request only for a rendered id", async () => {
		const { port } = await bind();

		port.postMessage({ type: "UI_OPEN_ENTRY", entryId: "card-1" });
		await vi.waitFor(() => expect(handlers.onOpenEntry).toHaveBeenCalledWith("card-1"));

		handlers.onOpenEntry.mockClear();
		port.postMessage({ type: "UI_OPEN_ENTRY", entryId: "some-other-entry" });
		await settle();
		expect(handlers.onOpenEntry).not.toHaveBeenCalled();
	});

	it("drops picks and pop-outs posted on the window, even from the UI's own window", async () => {
		await bind();
		const page = fakeUiWindow();

		deliver({ type: "UI_PICK", entryId: "card-1" }, page, "https://merchant.example");
		deliver({ type: "UI_PICK", entryId: "card-1" }, page, EXT_ORIGIN);
		deliver({ type: "UI_POPOUT" }, page, EXT_ORIGIN);
		await settle();

		expect(handlers.onPick).not.toHaveBeenCalled();
		expect(handlers.onPopout).not.toHaveBeenCalled();
	});

	it("stops honouring picks once the picker is closed", async () => {
		const { port } = await bind();
		closeRelayed();

		port.postMessage({ type: "UI_PICK", entryId: "card-1" });
		await settle();

		expect(handlers.onPick).not.toHaveBeenCalled();
		expect(relay.close).toHaveBeenCalled();
	});

	it("clears the rendered set when the vault locks mid-session", async () => {
		const { port, received } = await bind();
		showRelayed(RECT, { kind: "locked" });
		await vi.waitFor(() => expect(received).toContainEqual({ type: "RENDER_LOCKED" }));

		port.postMessage({ type: "UI_PICK", entryId: "card-1" });
		await settle();

		expect(handlers.onPick).not.toHaveBeenCalled();
	});
});

describe("the keyboard", () => {
	async function bind(render: Parameters<typeof showRelayed>[1]) {
		const ui = fakeUiWindow();
		showRelayed(RECT, render);
		deliver({ __tp: "tp-ui-here", relayId: openedRelayId(relay) }, ui, EXT_ORIGIN);
		const end = takePort(ui);
		end.port.postMessage({ type: "UI_CONNECTED" });
		await vi.waitFor(() => expect(relayedPickerIsLive()).toBe(true));
		return end;
	}

	it("lets Enter pick straight after an arrow, before the UI says a row is lit", async () => {
		await bind({ kind: "matches", matches: MATCHES, otpOnly: false });
		expect(relayedHasHighlight()).toBe(false);

		keyToRelayed("ArrowDown");

		expect(relayedHasHighlight()).toBe(true);
	});

	it("lights nothing in a list with no rows to move through", async () => {
		await bind({ kind: "matches", matches: [], otpOnly: false });

		keyToRelayed("ArrowDown");

		expect(relayedHasHighlight()).toBe(false);
	});

	it("forgets the highlight on a new render, and when the UI or a close says so", async () => {
		const { port, received } = await bind({ kind: "matches", matches: MATCHES, otpOnly: false });
		keyToRelayed("ArrowDown");
		showRelayed(RECT, { kind: "matches", matches: MATCHES, otpOnly: false });
		await vi.waitFor(() =>
			expect(
				received.filter((m) => (m as { type: string }).type === "RENDER_MATCHES"),
			).toHaveLength(2),
		);
		expect(relayedHasHighlight()).toBe(false);

		keyToRelayed("ArrowDown");
		port.postMessage({ type: "UI_HIGHLIGHT", active: false });
		await vi.waitFor(() => expect(handlers.onHighlight).toHaveBeenCalled());
		expect(relayedHasHighlight()).toBe(false);

		keyToRelayed("ArrowDown");
		closeRelayed();
		expect(relayedHasHighlight()).toBe(false);
	});
});
