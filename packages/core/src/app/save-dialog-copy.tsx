// What a save says when Android's save dialog couldn't open for it (FileSaverPlugin.kt, read by
// the mobile app's adapters/file-saver.ts). Every caller shows a failed save's message as it is,
// after its own lead-in where it has one: "Couldn't export the backup: …".
//
// It lives in core rather than next to the plugin because that is where the extractor looks: the
// catalogs cover packages/core/src only, so the same sentence written in the mobile package would
// ship untranslated to every locale. `.tsx` because the Lingui macro plugin only transforms that
// extension. There is no JSX in it.

import { i18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";

/** Another save's dialog was open: the dialog opens one at a time. */
export const saveDialogBusy = (): string =>
	i18n._(msg`Another save dialog was already open. Try again.`);

/** The dialog never came up: the app was in the background, or Android didn't show it. */
export const saveDialogNotShown = (): string =>
	i18n._(msg`The save dialog didn't open. Try again.`);
