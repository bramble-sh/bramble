/** @vitest-environment happy-dom */
// Setup's import, into a vault it creates: the file is weighed against that new vault, not the
// one that happens to be open, and nothing is written until the app has moved to the new vault.
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../../context/PlatformContext";
import type { ImportResult } from "../../../import/types";
import { loginEntry } from "../../../test/vault-fixtures";
import { ImportShell, type NewVaultImport } from "./ImportShell";

const STRONG = "Zx9-mQ2-vLp7-wK4-tR8";

const { parseOffThread, vault } = vi.hoisted(() => ({
	parseOffThread: vi.fn(),
	vault: {
		hasVault: true,
		isLocked: false,
		vaultOpen: true,
		activeId: "A" as string | null,
		entries: [] as unknown[],
		importEntries: (() => {}) as (...args: unknown[]) => Promise<unknown>,
	},
}));
vi.mock("../../../import/parse-off-thread", async (importOriginal) => ({
	...(await importOriginal<object>()),
	parseOffThread,
}));
vi.mock("../../../hooks/useVault", async (importOriginal) => ({
	...(await importOriginal<object>()),
	useVault: () => ({
		ready: true,
		hasVault: vault.hasVault,
		isLocked: vault.isLocked,
		vaultOpen: vault.vaultOpen,
		unlock: vi.fn(),
		switchVault: vi.fn(),
		importEntries: (...args: unknown[]) => vault.importEntries(...args),
		openBrambleFile: vi.fn(),
		entries: vault.entries,
		files: [],
		describeFile: vi.fn(),
	}),
}));
vi.mock("../../../hooks/useVaultRegistry", () => ({
	useVaultRegistry: () => ({
		activeId: vault.activeId,
		selectVault: () => {},
		vaults: [{ id: "A", label: "Personal", createdAt: 1, number: 1 }],
	}),
}));

const platform = {
	target: "chromium",
	shell: { appName: "Bramble" },
	storage: { getMeta: async () => undefined },
	crypto: {},
} as unknown as Platform;

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
beforeEach(() => {
	parseOffThread.mockReset();
	Object.assign(vault, {
		hasVault: true,
		isLocked: false,
		vaultOpen: true,
		activeId: "A",
		entries: [],
		importEntries: vi.fn(async () => []),
	});
});
afterEach(cleanup);

function target() {
	return {
		adding: true,
		newColor: "leaf",
		create: vi.fn<NewVaultImport["create"]>(async () => ({
			vaultId: "B",
			recoveryCode: "CODE-1234",
		})),
		onDone: vi.fn<NewVaultImport["onDone"]>(),
	} satisfies NewVaultImport;
}

const tree = (into: NewVaultImport) => (
	<I18nProvider i18n={i18n}>
		<PlatformProvider platform={platform}>
			<ImportShell into={into} />
		</PlatformProvider>
	</I18nProvider>
);

/** Picks a Google Password Manager CSV, parsed as `res`. */
function pick(view: ReturnType<typeof render>, res: ImportResult) {
	parseOffThread.mockResolvedValueOnce(res);
	const row = [...view.container.querySelectorAll("label")].find((l) =>
		l.textContent?.includes("Google Password Manager"),
	);
	const input = row?.querySelector("input[type=file]") as HTMLInputElement;
	const file = new File(["name,url,username,password,note\n"], "export.csv", { type: "text/csv" });
	fireEvent.change(input, { target: { files: [file] } });
}

const oneLogin = (): ImportResult => ({
	imported: [loginEntry("Bank")],
	byType: { login: 1 },
	skipped: 0,
	warnings: [],
});

it("offers what the open vault already holds: the new vault holds nothing", async () => {
	vault.entries = [{ ...loginEntry("Bank"), id: "e1" }];
	pick(render(tree(target())), oneLogin());
	expect(await screen.findByText(/items ready to import/)).toBeTruthy();
	expect(screen.queryByText(/already in your vault/)).toBeNull();
});

it("reads the file with no vault on the device, and none unlocked", async () => {
	Object.assign(vault, { hasVault: false, isLocked: true, vaultOpen: false, activeId: null });
	pick(render(tree(target())), oneLogin());
	expect(await screen.findByLabelText("Master password")).toBeTruthy();
	expect(screen.queryByText(/You need a vault/)).toBeNull();
});

