import { Trans, useLingui } from "@lingui/react/macro";
import { FileKey, KeyRound, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { SecurityKeyError } from "../../adapters/security-key";
import { useCan, usePlatform } from "../../context/PlatformContext";
import { type SecondFactor, SecondFactorError, type SecondFactors } from "../../vault/two-factor";
import { securityKeyErrorText, useKeyStatus } from "../hooks/useSecurityKeyPin";
import { useWebauthnUnlock } from "../hooks/useWebauthnUnlock";
import { KeyStatusLine } from "./KeyStatusLine";
import { Button } from "./ui/button";
import { PasswordField } from "./ui/password-field";

type Kind = "security-key" | "key-file";

/** A key file is a few lines; anything longer isn't one, and is never read whole. */
const MAX_KEY_FILE = 4096;

export interface SecondFactorInput {
	/** The vault asks for one, and for nothing this app can take. */
	blocked: boolean;
	/** Several people open the vault, and not all of them need one: the password is tried without. */
	optional: boolean;
	/** Whether it's asked for. Where it's optional, only once a master password didn't do. */
	shown: boolean;
	kind: Kind | null;
	/** Both can be used, so the user can turn one into the other. */
	choice: boolean;
	setKind(kind: Kind): void;
	file: { name: string; text: string } | null;
	pickFile(file: File | undefined): Promise<void>;
	clearFile(): void;
	typing: boolean;
	setTyping(on: boolean): void;
	code: string;
	setCode(code: string): void;
	/** Read its QR code with the camera, into the code field. */
	scan(): Promise<void>;
	pin: string;
	setPin(pin: string): void;
	error: string | null;
	/** Give up on a key that is still waited for. */
	giveUp(): void;
	/** What was given, null to go on without one, or undefined after saying what's missing. */
	take(): SecondFactor | null | undefined;
	/** Shows `e` here if it's about the second factor; false when it's about something else. */
	takeError(e: unknown): boolean;
}

/** The second factor a form asks for beside a master password. */
export function useSecondFactor(asks: SecondFactors | null): SecondFactorInput {
	const { t } = useLingui();
	const { securityKeyPin, shell } = usePlatform();
	const keys = useWebauthnUnlock() && asks?.securityKey === true;
	const files = asks?.keyFile === true;
	const [chosen, setChosen] = useState<Kind | null>(null);
	const kind =
		(keys && files ? chosen : null) ?? (keys ? "security-key" : files ? "key-file" : null);
	const [file, setFile] = useState<SecondFactorInput["file"]>(null);
	const [typing, setTyping] = useState(false);
	const [code, setCode] = useState("");
	const [pin, setPin] = useState("");
	const [error, setError] = useState<string | null>(null);
	const optional = asks?.notForAll === true;
	const [wanted, setWanted] = useState(false);
	const shown = kind !== null && (!optional || wanted);
	// Giving up fails the request, which is the user's choice rather than something to report.
	const gaveUp = useRef(false);
	const giveUp = useCallback(() => {
		gaveUp.current = true;
		void securityKeyPin?.cancel();
	}, [securityKeyPin]);

	/** Any change answers the error. */
	const and =
		<A,>(set: (value: A) => void) =>
		(value: A) => {
			setError(null);
			set(value);
		};

	return {
		blocked: asks !== null && !optional && kind === null,
		optional,
		shown,
		kind,
		choice: keys && files,
		setKind: and(setChosen),
		file,
		pickFile: async (picked) => {
			if (!picked) return;
			setError(null);
			// Too long to be one: the core says so, in the words for any other wrong file.
			const text = picked.size > MAX_KEY_FILE ? "" : await picked.text().catch(() => "");
			setFile({ name: picked.name, text });
		},
		clearFile: () => {
			setError(null);
			setFile(null);
		},
		typing,
		setTyping: and(setTyping),
		code,
		setCode: and(setCode),
		async scan() {
			setError(null);
			try {
				const scanned = await shell.scanQrFromActiveTab();
				if (!scanned) return;
				setTyping(true);
				setCode(scanned);
			} catch (e) {
				setError(e instanceof Error ? e.message : String(e));
			}
		},
		pin,
		setPin: and(setPin),
		error,
		giveUp,
		take() {
			gaveUp.current = false;
			setError(null);
			if (!shown) return null;
			if (kind === "security-key") {
				if (securityKeyPin && !pin && !securityKeyPin.pinOptional) {
					if (optional) return null;
					setError(t`Enter your security key's PIN.`);
					return undefined;
				}
				return { kind, ...(pin ? { pin } : {}) };
			}
			const text = typing ? code.trim() : file?.text;
			if (text === undefined || (typing && !text)) {
				if (optional) return null;
				setError(typing ? t`Enter your key file's code.` : t`Choose your key file.`);
				return undefined;
			}
			return { kind: "key-file", text };
		},
		takeError(e) {
			if (gaveUp.current) return true;
			if (e instanceof SecurityKeyError) {
				// A wrong PIN leaves the field empty for the next go, with the tries left under it.
				setPin("");
				setError(securityKeyErrorText(e, "unlock"));
				return true;
			}
			if (!(e instanceof SecondFactorError)) return false;
			if (e.reason === "or-second-factor" && kind !== null) setWanted(true);
			// Nothing to show it with here, so it's about the password.
			else if (!shown) return false;
			setError(e.message);
			return true;
		},
	};
}

/** The fields for it, under the master password in the same form. */
export function SecondFactorFields({
	input,
	busy,
	pickInWindow,
}: {
	input: SecondFactorInput;
	busy: boolean;
	/** Where a file picker would close what this is shown in: go on in a window instead. */
	pickInWindow?: () => void;
}) {
	const { t } = useLingui();
	const { shell, securityKeyPin } = usePlatform();
	const keyStatus = useKeyStatus(securityKeyPin);
	const camera = useCan("cameraScan");
	const picker = useRef<HTMLInputElement>(null);
	const { kind, shown, file, typing, error, giveUp } = input;
	const waiting = busy && kind === "security-key" && keyStatus !== null;
	useEffect(() => {
		if (!waiting) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") giveUp();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [waiting, giveUp]);
	if (!shown) return null;
	const link = (label: string, onClick: () => void) => (
		<Button
			variant="text"
			size="none"
			onClick={onClick}
			disabled={busy && !waiting}
			className="py-0.5 text-start text-xs"
		>
			{label}
		</Button>
	);

	return (
		<div className="space-y-1.5">
			{kind === "security-key" &&
				(securityKeyPin ? (
					<>
						<PasswordField
							label={t`Security key PIN`}
							startAdornment={<KeyRound className="w-4 h-4" />}
							value={input.pin}
							onChange={(e) => input.setPin(e.target.value)}
							disabled={busy}
							error={error ?? undefined}
						/>
						<KeyStatusLine state={busy ? keyStatus : null} />
					</>
				) : (
					<p className="flex items-center gap-1.5 text-xs text-muted-foreground">
						<KeyRound className="w-3.5 h-3.5 shrink-0" />
						<Trans comment="Right after this button is pressed, the system asks the user to touch their security key">
							You'll be asked for your security key next.
						</Trans>
					</p>
				))}
			{kind === "key-file" &&
				(typing ? (
					<PasswordField
						label={t`Key file code`}
						startAdornment={<FileKey className="w-4 h-4" />}
						value={input.code}
						onChange={(e) => input.setCode(e.target.value)}
						disabled={busy}
						className="font-mono"
						error={error ?? undefined}
					/>
				) : (
					<>
						<input
							ref={picker}
							type="file"
							data-testid="key-file-input"
							className="hidden"
							// Keep the app as it is while the OS picker covers it (mobile).
							onClick={() => shell.notifyFilePickerOpening?.()}
							onChange={(e) => {
								// Reset after handling, so picking the same file again is a change.
								const el = e.currentTarget;
								void input.pickFile(el.files?.[0]).finally(() => {
									el.value = "";
								});
							}}
						/>
						{file ? (
							<div className="flex items-center gap-2 rounded-control border border-border py-1.5 ps-3 pe-1.5 text-sm">
								<FileKey className="w-4 h-4 shrink-0 text-muted-foreground" />
								<span className="min-w-0 flex-1 truncate">{file.name}</span>
								<Button
									variant="ghost"
									size="none"
									onClick={input.clearFile}
									disabled={busy}
									aria-label={t`Remove key file`}
									className="p-1.5 text-muted-foreground"
								>
									<X className="w-3.5 h-3.5" />
								</Button>
							</div>
						) : (
							<Button
								variant="secondary"
								size="none"
								fullWidth
								onClick={() => (pickInWindow ? pickInWindow() : picker.current?.click())}
								disabled={busy}
								className="py-2 text-sm"
							>
								<FileKey className="w-4 h-4" />
								<Trans>Choose key file</Trans>
							</Button>
						)}
					</>
				))}
			{error && !(kind === "key-file" ? typing : securityKeyPin) && (
				<p role="alert" className="text-xs text-destructive">
					{error}
				</p>
			)}
			<div className="flex flex-wrap gap-x-4">
				{kind === "key-file" &&
					(typing
						? link(t`Choose the file instead`, () => input.setTyping(false))
						: !file && link(t`Type its code instead`, () => input.setTyping(true)))}
				{kind === "key-file" && camera && !file && link(t`Scan its code`, () => void input.scan())}
				{waiting && link(t`Cancel`, giveUp)}
				{input.choice &&
					!waiting &&
					(kind === "key-file"
						? link(t`Use security key instead`, () => input.setKind("security-key"))
						: link(t`Use key file instead`, () => input.setKind("key-file")))}
			</div>
		</div>
	);
}
