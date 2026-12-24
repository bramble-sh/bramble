// Android's system save dialog (FileSaverPlugin.kt), fed a file already on disk: Android's share
// sheet has no reliable "save to device" target (#217). It saves an attachment's decrypted copy
// (./file-presenter) and every file the user exports (./shell). Only the path crosses the bridge:
// the plugin copies the file natively, so its size doesn't matter.

import { registerPlugin } from "@capacitor/core";

/** Opens the dialog and copies `srcPath`, a plain path, to where the user picks. Resolves once
 * the copy is whole, so the source can be deleted then; `saved` is false if the user backed out,
 * if another save's dialog was still open (one at a time), or if the dialog never came up (see
 * the plugin). A failed copy rejects. It deletes what it wrote, never a file the user had that
 * it didn't touch. */
export const FileSaver = registerPlugin<{
	saveAs(o: { srcPath: string; name: string; mime: string }): Promise<{ saved: boolean }>;
}>("FileSaver");