it("writes into the vault it created only once the app has moved to it", async () => {
	const into = target();
	const view = render(tree(into));
	pick(view, oneLogin());
	fireEvent.change(await screen.findByLabelText(/Vault name/), { target: { value: "Bank" } });
	fireEvent.change(screen.getByLabelText("Master password"), { target: { value: STRONG } });
	fireEvent.change(screen.getByLabelText("Confirm master password"), { target: { value: STRONG } });
	fireEvent.click(screen.getByRole("button", { name: "Create vault" }));
	await vi.waitFor(() => expect(into.create).toHaveBeenCalledWith(STRONG, "Bank", "leaf"));

	// Still on the vault that was open: a write now would land in it.
	view.rerender(tree(into));
	expect(vault.importEntries).not.toHaveBeenCalled();

	vault.activeId = "B";
	view.rerender(tree(into));
	await vi.waitFor(() => expect(into.onDone).toHaveBeenCalledTimes(1));
	expect(vault.importEntries).toHaveBeenCalledTimes(1);
	expect(into.onDone.mock.calls[0]?.[0]).toMatchObject({
		recoveryCode: "CODE-1234",
		vaults: [{ imported: 1, files: 0 }],
	});
});

it("hands back the emergency code with the reason when the write fails", async () => {
	vault.importEntries = vi.fn(async () => {
		throw new Error("disk full");
	});
	vault.activeId = "B";
	const into = target();
	pick(render(tree(into)), oneLogin());
	fireEvent.change(await screen.findByLabelText("Master password"), { target: { value: STRONG } });
	fireEvent.change(screen.getByLabelText("Confirm master password"), { target: { value: STRONG } });
	fireEvent.click(screen.getByRole("button", { name: "Create vault" }));
	await vi.waitFor(() => expect(into.onDone).toHaveBeenCalledTimes(1));
	expect(into.onDone.mock.calls[0]?.[0]).toMatchObject({
		recoveryCode: "CODE-1234",
		vaults: [{ imported: 0 }],
		error: "disk full",
	});
});

/** An export with two vaults: Personal holds Bank and Diary, Work holds VPN. */
function twoVaults(): ImportResult {
	const bank = { ...loginEntry("Bank"), tags: ["Personal"] };
	const diary = { ...loginEntry("Diary"), tags: ["Personal"] };
	const vpn = { ...loginEntry("VPN"), tags: ["Work"] };
	return {
		imported: [bank, diary, vpn],
		byType: { login: 3 },
		skipped: 0,
		warnings: [],
		vaults: [
			{ name: "Personal", items: [bank, diary], tag: "Personal" },
			{ name: "Work", items: [vpn], tag: "Work" },
		],
	};
}

it("makes a vault of each of the export's vaults, one after another, under one code", async () => {
	const into = target();
	into.create
		.mockResolvedValueOnce({ vaultId: "B", recoveryCode: "CODE-1234" })
		.mockResolvedValueOnce({ vaultId: "C", recoveryCode: "CODE-1234" });
	const view = render(tree(into));
	pick(view, twoVaults());
	expect(await screen.findByText(/This export has 2 vaults/)).toBeTruthy();
	// Several vaults keep the export's names: no name to type.
	expect(screen.queryByLabelText(/Vault name/)).toBeNull();
	fireEvent.change(screen.getByLabelText("Master password"), { target: { value: STRONG } });
	fireEvent.change(screen.getByLabelText("Confirm master password"), { target: { value: STRONG } });
	fireEvent.click(screen.getByRole("button", { name: "Create vault" }));
	await vi.waitFor(() => expect(into.create).toHaveBeenCalledTimes(1));
	expect(into.create.mock.calls[0]).toEqual([STRONG, "Personal", "leaf"]);

	vault.activeId = "B";
	view.rerender(tree(into));
	await vi.waitFor(() => expect(into.create).toHaveBeenCalledTimes(2));
	expect(into.create.mock.calls[1]).toEqual([STRONG, "Work", undefined, "CODE-1234"]);
	const writes = (vault.importEntries as ReturnType<typeof vi.fn>).mock.calls;
	expect(writes).toHaveLength(1);
	// Personal's own tag comes off: the vault's name says it now.
	const first = (writes[0]?.[0] ?? []) as { name: string; tags?: string[] }[];
	expect(first.map((e) => e.name)).toEqual(["Bank", "Diary"]);
	expect(first.flatMap((e) => e.tags ?? [])).not.toContain("Personal");

	vault.activeId = "C";
	view.rerender(tree(into));
	await vi.waitFor(() => expect(into.onDone).toHaveBeenCalledTimes(1));
	expect(writes).toHaveLength(2);
	const second = (writes[1]?.[0] ?? []) as { name: string }[];
	expect(second.map((e) => e.name)).toEqual(["VPN"]);
	expect(into.onDone.mock.calls[0]?.[0]).toMatchObject({
		recoveryCode: "CODE-1234",
		vaults: [
			{ name: "Personal", imported: 2 },
			{ name: "Work", imported: 1 },
		],
	});
});

