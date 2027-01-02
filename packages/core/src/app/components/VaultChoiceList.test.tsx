/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../context/PlatformContext";
import { clearOverrides, setOverride } from "../../dev-flags";
import { ToastProvider } from "./ui/toast";
import { VaultChoiceList } from "./VaultChoiceList";

const h = vi.hoisted(() => ({ lockVault: vi.fn(async (_id: string) => {}) }));

vi.mock("../../hooks/useVaultRegistry", () => ({
	useVaultRegistry: () => ({
		activeId: "v1",
		vaults: [
			{ id: "v1", label: "Family", createdAt: 1, number: 1 },
			{ id: "v2", label: "Work", createdAt: 2, number: 2 },
		],
	}),
}));

vi.mock("../../hooks/useVault", () => ({ useVaultActions: () => ({ lockVault: h.lockVault }) }));

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
afterEach(() => {
	cleanup();
	clearOverrides();
	h.lockVault.mockReset();
});

const device = (publicKey: string) => ({
	id: publicKey,
	publicKey,
	label: publicKey,
	addedAt: 1,
	hlc: { wall: 1, counter: 0, node: publicKey },
});

it("says which vaults sync, with how many devices and when, and which stay on this device", async () => {
	const at = Date.now() - 5 * 60_000;
	const meta = new Map<string, unknown>([
		[
			"sync.group:v1",
			{ groupKey: "g", roster: { devices: ["me", "phone", "laptop"].map(device), revoked: [] } },
		],
		["sync.lastSyncedAt:v1", at],
		// Direct sync didn't start, but the mailbox carries it (#446).
		["sync.stopped:v1", "relay"],
		["mailbox.status:v1", { status: "synced", at }],
	]);
	const platform = {
		storage: { getMeta: async (k: string) => meta.get(k) },
		crypto: {},
	} as unknown as Platform;
	render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={platform}>
				<VaultChoiceList onSelect={() => {}} />
			</PlatformProvider>
		</I18nProvider>,
	);
	const rows = screen.getAllByTestId("vault-row");
	await waitFor(() => expect(rows[0]!.textContent).toContain("Synced · 3 devices · 5 minutes ago"));
	expect(rows[1]!.textContent).toContain("This device only");
	expect(rows.map((r) => r.textContent).join()).not.toContain("Created on");
});

/** v1 on screen and v2 open behind it. */
function severalOpen(props: Partial<ComponentProps<typeof VaultChoiceList>> = {}) {
	const open = new Set(["v1", "v2"]);
	const closed = new Map<string, () => void>();
	const close = (id: string) => {
		open.delete(id);
		closed.get(id)?.();
	};
	const platform = {
		storage: { getMeta: async () => undefined },
		crypto: {
			withVault: (id: string) => ({
				closeVault: async () => {},
				isLocked: async () => !open.has(id),
				onExternalLock: (cb: () => void) => {
					const before = closed.get(id);
					closed.set(id, () => {
						before?.();
						cb();
					});
					return () => {};
				},
			}),
		},
	} as unknown as Platform;
	render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={platform}>
				<ToastProvider>
					<VaultChoiceList onSelect={() => {}} {...props} />
				</ToastProvider>
			</PlatformProvider>
		</I18nProvider>,
	);
	return { rows: screen.getAllByTestId("vault-row"), close };
}

it("says which vaults are still open behind the one on screen, until they close", async () => {
	const { rows, close } = severalOpen();
	await waitFor(() => expect(rows[1]!.textContent).toContain("This device only"));
	expect(rows[1]!.textContent).not.toContain("Unlocked");

	act(() => void setOverride("severalVaults", true));
	await waitFor(() => expect(rows[1]!.textContent).toContain("Unlocked · This device only"));
	expect(rows[0]!.textContent).toContain("This device only");
	expect(rows[0]!.textContent).not.toContain("Unlocked");

	close("v2");
	await waitFor(() => expect(rows[1]!.textContent).not.toContain("Unlocked"));
});

it("locks an open vault from its row in the picker, which goes once it is locked", async () => {
	const { close } = severalOpen({ lockable: true });
	const button = () => screen.queryByRole("button", { name: "Lock Work" });
	await act(async () => {});
	expect(button()).toBeNull();

	act(() => void setOverride("severalVaults", true));
	h.lockVault.mockImplementation(async (id: string) => close(id));
	fireEvent.click(await screen.findByRole("button", { name: "Lock Work" }));
	await waitFor(() => expect(button()).toBeNull());
	expect(h.lockVault).toHaveBeenCalledExactlyOnceWith("v2");
});

it("offers no lock where rows pick a vault to delete, or to put entries in", async () => {
	setOverride("severalVaults", true);
	severalOpen({ lockable: true, deleting: true });
	severalOpen();
	await waitFor(() => expect(screen.getAllByText(/Unlocked/)).toHaveLength(2));
	expect(screen.queryByRole("button", { name: /^Lock/ })).toBeNull();
});

it("says so when the lock fails, since the vault is still open", async () => {
	setOverride("severalVaults", true);
	severalOpen({ lockable: true });
	h.lockVault.mockRejectedValueOnce(new Error("no answer"));
	fireEvent.click(await screen.findByRole("button", { name: "Lock Work" }));
	expect(await screen.findByText("Couldn't lock Work.")).toBeTruthy();
});
