/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../context/PlatformContext";
import { holdLock } from "../entry-save";
import { useVaultTransfer, VaultTransferProvider } from "./useVaultTransfer";

const h = vi.hoisted(() => ({ calls: [] as string[] }));

vi.mock("../../hooks/useVault", () => {
	const actions = {
		readOpenVaultFromDisk: async () => {
			h.calls.push("read");
			return { entries: [], files: [], stamps: new Map() };
		},
		switchVault: async (id: string) => {
			h.calls.push(`switch ${id}`);
		},
	};
	return {
		useVault: () => ({ isLocked: false, conflicts: new Map() }),
		useVaultActions: () => actions,
	};
});
vi.mock("../../hooks/useVaultRegistry", () => ({
	useVaultRegistry: () => ({ activeId: "A", vaults: [], selectVault: () => {} }),
}));
vi.mock("../../hooks/synced-settings", () => ({ useSyncedSettings: () => ({ ready: false }) }));
vi.mock("../components/ui/toast", () => ({ useToast: () => ({ show: () => {} }) }));

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
beforeEach(() => {
	h.calls = [];
});
afterEach(cleanup);

/** Start copying an entry from vault A into B. */
function start() {
	let api: ReturnType<typeof useVaultTransfer> | undefined;
	function Probe() {
		api = useVaultTransfer();
		return null;
	}
	render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={{ storage: {}, crypto: {} } as unknown as Platform}>
				<VaultTransferProvider>
					<Probe />
				</VaultTransferProvider>
			</PlatformProvider>
		</I18nProvider>,
	);
	const started = api!.start({ ids: ["e1"], into: "B", keep: true });
	return { started, pending: () => api!.pending };
}

const settle = () => act(async () => {});

it("reads what it carries once a running save is through, then switches", async () => {
	const release = holdLock();
	const { started } = start();
	await settle();
	expect(h.calls).toEqual([]);
	await act(async () => {
		release(true);
		await started;
	});
	expect(h.calls).toEqual(["read", "switch B"]);
});

it("doesn't start when that save fails, so the entry isn't lost", async () => {
	const release = holdLock();
	const { started, pending } = start();
	const refused = expect(started).rejects.toThrow();
	await act(async () => release(false));
	await refused;
	expect(h.calls).toEqual([]);
	expect(pending()).toBeNull();
});
