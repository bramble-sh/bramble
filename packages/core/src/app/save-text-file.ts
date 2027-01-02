import type { ShellAdapter } from "../adapters/shell";

/**
 * Save a small text file the user keeps. The shell does it: on Android through the system save
 * dialog, on iOS through the share sheet ("Save to Files", Mail, ...), elsewhere as a download or
 * through a save dialog. A WKWebView ignores <a download>, so the blob path is only a fallback.
 * False when the user backed out; throws when the save failed.
 */
export async function saveTextFile(
	shell: Pick<ShellAdapter, "exportBytes">,
	name: string,
	text: string,
): Promise<boolean> {
	if (shell.exportBytes) {
		return shell.exportBytes(name, new TextEncoder().encode(text), "text/plain");
	}
	// A download gives no answer back, as in the extension, so one that starts counts as saved.
	const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
	const a = document.createElement("a");
	a.href = url;
	a.download = name;
	a.click();
	URL.revokeObjectURL(url);
	return true;
}
