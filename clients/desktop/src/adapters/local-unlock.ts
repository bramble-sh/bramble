import type { LocalRequest, LocalUnlock } from "@core/adapters/local-unlock";
import { flagValue, subscribeFlags } from "@core/dev-flags";
import { DEVICE_ID_KEY, ensureDeviceId, makeClock } from "@core/sync/device-clock";
import { syncKeyFor } from "@core/sync/sync-keys";
import { toAutofillIndex } from "@core/vault/autofill-index";
import { makeReadDecodedBlob, openEntries } from "@core/vault/open-vault";
import { makeVaultScopedStorage } from "@core/vault/scoped-storage";
import { makeSlotGuard } from "@core/vault/slot-mark";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { desktopAutofill } from "./autofill";
import { cryptoFor, desktopCrypto } from "./crypto";
import { desktopSlotMarks } from "./slot-marks";
import { desktopStorage } from "./storage";
import { closed, openedElsewhere } from "./vault-session";

const enabled = () => flagValue("severalVaults");

// A vault behind the window has its own file, slot mark, clock, key and index. In
// particular, publishing it mustn't retarget the session the window is syncing.
async function indexVault(id: string) {
	const crypto = cryptoFor(id);
	const slotGuard = makeSlotGuard(makeVaultScopedStorage(desktopStorage, id), desktopSlotMarks, id);
	const { storage } = slotGuard;
	const key = syncKeyFor(DEVICE_ID_KEY, id);
	const opened = await openEntries(
		{
			crypto,
			storage,
			readDecodedBlob: makeReadDecodedBlob({ storage, slotGuard }),
			clock: async () =>
				makeClock(
					await ensureDeviceId(
						() => storage.getMeta<string>(key),
						(_, value) => storage.setMeta(key, value),
					),
				),
		},
		id,
		() => !enabled(),
	);
	if (!opened || (await crypto.isLocked())) throw new Error("cancelled");
	await desktopAutofill.withVault!(id).setIndex(toAutofillIndex(opened.decrypted));
}

let attempt = 0;
export const localUnlock: LocalUnlock = {
	onRequest(callback) {
		let waiting = true;
		const off = listen<LocalRequest | null>("local-unlock-request", ({ payload }) => {
			waiting = false;
			if (enabled()) callback(payload);
		});
		void off.then(async () => {
			const pending = await invoke<LocalRequest | null>("local_pending_pick");
			if (waiting && enabled() && pending) callback(pending);
		});
		return () => {
			waiting = false;
			void off.then((stop) => stop());
		};
	},
	continueFill: (token) => invoke("local_pick_ready", { token }),
	status: () => invoke("local_status"),
	enroll: (credentials, password, previous, options, quick) =>
		invoke("local_enroll", { credentials, password, previous, options, quick }),
	cancel: () => {
		attempt++;
		return invoke("local_cancel");
	},
	reset: async () => {
		await invoke("local_reset");
		closed();
	},
	async open(password, activeId, unlockRequest, quick = false) {
		if (!enabled()) throw new Error("cancelled");
		const current = ++attempt;
		const { ids, added } = await invoke<{ ids: string[]; added: string[] }>("local_open", {
			password: quick ? "" : password,
			quick,
			unlockRequest,
		});
		const ready: string[] = [];
		for (const id of ids) {
			try {
				if (current !== attempt) break;
				if (added.includes(id)) await indexVault(id);
				if (enabled() && !(await cryptoFor(id).isLocked())) ready.push(id);
			} catch {
				if (added.includes(id)) await cryptoFor(id).closeVault?.();
			}
		}
		const open = await invoke<string[]>("crypto_open_vaults");
		if (current !== attempt || !enabled()) {
			for (const id of added) await cryptoFor(id).closeVault?.();
			throw new Error("cancelled");
		}
		const remaining = ready.filter((id) => open.includes(id));
		if (!remaining.length) throw new Error("vaultChanged");
		if (activeId && remaining.includes(activeId) && added.includes(activeId))
			openedElsewhere(activeId);
		return remaining;
	},
};

export function watchLocalUnlock() {
	let several = enabled();
	// A rebuilt Wayland window hasn't loaded its saved flag override yet.
	if (several) void invoke("local_flag", { enabled: true });
	return subscribeFlags(() => {
		const before = several;
		several = enabled();
		void invoke("local_flag", { enabled: several });
		if (before && !several) {
			attempt++;
			void desktopCrypto.lock();
		}
	});
}
