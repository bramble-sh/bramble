import { Trans, useLingui } from "@lingui/react/macro";
import { ArrowLeft, Loader2 } from "lucide-react";
import { useState } from "react";
import { usePlatform } from "../../../../context/PlatformContext";
import { Button } from "../../../components/ui/button";
import { PasswordField } from "../../../components/ui/password-field";
import { Header } from "./Header";
import { Shell } from "./Shell";

/** What opens a picked .kdbx: its password, its key file, or both. */
export function KdbxUnlock({
	providerLabel,
	onOpen,
	onBack,
}: {
	providerLabel: string;
	onOpen: (password: string, keyfile?: File) => Promise<void>;
	onBack: () => void;
}) {
	const { t } = useLingui();
	const { shell } = usePlatform();
	const [password, setPassword] = useState("");
	const [keyfile, setKeyfile] = useState<File | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);

	const submit = async (e: React.SyntheticEvent) => {
		e.preventDefault();
		setError(null);
		setBusy(true);
		try {
			await onOpen(password, keyfile ?? undefined);
		} catch (err) {
			setError(err instanceof Error ? err.message : t`Couldn't open this database.`);
		} finally {
			setBusy(false);
		}
	};

	return (
		<Shell>
			<Header subtitle={t`Enter the password for your ${providerLabel} database`} />
			<form onSubmit={submit} className="space-y-4">
				<PasswordField
					label={t`KeePass master password`}
					autoFocus
					value={password}
					onChange={(e) => setPassword(e.target.value)}
					error={error ?? undefined}
				/>
				<label className="flex flex-col gap-3">
					<span className="text-xs text-muted-foreground">
						<Trans>Key file (optional)</Trans>
					</span>
					<input
						type="file"
						// Keep the vault unlocked while the OS picker backgrounds the app (mobile).
						onClick={() => shell.notifyFilePickerOpening?.()}
						onChange={(e) => setKeyfile(e.currentTarget.files?.[0] ?? null)}
						className="block w-full text-xs text-muted-foreground file:me-3 file:rounded-control file:border file:border-border file:bg-transparent file:px-4 file:py-1.5 file:text-sm file:font-semibold file:text-foreground hover:file:bg-muted"
					/>
				</label>
				<div className="pt-1 flex items-center justify-between gap-3">
					<Button
						variant="text"
						size="none"
						onClick={onBack}
						disabled={busy}
						className="gap-1.5 px-2 py-1 text-sm"
					>
						<ArrowLeft className="w-3.5 h-3.5" />
						<Trans>Back</Trans>
					</Button>
					<Button
						type="submit"
						variant="primary"
						size="none"
						className="px-4 py-2 text-sm font-semibold"
						disabled={busy || (!password && !keyfile)}
					>
						{busy ? (
							<>
								<Loader2 className="w-3.5 h-3.5 animate-spin" />
								<Trans>Opening…</Trans>
							</>
						) : (
							t`Open database`
						)}
					</Button>
				</div>
			</form>
		</Shell>
	);
}
