import { Trans, useLingui } from "@lingui/react/macro";
import { Check, Copy, Download } from "lucide-react";
import { type ReactNode, useState } from "react";
import { usePlatform } from "../../context/PlatformContext";
import { Button } from "./ui/button";
import { Notice } from "./ui/notice";

interface RecoveryCodeDisplayProps {
	code: string;
	title?: string;
	continueLabel?: string;
	/** A line under the warning: what else the code opens. */
	note?: ReactNode;
	onContinue: () => void;
}

/**
 * One-time recovery-code view (copy/download). Renders chrome-less so it drops
 * into onboarding or a Modal. The plaintext is never persisted: this is the only
 * chance to save it.
 */
export function RecoveryCodeDisplay({
	code,
	title,
	continueLabel,
	note,
	onContinue,
}: RecoveryCodeDisplayProps) {
	const { t } = useLingui();
	const { shell } = usePlatform();
	const appName = shell.appName;
	const [copied, setCopied] = useState(false);
	const [saving, setSaving] = useState(false);
	const [saveFailed, setSaveFailed] = useState(false);
	const titleText = title ?? t`Save your emergency code`;
	const continueText = continueLabel ?? t`I've saved it, continue`;

	const copy = async () => {
		try {
			await navigator.clipboard.writeText(code);
			setCopied(true);
			setTimeout(() => setCopied(false), 1500);
		} catch {
			// Clipboard can be blocked; the code is still on screen to copy by hand.
		}
	};

	const download = async () => {
		// One save at a time: Android's save dialog takes a moment to open, and each tap would
		// stage and save the file again.
		if (saving) return;
		setSaving(true);
		setSaveFailed(false);
		const body = [
			t`${appName} emergency code`,
			"",
			code,
			"",
			t`Keep this somewhere safe and offline. Anyone with this code can unlock your vault, and it's the only way back in if you're locked out.`,
			"",
		].join("\n");
		// Hardcoded rather than built from appName: a file name would need slugging, and this
		// matches the `.bramble` extension the rest of the app writes.
		const name = "bramble-emergency-code.txt";
		try {
			// The shell saves it: on Android through the system save dialog, on iOS through the
			// share sheet ("Save to Files", Mail, ...), elsewhere as a download or through a save
			// dialog. A WKWebView ignores <a download>, so the blob path below is only a fallback.
			// Backing out of the dialog or the sheet resolves false: nothing saved, nothing failed,
			// so nothing to say.
			if (shell.exportBytes) {
				await shell.exportBytes(name, new TextEncoder().encode(body), "text/plain");
				return;
			}
			// A download gives no answer back, as in the extension, so one that starts counts as saved.
			const url = URL.createObjectURL(new Blob([body], { type: "text/plain" }));
			const a = document.createElement("a");
			a.href = url;
			a.download = name;
			a.click();
			URL.revokeObjectURL(url);
		} catch {
			// The code is never shown again, so a failed save says so. It's still on screen to copy
			// or write down.
			setSaveFailed(true);
		} finally {
			setSaving(false);
		}
	};

	return (
		<div className="space-y-4">
			<h2 className="font-heading text-2xl leading-tight text-center">{titleText}</h2>

			<Notice>
				<span className="font-semibold text-foreground">
					<Trans>You won't be able to see this code again.</Trans>
				</span>{" "}
				<Trans>
					Save it somewhere safe and offline now. It's the only way back in if you're locked out.
				</Trans>
			</Notice>
			{note && <p className="text-sm text-muted-foreground text-center">{note}</p>}

			<div className="rounded-lg bg-input-background px-4 py-6 forced-colors:border">
				{/* Wraps after a hyphen, never inside a group of five. */}
				<code className="block text-2xl sm:text-3xl font-bold font-mono tracking-widest text-center wrap-break-word select-all">
					{code}
				</code>
			</div>

			<div className="flex gap-2">
				<Button
					variant="secondary"
					size="none"
					onClick={copy}
					className="flex-1 px-4 py-2.5 text-sm font-semibold"
				>
					{copied ? <Check className="w-4 h-4 text-success" /> : <Copy className="w-4 h-4" />}
					{copied ? <Trans>Copied</Trans> : <Trans>Copy</Trans>}
				</Button>
				{/* Stays focusable while it saves: a focused button that turns disabled drops keyboard
				    focus to the page. download ignores the tap, and the status says it's saving. */}
				<Button
					variant="secondary"
					size="none"
					onClick={download}
					aria-disabled={saving || undefined}
					className="flex-1 px-4 py-2.5 text-sm font-semibold"
				>
					<Download className="w-4 h-4" />
					<Trans>Download</Trans>
				</Button>
				<span role="status" className="sr-only">
					{saving && <Trans>Saving…</Trans>}
				</span>
			</div>
			{saveFailed && (
				<p role="alert" className="text-sm text-destructive">
					<Trans>Couldn't write the file.</Trans>
				</p>
			)}

			<Button
				variant="primary"
				size="none"
				fullWidth
				onClick={onContinue}
				className="py-2.5 text-base font-semibold"
			>
				{continueText}
			</Button>
		</div>
	);
}
