/** @vitest-environment happy-dom */
import { act, cleanup, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../context/PlatformContext";
import { type SyncedSettingsAccess, SyncedSettingsContext } from "../../hooks/synced-settings";
import type { SyncedSettings } from "../../sync";
import { ThemeProvider } from "./useTheme";
import {
	useRenameVault,
	useSetVaultColor,
	useSetVaultPalette,
	useShowVaultInProvider,
	useShowVaultPalette,
	useVaultIdentitySync,
	VAULT_COLOR_KEY,
	VAULT_NAME_KEY,
	VAULT_PALETTE_KEY,
} from "./useVaultName";

// The vault's name rides sync; the registry holds the copy shown while locked. These pin which
// side wins when they differ, and that nothing moves while the vault is locked.

const h = vi.hoisted(() => ({
	label: "",
	color: undefined as string | undefined,
	palette: undefined as string | undefined,
	activeId: "v1" as string | undefined,
	ready: true,
	others: [] as { id: string; label: string; createdAt: number; color?: string }[],
	calls: [] as string[],
}));

vi.mock("../../hooks/useVaultRegistry", () => ({
	useVaultRegistry: () => ({
		activeId: h.activeId,
		ready: h.ready,
		vaults: [
			{ id: "v1", label: h.label, createdAt: 1, color: h.color, palette: h.palette },
			...h.others,
		],
		rename: async (label: string) => {
			h.calls.push(`rename:${label}`);
		},
		recolor: async (color?: string) => {
			h.calls.push(`recolor:${color}`);
		},
		repalette: async (palette?: string) => {
			h.calls.push(`repalette:${palette}`);
		},
	}),
}));

const stamp = { wall: 5, counter: 0, node: "phone" };

function access(settings: SyncedSettings | undefined, ready = true): SyncedSettingsAccess {
	return {
		settings,
		ready,
		set: async (key, value) => {
			h.calls.push(`set:${key}=${String(value)}`);
		},
	};
}

function mount(value: SyncedSettingsAccess, child: ReactNode) {
	render(<SyncedSettingsContext.Provider value={value}>{child}</SyncedSettingsContext.Provider>);
}

function Sync() {
	useVaultIdentitySync();
	return null;
}

beforeEach(() => {
	h.label = "";
	h.color = undefined;
	h.palette = undefined;
	h.activeId = "v1";
	h.ready = true;
	h.others = [];
	h.calls = [];
});
afterEach(cleanup);

describe("useVaultIdentitySync: the name", () => {
	it("adopts the name another device synced", async () => {
		h.label = "Vault on this phone";
		mount(access({ [VAULT_NAME_KEY]: { hlc: stamp, value: "Family" } }), <Sync />);
		await waitFor(() => expect(h.calls).toEqual(["rename:Family"]));
	});

	it("publishes a name given before names synced, once", async () => {
		h.label = "Work";
		mount(access(undefined), <Sync />);
		await waitFor(() => expect(h.calls).toEqual([`set:${VAULT_NAME_KEY}=Work`]));
	});

	it("leaves an unnamed vault unnamed when nothing was synced", async () => {
		mount(access(undefined), <Sync />);
		await new Promise((r) => setTimeout(r, 10));
		expect(h.calls).toEqual([]);
	});

	it("does nothing while the vault is locked", async () => {
		h.label = "Work";
		mount(access({ [VAULT_NAME_KEY]: { hlc: stamp, value: "Family" } }, false), <Sync />);
		await new Promise((r) => setTimeout(r, 10));
		expect(h.calls).toEqual([]);
	});

	it("reads a cleared name as unnamed, not as never synced", async () => {
		h.label = "Work";
		mount(access({ [VAULT_NAME_KEY]: { hlc: stamp, value: null } }), <Sync />);
		await waitFor(() => expect(h.calls).toEqual(["rename:"]));
	});

	it("stays put when the two agree", async () => {
		h.label = "Family";
		mount(access({ [VAULT_NAME_KEY]: { hlc: stamp, value: "Family" } }), <Sync />);
		await new Promise((r) => setTimeout(r, 10));
		expect(h.calls).toEqual([]);
	});
});

describe("useVaultIdentitySync: the colour", () => {
	const named = (value: unknown) => ({ [VAULT_COLOR_KEY]: { hlc: stamp, value } });

	it("adopts the colour another device synced", async () => {
		mount(access(named("sky")), <Sync />);
		await waitFor(() => expect(h.calls).toEqual(["recolor:sky"]));
	});

	it("gives the only vault on the device no colour", async () => {
		mount(access({}), <Sync />);
		await new Promise((r) => setTimeout(r, 10));
		expect(h.calls).toEqual([]);
	});

	it("gives the first vault the colour picked for it on the welcome screen, once", async () => {
		localStorage.setItem("vault-first-color", "teal");
		mount(access({}), <Sync />);
		await waitFor(() => expect(h.calls).toEqual([`set:${VAULT_COLOR_KEY}=teal`, "recolor:teal"]));
		expect(localStorage.getItem("vault-first-color")).toBeNull();
	});

	it("doesn't give a later vault the first vault's pick", async () => {
		localStorage.setItem("vault-first-color", "teal");
		h.others = [{ id: "v2", label: "", createdAt: 2, color: "berry" }];
		mount(access({}), <Sync />);
		await waitFor(() => expect(h.calls).toEqual([`set:${VAULT_COLOR_KEY}=leaf`, "recolor:leaf"]));
		localStorage.removeItem("vault-first-color");
	});

	it("publishes a colour the only vault already has", async () => {
		h.color = "sky";
		mount(access({}), <Sync />);
		await waitFor(() => expect(h.calls).toEqual([`set:${VAULT_COLOR_KEY}=sky`, "recolor:sky"]));
	});

	it("once there is a second vault, picks the first colour the others don't use", async () => {
		h.others = [{ id: "v2", label: "", createdAt: 2, color: "berry" }];
		mount(access({}), <Sync />);
		await waitFor(() => expect(h.calls).toEqual([`set:${VAULT_COLOR_KEY}=leaf`, "recolor:leaf"]));
	});

	it("publishes a colour this device already had rather than picking another", async () => {
		h.color = "rose";
		h.others = [{ id: "v2", label: "", createdAt: 2 }];
		mount(access({}), <Sync />);
		await waitFor(() => expect(h.calls).toEqual([`set:${VAULT_COLOR_KEY}=rose`, "recolor:rose"]));
	});

	it("reads a malformed colour as none, and doesn't pick one over it", async () => {
		h.color = "sky";
		h.others = [{ id: "v2", label: "", createdAt: 2 }];
		mount(access(named("pink")), <Sync />);
		await waitFor(() => expect(h.calls).toEqual(["recolor:undefined"]));
	});

	it("does nothing while the vault is locked", async () => {
		h.others = [{ id: "v2", label: "", createdAt: 2 }];
		mount(access(named("sky"), false), <Sync />);
		await new Promise((r) => setTimeout(r, 10));
		expect(h.calls).toEqual([]);
	});
});

describe("useSetVaultColor", () => {
	it("writes the synced colour before the registry", async () => {
		let set: ((c: "teal") => Promise<void>) | undefined;
		function Grab() {
			set = useSetVaultColor();
			return null;
		}
		mount(access({}), <Grab />);
		await set?.("teal");
		expect(h.calls).toEqual([`set:${VAULT_COLOR_KEY}=teal`, "recolor:teal"]);
	});
});

describe("useRenameVault", () => {
	it("writes the synced name before the registry, so the sync can't put the old one back", async () => {
		let rename: ((name: string) => Promise<void>) | undefined;
		function Grab() {
			rename = useRenameVault();
			return null;
		}
		mount(access({}), <Grab />);
		await rename?.("Household");
		expect(h.calls).toEqual([`set:${VAULT_NAME_KEY}=Household`, "rename:Household"]);
	});
});

describe("useVaultIdentitySync: the palette", () => {
	const chosen = (value: unknown) => ({ [VAULT_PALETTE_KEY]: { hlc: stamp, value } });

	it("adopts the palette another device synced", async () => {
		mount(access(chosen("catppuccin-frappe")), <Sync />);
		await waitFor(() => expect(h.calls).toEqual(["repalette:catppuccin-frappe"]));
	});

	it("keeps no copy of Bramble's, or of a palette this build doesn't have", async () => {
		h.palette = "catppuccin-mocha";
		mount(access(chosen("bramble")), <Sync />);
		await waitFor(() => expect(h.calls).toEqual(["repalette:undefined"]));
		cleanup();
		h.calls = [];
		mount(access(chosen("rose-pine")), <Sync />);
		await waitFor(() => expect(h.calls).toEqual(["repalette:undefined"]));
	});

	it("does nothing while the vault is locked, or when none was ever chosen", async () => {
		h.palette = "catppuccin-mocha";
		mount(access(chosen("bramble"), false), <Sync />);
		cleanup();
		mount(access({}), <Sync />);
		await new Promise((r) => setTimeout(r, 10));
		expect(h.calls).toEqual([]);
	});
});

describe("useSetVaultPalette", () => {
	it("writes the synced palette before the registry, which keeps no copy of Bramble's", async () => {
		let set: ((id: "catppuccin-mocha" | "bramble") => Promise<void>) | undefined;
		function Grab() {
			set = useSetVaultPalette();
			return null;
		}
		mount(access({}), <Grab />);
		await set?.("catppuccin-mocha");
		await set?.("bramble");
		expect(h.calls).toEqual([
			`set:${VAULT_PALETTE_KEY}=catppuccin-mocha`,
			"repalette:catppuccin-mocha",
			`set:${VAULT_PALETTE_KEY}=bramble`,
			"repalette:undefined",
		]);
	});
});

describe("useShowVaultPalette", () => {
	const background = () => document.documentElement.style.getPropertyValue("--background");
	function Show() {
		useShowVaultPalette();
		return null;
	}
	const show = () =>
		render(
			<PlatformProvider platform={{ shell: {} } as unknown as Platform}>
				<ThemeProvider remember>
					<Show />
				</ThemeProvider>
			</PlatformProvider>,
		);
	afterEach(() => {
		document.documentElement.removeAttribute("style");
		localStorage.clear();
	});

	it("draws with the chosen vault's palette, even while it is locked", () => {
		h.palette = "catppuccin-mocha";
		act(() => void show());
		expect(background()).not.toBe("");
	});

	it("keeps the palette last drawn until the vault list has loaded", () => {
		localStorage.setItem("vault-palette-last", "catppuccin-frappe");
		h.ready = false;
		act(() => void show());
		expect(background()).not.toBe("");
		expect(localStorage.getItem("vault-palette-last")).toBe("catppuccin-frappe");
	});

	it("draws with Bramble's with no vault chosen, as on the picker", () => {
		h.palette = "catppuccin-mocha";
		h.activeId = undefined;
		act(() => void show());
		expect(background()).toBe("");
	});
});

describe("useShowVaultInProvider", () => {
	const setVaultIdentity = vi.fn(
		async (_id: string, _shown: { name?: string; color?: string }) => {},
	);
	function Show() {
		useShowVaultInProvider();
		return null;
	}
	const platform = { autofill: { setVaultIdentity } } as unknown as Platform;
	const tree = () => (
		<PlatformProvider platform={platform}>
			<Show />
		</PlatformProvider>
	);
	beforeEach(() => setVaultIdentity.mockClear());

	it("names the open vault on the AutoFill sheets, in its colour", () => {
		h.label = "Personal";
		h.color = "sky";
		h.others = [{ id: "v2", label: "Work", createdAt: 2 }];
		render(tree());
		expect(setVaultIdentity.mock.calls).toEqual([["v1", { name: "Personal", color: "sky" }]]);
	});

	it("names the only vault too, as the app's unlock screen does", () => {
		h.label = "";
		render(tree());
		expect(setVaultIdentity.mock.calls).toEqual([["v1", { name: "Vault 1", color: undefined }]]);
	});

	it("sends a rename at once, and nothing when nothing changed", () => {
		h.label = "Personal";
		h.others = [{ id: "v2", label: "Work", createdAt: 2 }];
		const { rerender } = render(tree());
		rerender(tree());
		h.label = "Family";
		rerender(tree());
		expect(setVaultIdentity.mock.calls.map(([, shown]) => shown.name)).toEqual([
			"Personal",
			"Family",
		]);
	});

	it("sends nothing with no vault chosen", () => {
		h.activeId = undefined;
		render(tree());
		expect(setVaultIdentity).not.toHaveBeenCalled();
	});
});
