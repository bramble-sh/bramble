import { ACTIVE_VAULT_KEY } from "@core/sync/host/roster-host";
import { beforeEach, expect, it, vi } from "vitest";

// Sync and the mailbox serve one vault at a time. Switching to a vault that is open already has no
// unlock to start them for it, so the shell says it opened.

const h = vi.hoisted(() => ({
	meta: new Map<string, unknown>(),
	open: new Set<string>(),
	order: [] as string[],
}));

vi.mock("../sync/sync-manager", async () => ({
	...Object.fromEntries(
		[
			"approveEnrollment",
			"claimShortCode",
			"getPendingEnrollApproval",
			"onSyncEvent",
			"onSyncStatus",
			"resetSyncState",
			"restartSync",
			"signRoster",
			"startEnrollInvite",
			"startEnrollJoin",
			"stopEnrollInvite",
			"stopSync",
			"syncAdmissionPublicKey",
			"syncAdmissionSign",
			"syncDevicePublicKey",
			"syncSigningPublicKey",
		].map((name) => [name, () => {}]),
	),
	ACTIVE_VAULT_KEY: "active-vault",
	retargetActiveVault: async (id: string | null) => void h.order.push(`retarget ${id}`),
}));
vi.mock("../sync/mailbox", () => ({
	mailboxDriver: {},
	mailboxVaultSwitching: (id: string | null) => h.order.push(`mailbox ${id}`),
}));
vi.mock("./crypto", () => ({
	mobileCrypto: {},
	cryptoFor: (id: string) => ({ isLocked: async () => !h.open.has(id) }),
}));
vi.mock("./storage", () => ({
	mobileStorage: {
		getMeta: async (key: string) => h.meta.get(key),
		setMeta: async (key: string, value: unknown) => {
			h.meta.set(key, value);
			h.order.push(`record ${value}`);
		},
		removeMeta: async (key: string) => void h.meta.delete(key),
	},
}));

const { mobileShell } = await import("./shell");
const { onVaultOpened } = await import("./vault-session");
onVaultOpened((id) => h.order.push(`opened ${id}`));

const activate = async (id: string | null) => {
	h.order = [];
	await mobileShell.setActiveVault?.(id);
	return h.order;
};

beforeEach(() => {
	h.meta = new Map([[ACTIVE_VAULT_KEY, "v1"]]);
	h.open = new Set(["v1"]);
});

it("starts sync for an open vault switched to, once the old one's has stopped", async () => {
	h.open.add("v2");
	expect(await activate("v2")).toEqual(["mailbox v2", "retarget v2", "record v2", "opened v2"]);
	expect(await activate("v2")).not.toContain("opened v2");
});

it("leaves a locked vault's to its unlock", async () => {
	expect(await activate("v2")).toEqual(["mailbox v2", "retarget v2", "record v2"]);
});

it("says nothing for the vault it already follows, or for none", async () => {
	expect(await activate("v1")).not.toContain("opened v1");
	expect(await activate(null)).toEqual(["mailbox null", "retarget null"]);
});
