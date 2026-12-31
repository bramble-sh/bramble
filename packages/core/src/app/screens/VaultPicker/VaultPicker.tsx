import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { ChevronRight, Lock, Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { usePlatform } from "../../../context/PlatformContext";
import { useVaultActions } from "../../../hooks/useVault";
import { useVaultRegistry } from "../../../hooks/useVaultRegistry";
import { errorMessage } from "../../../util/error-message";
import { BrambleGlyph } from "../../components/BrambleGlyph";
import { CommonPassword, DesktopActions, useDesktopSession } from "../../components/CommonPassword";
import { DesktopVaults } from "../../components/DesktopVaults";
import { Button } from "../../components/ui/button";
import { KeyHint, KeyHints } from "../../components/ui/kbd";
import { Modal } from "../../components/ui/modal";
import { TextField } from "../../components/ui/text-field";
import { VaultChoiceList } from "../../components/VaultChoiceList";

/** Launch-time vault chooser, shown when more than one vault exists (see routing guards). */
export function VaultPicker() {
	const { vaults } = useVaultRegistry();
	const { showVault } = useVaultActions();
	const { shell, desktopLink, localUnlock } = usePlatform();
	// Choosing a vault to delete rather than to open (#261).
	const [deleting, setDeleting] = useState(false);
	const session = useDesktopSession(!deleting);
	const [browserOnly, setBrowserOnly] = useState(false);
	const [doomed, setDoomed] = useState<{ id: string; label: string } | null>(null);
	const count = vaults.length;
	// Where there is a keyboard: the arrows go down the rows, Return opens the one reached.
	const rows = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (doomed) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
			const all = [
				...(rows.current?.querySelectorAll<HTMLButtonElement>("button:not([data-row-action])") ??
					[]),
			].filter((b) => !b.disabled);
			if (all.length === 0) return;
			e.preventDefault();
			const at = all.indexOf(document.activeElement as HTMLButtonElement);
			const by = e.key === "ArrowDown" ? 1 : -1;
			const next = at < 0 ? (by > 0 ? 0 : all.length - 1) : at + by;
			all[Math.min(all.length - 1, Math.max(0, next))]?.focus();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [doomed]);

	if (!browserOnly && !deleting && session.grant)
		return (
			<div className="h-screen">
				<DesktopVaults key={session.grant} session={session} onLocal={() => setBrowserOnly(true)} />
			</div>
		);

	return (
		<div className="relative h-screen flex flex-col bg-background">
			<div className="flex-1 min-h-0 overflow-y-auto">
				<div className="min-h-full flex items-center justify-center px-6 py-8">
					<div className="w-full max-w-[22rem]">
						<div className="text-center mb-5">
							<BrambleGlyph className="size-12 text-tint-ink mb-3 inline-block" />
							<h1 className="font-heading text-2xl leading-tight">
								{deleting ? (
									<Trans>Choose a vault to delete</Trans>
								) : session.state === "open" ? (
									<Trans>Autofill</Trans>
								) : (
									<Trans>Choose a vault to unlock</Trans>
								)}
							</h1>
							<p className="mt-1 text-sm text-muted-foreground">
								{session.state === "open" ? (
									<Trans>Unlocked on this computer</Trans>
								) : (
									<Trans>Each has its own master password.</Trans>
								)}
							</p>
						</div>

						{!deleting && desktopLink?.pickLogin && <DesktopActions session={session} />}
						{!deleting && localUnlock && (
							<div className="mb-3 empty:hidden">
								<CommonPassword onOpen={showVault} />
							</div>
						)}
						<div ref={rows}>
							<VaultChoiceList
								deleting={deleting}
								lockable
								onSelect={(id, label) => (deleting ? setDoomed({ id, label }) : void showVault(id))}
							/>
							{!deleting && (
								<Button
									variant="link"
									size="none"
									fullWidth
									onClick={() => void shell.openSetup()}
									className="group flex gap-3 rounded-none border-b border-border px-2 py-2.5 text-start text-foreground hover:text-foreground hover:bg-muted"
								>
									<span className="icon-sized flex-none w-[38px] h-[38px] rounded-full border border-dashed border-input-border text-muted-foreground flex items-center justify-center">
										<Plus className="w-4 h-4" />
									</span>
									<span className="flex-1 text-base">
										<Trans>Add a vault</Trans>
									</span>
									<ChevronRight className="flex-none w-4 h-4 text-muted-foreground" />
								</Button>
							)}
						</div>
						<div className="mt-4 flex justify-center">
							<Button
								variant="text"
								size="none"
								onClick={() => setDeleting((d) => !d)}
								className="py-1 text-sm"
							>
								{deleting ? <Trans>Done</Trans> : <Trans>Delete a vault</Trans>}
							</Button>
						</div>
					</div>
				</div>
			</div>
			<footer className="shrink-0 flex flex-wrap items-center gap-x-1.5 gap-y-1 border-t border-border px-3 py-1.5 text-xs text-muted-foreground">
				<Lock className="w-3 h-3" />
				<Plural value={count} one="# vault on this device" other="# vaults on this device" />
				{!deleting && (
					<KeyHints className="ms-auto">
						<KeyHint keys={["↑", "↓"]}>
							<Trans>Choose</Trans>
						</KeyHint>
						<KeyHint keys={["↵"]}>
							<Trans>Open</Trans>
						</KeyHint>
					</KeyHints>
				)}
			</footer>
			{doomed && (
				<DeleteVaultDialog
					vault={doomed}
					onClose={() => setDoomed(null)}
					onDeleted={() => {
						setDoomed(null);
						setDeleting(false);
					}}
				/>
			)}
		</div>
	);
}

/**
 * Delete a closed vault from this device (#261), confirmed by typing its name. No password: it
 * may be one that won't open, or one whose password is gone, and nothing open is at stake.
 */
function DeleteVaultDialog({
	vault,
	onClose,
	onDeleted,
}: {
	vault: { id: string; label: string };
	onClose: () => void;
	onDeleted: () => void;
}) {
	const { deleteLockedVault } = useVaultActions();
	const { t } = useLingui();
	const [typed, setTyped] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const matches = typed.trim() === vault.label;

	const confirm = async () => {
		setBusy(true);
		setError(null);
		try {
			if (await deleteLockedVault(vault.id)) onDeleted();
			else setError(t`Lock this vault first, or delete it from Settings.`);
		} catch (err) {
			setError(errorMessage(err));
		} finally {
			setBusy(false);
		}
	};

	return (
		<Modal open onClose={() => !busy && onClose()} className="max-w-sm">
			<form
				className="p-5 space-y-4"
				onSubmit={(e) => {
					e.preventDefault();
					if (matches && !busy) void confirm();
				}}
			>
				<h2 className="text-lg">
					<Trans>Delete {vault.label}?</Trans>
				</h2>
				<p className="text-sm text-muted-foreground">
					<Trans>Deletes everything in it from this device only. This can't be undone.</Trans>
				</p>
				<TextField
					label={t`Type ${vault.label} to confirm`}
					value={typed}
					autoFocus
					autoComplete="off"
					onChange={(e) => setTyped(e.target.value)}
				/>
				{error && <p className="text-xs text-destructive">{error}</p>}
				<div className="flex justify-end gap-2">
					<Button variant="text" size="sm" onClick={onClose} disabled={busy}>
						<Trans>Cancel</Trans>
					</Button>
					<Button type="submit" variant="destructive" size="sm" disabled={!matches || busy}>
						{busy ? <Trans>Deleting…</Trans> : <Trans>Delete vault</Trans>}
					</Button>
				</div>
			</form>
		</Modal>
	);
}
