// Android's system save dialog (FileSaverPlugin.kt), fed a file already on disk: Android's share
// sheet has no reliable "save to device" target (#217). It saves an attachment's decrypted copy
// (./file-presenter) and every file the user exports (./shell). Only the path crosses the bridge:
// the plugin copies the file natively, so its size doesn't matter.

import { registerPlugin } from "@capacitor/core";
import { saveDialogBusy, saveDialogNotShown } from "@core/app/save-dialog-copy";

type SaveAs = (o: { srcPath: string; name: string; mime: string }) => Promise<{ saved: boolean }>;

const Plugin = registerPlugin<{ saveAs: SaveAs }>("FileSaver");

/** What the plugin rejects with when the dialog couldn't open, by its code, in the user's
 * language: every caller shows a failed save's message as it is. */
const REFUSALS: ReadonlyMap<unknown, () => string> = new Map([
	["SAVE_DIALOG_BUSY", saveDialogBusy],
	["SAVE_DIALOG_NOT_SHOWN", saveDialogNotShown],
]);

/** Opens the dialog and copies `srcPath`, a plain path, to where the user picks. Resolves once
 * the copy is whole, so the source can be deleted then; `saved` is false only if the user backed
 * out. A dialog that couldn't open rejects, saying why: another save's dialog was open (one at a
 * time), or the app wasn't on screen (see the plugin). A failed copy rejects too. It deletes what
 * it wrote, never a file the user had that it didn't touch. */
export const FileSaver: { saveAs: SaveAs } = {
	async saveAs(o) {
		try {
			return await Plugin.saveAs(o);
		} catch (e) {
			const refusal = REFUSALS.get((e as { code?: unknown } | null)?.code);
			throw refusal ? new Error(refusal(), { cause: e }) : e;
		}
	},
};
