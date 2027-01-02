import { Capacitor } from "@capacitor/core";
import { Directory, Filesystem } from "@capacitor/filesystem";
import type { CryptoAdapter, SavedKdbx, SaveKdbxInput } from "@core/adapters/crypto";
import { buildCryptoAdapter } from "@core/index";
import { base64ToBytes } from "@core/util/bytes";
import { wellFormedJson } from "@core/util/well-formed";
import { loadNativeCrypto, nativeFileCrypto } from "../native-crypto";
import { loadWasm } from "../wasm-loader";
import { blobDirFor } from "./blob-store";
import { newExportFolder } from "./export-folder";
import { pathFromUri } from "./paths";
import { closed, onExternalChange, onExternalLock, opened } from "./vault-session";

// The method->crypto mapping lives in @core (shared with the extension offscreen).
// On device (iOS + Android) we bind it to the native uniffi plugin (the shared Rust
// core): the autofill provider links the same core, and on iOS native crypto needs no
// JIT so the vault works under Lockdown Mode where WASM fails. A dev browser has no
// native plugin, so it falls back to the in-webview WASM module.
const native = Capacitor.isNativePlatform();
const shared = buildCryptoAdapter(native ? loadNativeCrypto : loadWasm, {
	onUnlocked: opened,
	onLocked: (vaultId, othersOpen) => closed({ vaultId, othersOpen }),
	onExternalLock,
	onExternalChange,
});

/**
 * A KeePass export written natively: each attachment opened from its blob file, the database
 * written to a cache folder of its own among the staged exports, and saved or shared from there
 * (see shell.ts). Neither the database nor an attachment crosses the bridge. Not among the
 * decrypted copies, which the lock sweeps: a lock can come while the save dialog is open, and
 * would delete the file it is about to copy (see export-folder.ts).
 */
async function saveKdbx(input: SaveKdbxInput): Promise<SavedKdbx> {
	const blobs = blobDirFor(input.vaultId);
	const files = [];
	for (const { entry, record, name } of input.files) {
		const { uri } = await Filesystem.getUri({
			path: `${blobs}/${record.hash}`,
			directory: Directory.Data,
		});
		files.push({
			blobPath: pathFromUri(uri),
			wrappedFek: record.wrappedFek,
			fekIv: record.fekIv,
			noncePrefix: record.noncePrefix,
			size: record.size,
			entry,
			name,
		});
	}
	const folder = await newExportFolder();
	try {
		const path = `${folder.path}/${input.name}`;
		const { value: size } = await nativeFileCrypto.saveKdbx4({
			// serde_json refuses a lone surrogate, which would fail the whole export.
			entriesJson: wellFormedJson(input.entries),
			password: input.password,
			filesJson: wellFormedJson(files),
			outPath: path,
			vaultId: input.vaultId,
		});
		return {
			size,
			path,
			read: async (offset, length) =>
				base64ToBytes((await nativeFileCrypto.readFileRange({ path, offset, length })).value),
			release: folder.release,
		};
	} catch (e) {
		await folder.release();
		throw e;
	}
}

const withNativeExport = (adapter: CryptoAdapter): CryptoAdapter => ({
	...adapter,
	withVault: (id) => withNativeExport(adapter.withVault?.(id) ?? adapter),
	saveKdbx,
});

// The dev browser's WASM module has a writer of its own, but no blob files to stream from.
export const mobileCrypto: CryptoAdapter = native ? withNativeExport(shared) : shared;

/** The adapter for one vault's key. */
export const cryptoFor = (vaultId: string): CryptoAdapter =>
	mobileCrypto.withVault?.(vaultId) ?? mobileCrypto;
