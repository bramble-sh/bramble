/** @vitest-environment happy-dom */
// An OS credential transfer arriving with more than one vault: the user picks where it lands, and
// it is read only once that vault is the one open. Read earlier, it is checked against whatever
// vault was open, and its one-shot token is spent there.
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../../context/PlatformContext";
import { holdLock } from "../../entry-save";
import { ImportShell } from "./ImportShell";

const { vault, registry } = vi.hoisted(() => ({
	vault: {} as Record<string, unknown>,
	registry: { activeId: "A" as string, vaults: [] as object[] },
}));
const VAULTS = [
	{ id: "A", label: "Personal", createdAt: 1, number: 1 },
	{ id: "B", label: "Work", createdAt: 2, number: 2 },
];

vi.mock("../../../hooks/useVault", async (importOriginal) => ({
	...(await importOriginal<object>()),
	useVault: () => ({ ...vault }),
}));
vi.mock("../../../hooks/useVaultRegistry", () => ({
	useVaultRegistry: () => ({
		activeId: registry.activeId,
		selectVault: () => {},
		vaults: registry.vaults,
	}),
}));

let arrived: (() => void) | null = null;

const exchange = {
	exporterId: "bramble",
	availability: vi.fn(async () => ({ available: true, providerEnabled: true })),
	exportToApp: vi.fn(),
	hasPendingImport: vi.fn(async () => true),
	claimImportToken: vi.fn(async (): Promise<string | null> => null),
	redeemImportToken: vi.fn(async () => ""),
	onImportAvailable: vi.fn((cb: () => void) => {
		arrived = cb;
		return () => {
			arrived = null;
		};
	}),
};

const platform = {
	target: "ios",
	shell: { appName: "Bramble" },
	storage: { getMeta: async () => undefined },
	crypto: {},
	exchange,
} as unknown as Platform;

/** Vault A open, as the app was when the transfer arrived. */
function openOn(id: string) {
	registry.activeId = id;
	Object.assign(vault, { isLocked: false, vaultOpen: true });
}

let switched: (() => void) | null = null;

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
beforeEach(() => {
	vi.clearAllMocks();
	Object.assign(vault, {
		ready: true,
		hasVault: true,
		unlock: vi.fn(),
		// Locks the open vault, then selects the one picked; held until the test lets it finish.
		switchVault: vi.fn(
			(id: string) =>
				new Promise<void>((resolve) => {
					switched = () => {
						registry.activeId = id;
						Object.assign(vault, { isLocked: true, vaultOpen: false });
						resolve();
					};
				}),
		),
		importEntries: vi.fn(),
		openBrambleFile: vi.fn(),
		entries: [],
		files: [],
		describeFile: vi.fn(),
	});
	registry.vaults = VAULTS;
	exchange.hasPendingImport.mockResolvedValue(true);
	openOn("A");
});
afterEach(cleanup);

const ui = () => (
	<I18nProvider i18n={i18n}>
		<PlatformProvider platform={platform}>
			<ImportShell onClose={() => {}} />
		</PlatformProvider>
	</I18nProvider>
);

async function chooser() {
	const view = render(ui());
	await screen.findByText("Choose the vault these items should go into");
	return view;
}

const settle = () => act(async () => {});

it("locks the open vault before the one picked, and reads the transfer once that is open", async () => {
	const view = await chooser();
	fireEvent.click(screen.getByRole("button", { name: /Work/ }));
	await settle();
	expect(vault.switchVault).toHaveBeenCalledWith("B");
	// The old vault is still open until the switch lands: nothing is read against it.
	view.rerender(ui());
	await settle();
	expect(exchange.claimImportToken).not.toHaveBeenCalled();

	await act(async () => switched?.());
	view.rerender(ui());
	await settle();
	expect(exchange.claimImportToken).not.toHaveBeenCalled();

	// The user unlocks the vault they picked.
	openOn("B");
	view.rerender(ui());
	await settle();
	expect(exchange.claimImportToken).toHaveBeenCalledTimes(1);
});

it("lets a running save finish before it locks the open vault, and asks again if that fails", async () => {
	await chooser();
	const failing = holdLock();
	fireEvent.click(screen.getByRole("button", { name: /Work/ }));
	await settle();
	expect(vault.switchVault).not.toHaveBeenCalled();
	await act(async () => failing(false));
	expect(vault.switchVault).not.toHaveBeenCalled();
	await screen.findByText("Choose the vault these items should go into");

	const saving = holdLock();
	fireEvent.click(screen.getByRole("button", { name: /Work/ }));
	await act(async () => saving(true));
	expect(vault.switchVault).toHaveBeenCalledWith("B");
});

