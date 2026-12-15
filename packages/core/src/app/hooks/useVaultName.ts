import { useCallback, useEffect, useLayoutEffect } from "react";
import { usePlatform } from "../../context/PlatformContext";
import { useSyncedSettings } from "../../hooks/synced-settings";
import { useVaultRegistry } from "../../hooks/useVaultRegistry";
import { nextFreeColor, parseVaultColor, type VaultColor } from "../../vault/vault-colors";
import { providerVault } from "../../vault/vault-registry";
import { pendingFirstColor, setPendingFirstColor } from "../first-vault-color";
import { type PaletteId, parsePaletteId } from "../palettes";
import { useTheme } from "./useTheme";

/** The synced setting holding the vault's name. */
export const VAULT_NAME_KEY = "vault.name";
/** The synced setting holding the vault's colour, cached like the name. */
export const VAULT_COLOR_KEY = "vault.color";
/** The synced setting holding the vault's palette (app/palettes.ts), cached like the name. */
export const VAULT_PALETTE_KEY = "vault.palette";

/**
 * Keep the open vault's name and colour the same on every device in its sync group.
 *
 * The name lives in the vault's encrypted synced settings, so it rides sync, and a device joining
 * the group receives it in the enrollment bundle with everything else. The registry keeps a copy,
 * because the picker and the unlock screen show the name while the vault is locked and its
 * settings cannot be read; this keeps that copy in step whenever the vault is open. A vault named
 * before names synced has none in its settings, so its local name is published once from here.
 *
 * Mounted under an unlocked vault, but the active vault can change there: linking from Settings
 * opens another one under this screen. `ready` is what says the settings in hand are the active
 * vault's. See docs/synced-settings.md.
 *
 * The colour is kept the same way, except that a vault with none gets one once this device has a
 * second vault, so a single-vault install looks as it did (docs/multiple-vaults.md "Vault colours").
 * A first vault given a colour on the welcome screen takes it when it first opens.
 * The palette is kept the same way too, and only ever taken from sync: it is written there first.
 */
export function useVaultIdentitySync(): void {
	const synced = useSyncedSettings();
	const { activeId, vaults, rename, recolor, repalette } = useVaultRegistry();
	const current = vaults.find((v) => v.id === activeId);
	const local = current?.label;
	const record = synced.settings?.[VAULT_NAME_KEY];
	// A cleared or malformed value reads as unnamed ("Vault N"), never as "not synced yet".
	const remote =
		record === undefined ? undefined : typeof record.value === "string" ? record.value : "";

	useEffect(() => {
		if (!synced.ready || local === undefined) return;
		if (remote === undefined) {
			if (local.trim()) void synced.set(VAULT_NAME_KEY, local).catch(() => {});
			return;
		}
		if (remote !== local) void rename(remote).catch(() => {});
	}, [synced.ready, synced.set, local, remote, rename]);

	const localColor = parseVaultColor(current?.color);
	const colorRecord = synced.settings?.[VAULT_COLOR_KEY];
	// As with the name, a cleared or malformed colour is none, not "never synced".
	const remoteColor =
		colorRecord === undefined ? undefined : (parseVaultColor(colorRecord.value) ?? null);
	const othersColors = vaults
		.filter((v) => v.id !== activeId)
		.map((v) => v.color ?? "")
		.join(",");
	const several = vaults.length > 1;

	useEffect(() => {
		if (!synced.ready || local === undefined) return;
		if (remoteColor === undefined) {
			// The first vault, opening for the first time, in the colour picked for it on the welcome
			// screen (first-vault-color.ts). Taken once: a later vault doesn't inherit it.
			const picked = several ? undefined : pendingFirstColor();
			if (picked) setPendingFirstColor(undefined);
			const own = localColor ?? picked;
			if (!several && !own) return;
			const color = own ?? nextFreeColor(othersColors.split(","));
			void synced
				.set(VAULT_COLOR_KEY, color)
				.then(() => recolor(color))
				.catch(() => {});
			return;
		}
		if ((remoteColor ?? undefined) !== localColor)
			void recolor(remoteColor ?? undefined).catch(() => {});
	}, [synced.ready, synced.set, local, localColor, remoteColor, several, othersColors, recolor]);

	const localPalette = parsePaletteId(current?.palette);
	const paletteRecord = synced.settings?.[VAULT_PALETTE_KEY];
	const remotePalette = paletteRecord && parsePaletteId(paletteRecord.value);

	useEffect(() => {
		if (!synced.ready || local === undefined || remotePalette === undefined) return;
		if (remotePalette !== localPalette)
			void repalette(cachedPalette(remotePalette)).catch(() => {});
	}, [synced.ready, local, localPalette, remotePalette, repalette]);
}

