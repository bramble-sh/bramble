// A file on its way out of the app, through the save dialog or the share sheet (see ./shell): the
// emergency code, a backup, a selection or KeePass export. Each goes in a cache folder of its own,
// so two exports at once never share a file, and each deletes its folder once its save resolves.
//
// A lock leaves these alone, unlike the decrypted copies (./file-presenter). A lock can come while
// the save dialog is open, once the file-pick grace runs out or at an idle timeout (see
// ../auto-lock.ts), and sweeping then would delete the file the dialog is about to copy. Only an
// app killed with the dialog open leaves one behind, so they are swept at startup, when no save
// can be in flight. The emergency code is plaintext, so that sweep matters.

import { Directory, Filesystem } from "@capacitor/filesystem";
import { pathFromUri } from "./paths";

/** Files on their way out, a folder per export, and only here. */
const EXPORT_DIR = "exports";
/** Where builds before these folders staged the emergency code: the cache dir's root, under the
 * name RecoveryCodeDisplay gives it. The other exports they left there are encrypted. */
const LEGACY_EMERGENCY_CODE = "bramble-emergency-code.txt";

export interface ExportFolder {
	/** Where it is in the cache dir, for the Filesystem plugin. */
	folder: string;
	/** Its absolute path, for the native side. */
	path: string;
	/** Delete it with everything in it. Never rejects. */
	release: () => Promise<void>;
}

/** A fresh folder for one export. One that can't be made whole, its path unknown, is deleted
 * before this rejects: no caller has it to release, and it would stay until the next start. */
export async function newExportFolder(): Promise<ExportFolder> {
	const folder = `${EXPORT_DIR}/${globalThis.crypto.randomUUID()}`;
	const release = () =>
		Filesystem.rmdir({ path: folder, directory: Directory.Cache, recursive: true }).then(
			() => {},
			() => {},
		);
	try {
		await Filesystem.mkdir({ path: folder, directory: Directory.Cache, recursive: true });
		const { uri } = await Filesystem.getUri({ path: folder, directory: Directory.Cache });
		return { folder, path: pathFromUri(uri), release };
	} catch (e) {
		await release();
		throw e;
	}
}

/** Delete every staged export, and the emergency code where older builds staged it. Run at
 * startup only, never on lock. */
export async function sweepExportFolders(): Promise<void> {
	await Filesystem.rmdir({ path: EXPORT_DIR, directory: Directory.Cache, recursive: true }).catch(
		() => {},
	);
	await Filesystem.deleteFile({ path: LEGACY_EMERGENCY_CODE, directory: Directory.Cache }).catch(
		() => {},
	);
}