it("reads it at once into the vault already open, without locking it", async () => {
	await chooser();
	fireEvent.click(screen.getByRole("button", { name: /Personal/ }));
	await settle();
	expect(vault.switchVault).not.toHaveBeenCalled();
	expect(exchange.claimImportToken).toHaveBeenCalledTimes(1);
});

it("asks again when the switch fails", async () => {
	(vault.switchVault as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("lock failed"));
	await chooser();
	fireEvent.click(screen.getByRole("button", { name: /Work/ }));
	await screen.findByText("Choose the vault these items should go into");
	expect(exchange.claimImportToken).not.toHaveBeenCalled();
});

const TRANSFER = JSON.stringify({
	version: { major: 1, minor: 0 },
	accounts: [
		{
			items: [
				{
					title: "GitHub",
					credentials: [
						{
							type: "basic-auth",
							username: { fieldType: "string", value: "octocat" },
							password: { fieldType: "concealed-string", value: "pw" },
						},
					],
				},
			],
		},
	],
});

const CHOOSE = "Choose the vault these items should go into";

/** The screen opened by hand, with nothing waiting yet. */
async function list() {
	exchange.hasPendingImport.mockResolvedValue(false);
	const view = render(ui());
	await settle();
	expect(screen.queryByText(CHOOSE)).toBeNull();
	exchange.claimImportToken.mockClear();
	exchange.hasPendingImport.mockResolvedValue(true);
	return view;
}

const systemCard = () => screen.getByRole("button", { name: /Another app/ });

it("asks for the vault when the transfer came while the screen was open", async () => {
	await list();
	fireEvent.click(systemCard());
	await screen.findByText(CHOOSE);
	expect(exchange.claimImportToken).not.toHaveBeenCalled();
	fireEvent.click(screen.getByRole("button", { name: /Personal/ }));
	await settle();
	expect(exchange.claimImportToken).toHaveBeenCalledTimes(1);

	// The next one is asked about again.
	fireEvent.click(systemCard());
	await screen.findByText(CHOOSE);
	expect(exchange.claimImportToken).toHaveBeenCalledTimes(1);
});

it("asks as soon as the transfer arrives", async () => {
	await list();
	await act(async () => arrived?.());
	await screen.findByText(CHOOSE);
	expect(exchange.claimImportToken).not.toHaveBeenCalled();
});

it("asks for one that arrived before the unlock, not reading it into the vault unlocked", async () => {
	Object.assign(vault, { isLocked: true, vaultOpen: false });
	const view = await list();
	await act(async () => arrived?.());
	openOn("A");
	view.rerender(ui());
	await settle();
	expect(exchange.claimImportToken).not.toHaveBeenCalled();
	await screen.findByText(CHOOSE);
});

it("reads a late transfer at once with a single vault", async () => {
	registry.vaults = VAULTS.slice(0, 1);
	await list();
	fireEvent.click(systemCard());
	await settle();
	expect(exchange.claimImportToken).toHaveBeenCalledTimes(1);
	expect(screen.queryByText(CHOOSE)).toBeNull();

	// And each later one as it arrives.
	for (const times of [2, 3]) {
		await act(async () => arrived?.());
		await settle();
		expect(exchange.claimImportToken).toHaveBeenCalledTimes(times);
	}
});

it("leaves a file being reviewed on screen when a transfer arrives", async () => {
	exchange.claimImportToken.mockResolvedValueOnce("T");
	exchange.redeemImportToken.mockResolvedValueOnce(TRANSFER);
	await chooser();
	fireEvent.click(screen.getByRole("button", { name: /Personal/ }));
	await screen.findByText(/Attachments don't come with a transfer/);
	await act(async () => arrived?.());
	expect(screen.queryByText(CHOOSE)).toBeNull();
	expect(screen.getByText(/Attachments don't come with a transfer/)).toBeTruthy();
});

it("says a transfer leaves attachments behind, before anything is imported (#321)", async () => {
	exchange.claimImportToken.mockResolvedValueOnce("T");
	exchange.redeemImportToken.mockResolvedValueOnce(TRANSFER);
	await chooser();
	fireEvent.click(screen.getByRole("button", { name: /Personal/ }));
	await screen.findByText(/Attachments don't come with a transfer/);
	expect(vault.importEntries).not.toHaveBeenCalled();
});
