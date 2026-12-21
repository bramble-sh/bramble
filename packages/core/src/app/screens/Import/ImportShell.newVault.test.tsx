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
		imported: 1,
		files: 0,
		fromFile: true,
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
		imported: 0,
		error: "disk full",
	});
});