/** Bramble's own colors are the absence of a palette, so the registry keeps no copy of them. */
const cachedPalette = (id: PaletteId) => (id === "bramble" ? undefined : id);

/**
 * Rename the open vault on every device. The synced name is written first, so useVaultIdentitySync
 * never sees the registry run ahead of it and put the old name back.
 */
export function useRenameVault(): (name: string) => Promise<void> {
	const synced = useSyncedSettings();
	const { rename } = useVaultRegistry();
	return useCallback(
		async (name: string) => {
			if (synced.ready) await synced.set(VAULT_NAME_KEY, name);
			await rename(name);
		},
		[synced, rename],
	);
}

/** Recolour the open vault on every device; synced first, as with a rename. */
export function useSetVaultColor(): (color: VaultColor) => Promise<void> {
	const synced = useSyncedSettings();
	const { recolor } = useVaultRegistry();
	return useCallback(
		async (color: VaultColor) => {
			if (synced.ready) await synced.set(VAULT_COLOR_KEY, color);
			await recolor(color);
		},
		[synced, recolor],
	);
}

/** Set the open vault's palette on every device; synced first, as with a rename. */
export function useSetVaultPalette(): (id: PaletteId) => Promise<void> {
	const synced = useSyncedSettings();
	const { repalette } = useVaultRegistry();
	return useCallback(
		async (id: PaletteId) => {
			if (synced.ready) await synced.set(VAULT_PALETTE_KEY, id);
			await repalette(cachedPalette(id));
		},
		[synced, repalette],
	);
}

/** The chosen vault's palette, from the registry's copy, so it is there while the vault is locked. */
export function useVaultPalette(): PaletteId {
	const { activeId, vaults } = useVaultRegistry();
	return parsePaletteId(vaults.find((v) => v.id === activeId)?.palette);
}

/**
 * Draw with the chosen vault's palette: on its unlock screen and while it is open. With no vault
 * chosen (the picker, first run) it is Bramble's, as on every screen of the setup view, which has
 * no vault of its own. Mounted once, at the app's root.
 */
export function useShowVaultPalette(): void {
	const { ready, activeId, vaults } = useVaultRegistry();
	const palette = useVaultPalette();
	const { showPalette, showTint } = useTheme();
	const color =
		parseVaultColor(vaults.find((v) => v.id === activeId)?.color) ??
		(vaults.length === 0 ? pendingFirstColor() : undefined);
	// Until the list has loaded, the palette last drawn stands (ThemeProvider's `remember`).
	useEffect(() => {
		if (ready) showPalette(palette);
	}, [ready, palette, showPalette]);
	// The tint follows the shown vault's colour, the same way.
	useLayoutEffect(() => {
		if (ready) showTint(color);
	}, [ready, color, showTint]);
}

/**
 * iOS: the AutoFill extension's sheets name the open vault, in its colour (providerVault). Each copy
 * the app writes carries them; this sends a rename or a new colour without waiting for the next. The
 * extension takes it only for a vault it holds a copy of. Mounted once, at the app's root.
 */
export function useShowVaultInProvider(): void {
	const { autofill } = usePlatform();
	const { activeId, vaults } = useVaultRegistry();
	const shown = activeId ? providerVault({ vaults }, activeId) : undefined;
	const name = shown?.name;
	const color = shown?.color;
	useEffect(() => {
		if (activeId && name !== undefined)
			void autofill.setVaultIdentity?.(activeId, { name, color }).catch(() => {});
	}, [autofill, activeId, name, color]);
}