it("leaves a vault the user unticks out, and names a lone vault after the export's", async () => {
	vault.activeId = "B";
	const into = target();
	pick(render(tree(into)), twoVaults());
	fireEvent.click(await screen.findByRole("checkbox", { name: /Personal/ }));
	expect(screen.getByText("1")).toBeTruthy();
	// One vault left: its name can be typed, and is the export's until it is.
	fireEvent.change(screen.getByLabelText("Master password"), { target: { value: STRONG } });
	fireEvent.change(screen.getByLabelText("Confirm master password"), { target: { value: STRONG } });
	fireEvent.click(screen.getByRole("button", { name: "Create vault" }));
	await vi.waitFor(() => expect(into.onDone).toHaveBeenCalledTimes(1));
	expect(into.create.mock.calls).toEqual([[STRONG, "Work", "leaf"]]);
	expect(into.onDone.mock.calls[0]?.[0]).toMatchObject({ vaults: [{ name: "Work", imported: 1 }] });
});

// The same login kept in two of the export's vaults is in each of the vaults setup makes.
it("puts a login the export kept in two vaults into both", async () => {
	const into = target();
	into.create
		.mockResolvedValueOnce({ vaultId: "B", recoveryCode: "CODE-1234" })
		.mockResolvedValueOnce({ vaultId: "C", recoveryCode: "CODE-1234" });
	const view = render(tree(into));
	const bank = loginEntry("Bank");
	const shared = loginEntry("Bank");
	pick(view, {
		imported: [bank, shared],
		byType: { login: 2 },
		skipped: 0,
		warnings: [],
		vaults: [
			{ name: "Personal", items: [bank] },
			{ name: "Work", items: [shared] },
		],
	});
	expect(await screen.findByText(/This export has 2 vaults/)).toBeTruthy();
	fireEvent.change(screen.getByLabelText("Master password"), { target: { value: STRONG } });
	fireEvent.change(screen.getByLabelText("Confirm master password"), { target: { value: STRONG } });
	fireEvent.click(screen.getByRole("button", { name: "Create vault" }));
	await vi.waitFor(() => expect(into.create).toHaveBeenCalledTimes(1));
	vault.activeId = "B";
	view.rerender(tree(into));
	await vi.waitFor(() => expect(into.create).toHaveBeenCalledTimes(2));
	vault.activeId = "C";
	view.rerender(tree(into));
	await vi.waitFor(() => expect(into.onDone).toHaveBeenCalledTimes(1));
	const writes = (vault.importEntries as ReturnType<typeof vi.fn>).mock.calls;
	expect(writes.map((w) => (w[0] as { name: string }[]).map((e) => e.name))).toEqual([
		["Bank"],
		["Bank"],
	]);
});

// Both apps let two vaults share a name; ticking one off leaves the other.
it("tells two vaults of the same name apart", async () => {
	vault.activeId = "B";
	const into = target();
	const forum = loginEntry("Forum");
	const bank = loginEntry("Bank");
	pick(render(tree(into)), {
		imported: [bank, forum],
		byType: { login: 2 },
		skipped: 0,
		warnings: [],
		vaults: [
			{ name: "Personal", items: [bank] },
			{ name: "Personal", items: [forum] },
		],
	});
	const [, second] = await screen.findAllByRole("checkbox", { name: /Personal/ });
	if (!second) throw new Error("no second Personal");
	fireEvent.click(second);
	fireEvent.change(screen.getByLabelText("Master password"), { target: { value: STRONG } });
	fireEvent.change(screen.getByLabelText("Confirm master password"), { target: { value: STRONG } });
	fireEvent.click(screen.getByRole("button", { name: "Create vault" }));
	await vi.waitFor(() => expect(into.onDone).toHaveBeenCalledTimes(1));
	const writes = (vault.importEntries as ReturnType<typeof vi.fn>).mock.calls;
	expect(writes.map((w) => (w[0] as { name: string }[]).map((e) => e.name))).toEqual([["Bank"]]);
});

it("has nothing to create with every vault left out", async () => {
	pick(render(tree(target())), twoVaults());
	fireEvent.click(await screen.findByRole("checkbox", { name: /Personal/ }));
	fireEvent.click(screen.getByRole("checkbox", { name: /Work/ }));
	expect((screen.getByRole("button", { name: "Create vault" }) as HTMLButtonElement).disabled).toBe(
		true,
	);
});
