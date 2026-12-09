// Desktop file attachments: one blob store per vault on the native filesystem, driven by the
// Rust shell. See docs/file-attachments.md and src-tauri/src/files.rs.
//
// A picked file is sealed from its PATH in the shell, with the VEK that process holds, and a
// copy to open is decrypted there straight to disk: the attachment's bytes never enter this
// webview. Only backup and restore, an import's files (read from the export here) and a mailbox
// upload move blob bytes across, and those as raw IPC bytes, never the JSON number arrays the rest
// of this IPC uses, which would turn a 90 MB file into several hundred megabytes of JSON. A mailbox
// download never crosses (sync/blob-mover.ts).

import {
	type BlobBackend,
	createBlobHasher,
	createBlobStore,
	decodeFileMeta,
	encodeFileMeta,
	type FileAdapter,
	type FileRecord,
	type FileSealer,
	type PickedAttachment,
	type SealedFile,
	type SealResult,
	type VaultFiles,
} from "@core/index";
import { askBlobStatus } from "@core/sync/blob-status";
import { mimeFor } from "@core/vault/mime";
import { invoke } from "@tauri-apps/api/core";
import { onVaultStateChange } from "./vault-session";

/** The shell's command results arrive as raw bytes (an ArrayBuffer), not a number array. */
export async function rawBytes(
	command: string,
	args: Record<string, unknown>,
): Promise<Uint8Array> {
	return new Uint8Array(await invoke<ArrayBuffer>(command, args));
}

/** JSON, UTF-8, then base64, so a header can carry a value that is not ASCII. A raw body leaves
 * no JSON arguments, so this is how its command's other arguments travel. */
export function base64Json(value: unknown): string {
	const bytes = new TextEncoder().encode(JSON.stringify(value));
	let binary = "";
	for (const b of bytes) binary += String.fromCharCode(b);
	return btoa(binary);
}

function createDesktopBlobBackend(vaultId: string): BlobBackend {
	return {
		appendStaged: (hash, bytes) =>
			// Raw body, so the vault and key ride in headers.
			invoke<void>("files_append_staged", bytes, {
				headers: { "x-vault-id": vaultId, "x-key": hash },
			}),
		stagedSize: (hash) => invoke<number>("files_staged_size", { vaultId, key: hash }),
		readStaged: (hash, offset, length) =>
			rawBytes("files_read_staged", { vaultId, key: hash, offset, length }),
		publishStaged: (hash) => invoke<void>("files_publish_staged", { vaultId, hash }),
		discardStaged: (hash) => invoke<void>("files_discard_staged", { vaultId, key: hash }),
		has: (hash) => invoke<boolean>("files_has", { vaultId, hash }),
		size: (hash) => invoke<number | null>("files_size", { vaultId, hash }),
		read: (hash, offset, length) => rawBytes("files_read", { vaultId, hash, offset, length }),
		remove: (hash) => invoke<void>("files_remove", { vaultId, hash }),
		list: () => invoke<{ hash: string; size: number }[]>("files_list", { vaultId }),
	};
}

function createDesktopSealer(vaultId: string): FileSealer {
	return {
		async seal(source, meta, opts): Promise<SealResult> {
			const token = globalThis.crypto.randomUUID();
			const metaJson = encodeFileMeta(meta);
			// An import's files, read from the export here, so their bytes are in the webview
			// already. They cross once, raw, and the shell seals them as it does a picked file.
			if (source.kind === "blob" || source.kind === "bytes") {
				const bytes =
					source.kind === "blob" ? new Uint8Array(await source.blob.arrayBuffer()) : source.bytes;
				const file = await invoke<SealedFile>("files_seal_bytes", bytes, {
					headers: { "x-bramble-request": base64Json({ vaultId, token, metaJson }) },
				});
				return { file, scrub: null };
			}
			// Desktop picks through the native dialog, and the shell keeps the path: a picked
			// file's bytes never cross into the webview, and the webview never names a path.
			if (source.kind !== "granted") {
				throw new Error(`desktop seals a file its shell granted, got ${source.kind}`);
			}
			return invoke<SealResult>("files_seal", {
				vaultId,
				token,
				source: source.token,
				metaJson,
				scrub: opts?.scrub ?? false,
			});
		},
		async resealMeta(record, meta) {
			const out = await invoke<{ iv: string; ciphertext: string }>("files_reseal_meta", {
				wrappedFek: record.wrappedFek,
				fekIv: record.fekIv,
				metaJson: encodeFileMeta(meta),
			});
			return { metaBlob: out.ciphertext, metaIv: out.iv };
		},
		async describe(record) {
			return decodeFileMeta(
				await invoke<string>("files_open_meta", {
					wrappedFek: record.wrappedFek,
					fekIv: record.fekIv,
					metaBlob: record.metaBlob,
					metaIv: record.metaIv,
				}),
			);
		},
	};
}

async function pick(): Promise<PickedAttachment | null> {
	const picked = await invoke<{ token: string; name: string; size: number } | null>("files_pick");
	if (!picked) return null;
	return {
		source: { kind: "granted", token: picked.token, size: picked.size },
		name: picked.name,
		mime: mimeFor(picked.name),
	};
}

const byVault = new Map<string, VaultFiles>();

export const desktopFiles: FileAdapter = {
	forVault(vaultId) {
		let files = byVault.get(vaultId);
		if (!files) {
			const sealer = createDesktopSealer(vaultId);
			files = {
				blobs: createBlobStore({
					backend: createDesktopBlobBackend(vaultId),
					createHasher: createBlobHasher,
				}),
				sealer,
				transferStatus: (hashes) => askBlobStatus(vaultId, hashes),
				// Decrypted by the shell into its cache, then opened with the OS default app if it
				// is a document or picture, else shown in its folder. The copy is deleted on lock,
				// not here: the other app reads it after this returns.
				present: async (record: FileRecord) => {
					const meta = await sealer.describe(record);
					const how = await invoke<"opened" | "shown">("files_open", {
						vaultId,
						hash: record.hash,
						token: globalThis.crypto.randomUUID(),
						name: meta.name,
						wrappedFek: record.wrappedFek,
						fekIv: record.fekIv,
						noncePrefix: record.noncePrefix,
					});
					return how === "shown" ? "shown" : undefined;
				},
				pick,
			};
			byVault.set(vaultId, files);
		}
		return files;
	},

	async deleteVault(vaultId) {
		byVault.delete(vaultId);
		await invoke<void>("files_delete_vault", { vaultId });
	},
};

/** Sweep decrypted copies now, and on every lock: none may outlive the session it was opened
 * in. Returns an unsubscribe. */
export function startOpenedCopySweeps(): () => void {
	const sweep = () => void invoke<void>("files_sweep_opened").catch(() => {});
	sweep();
	return onVaultStateChange((locked) => {
		if (locked) sweep();
	});
}
