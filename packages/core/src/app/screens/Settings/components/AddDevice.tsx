import { Trans, useLingui } from "@lingui/react/macro";
import { Check, Copy, Loader2 } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";
import type { EnrollApproval } from "../../../../adapters/shell";
import { useCan, usePlatform } from "../../../../context/PlatformContext";
import { BrambleGlyph } from "../../../components/BrambleGlyph";
import { SasDisplay } from "../../../components/SasDisplay";
import { breakable } from "../../../components/ui/breakable";
import { Button } from "../../../components/ui/button";
import { ModalHeader } from "../../../components/ui/modal";
import { PillTab, PillTabs } from "../../../components/ui/segmented";
import { cn } from "../../../components/ui/utils";

// The Add a device dialog: the steps for the other device, then the symbols to compare once it
// joins. See docs/short-pairing-code.md.

/** A short code alone is always 25 squares across at the strongest repair level, plus the margin. */
const LOGO_QR_ACROSS = 25 + 2 * 2;
/** Squares under the logo. The code still reads with 7 covered; at 9 it often doesn't. */
const LOGO_SQUARES = 7;
const QR_SIZE = 148;

const QR_BOX =
	"rounded-xl bg-white p-1.5 ring-1 ring-border forced-colors:forced-color-adjust-none";

/** The short code as a QR small enough to sit in a step, with the Bramble logo over its middle.
 * One that names a relay after "@" is longer, so it keeps every square. */
export function ShortCodeQr({ code, title }: { code: string; title: string }) {
	const logo = !code.includes("@");
	const size = `${(LOGO_SQUARES / LOGO_QR_ACROSS) * 100}%`;
	return (
		<div className={cn(QR_BOX, "w-fit")}>
			<div className="relative">
				<QRCodeSVG
					value={code}
					size={QR_SIZE}
					level={logo ? "H" : "M"}
					marginSize={2}
					title={title}
					className="block"
				/>
				{logo && (
					<span
						data-testid="qr-logo"
						className="absolute inset-0 m-auto flex bg-white text-black"
						style={{ width: size, height: size }}
					>
						<BrambleGlyph className="size-full" />
					</span>
				)}
			</div>
		</div>
	);
}

/** A short code with a soft break after each hyphen, as digits either side of one don't break on
 * their own; a relay after "@" breaks like an address. */
function shortCodeWithBreaks(code: string): ReactNode {
	const [digits = "", relay] = code.split(" @ ");
	const groups = digits.split("-");
	return (
		<>
			{groups.map((group, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: a group can repeat; its place is its identity
				<Fragment key={i}>
					{group}
					{i < groups.length - 1 && (
						<>
							-<wbr />
						</>
					)}
				</Fragment>
			))}
			{relay !== undefined && <> @ {breakable(relay)}</>}
		</>
	);
}

/** Copies text, and says so for a moment. */
function useCopy(onCopy: () => void): [boolean, (text: string) => void] {
	const [copied, setCopied] = useState(false);
	useEffect(() => {
		if (!copied) return;
		const id = setTimeout(() => setCopied(false), 1500);
		return () => clearTimeout(id);
	}, [copied]);
	const copy = (text: string) => {
		onCopy();
		void (async () => {
			try {
				await navigator.clipboard.writeText(text);
				setCopied(true);
			} catch {
				// Clipboard can be blocked; the short code stays on screen to type.
			}
		})();
	};
	return [copied, copy];
}

/** The short code with its Copy button. Its type shrinks to fit one line (a monospace character is
 * 0.65 to 0.67em, tracked), down to 1rem; past that it wraps after a hyphen, and only shrinks
 * further to keep a group of four and its hyphen whole beside the button (#423). */
function ShortCode({ code, onCopy }: { code: string; onCopy: () => void }) {
	const { t } = useLingui();
	const [copied, copy] = useCopy(onCopy);
	return (
		<div className="@container">
			<div className="flex items-center gap-1">
				{/* biome-ignore lint/a11y/useSemanticElements: an input can't wrap */}
				{/* biome-ignore lint/a11y/useKeyWithClickEvents: the Copy button is the keyboard's way to copy */}
				<div
					role="textbox"
					aria-readonly
					aria-label={t`Short code`}
					tabIndex={0}
					onFocus={(e) => window.getSelection()?.selectAllChildren(e.currentTarget)}
					onClick={() => copy(code)}
					style={{
						fontSize: `min(max(1rem, min(1.25rem, calc((100cqi - 2.5rem) / ${code.length * 0.65}))), calc((100cqi - 20px - 16px * var(--icon-scale)) / 3.4))`,
					}}
					className="min-w-0 cursor-pointer font-mono tracking-wider text-foreground text-balance wrap-break-word select-all focus:outline-none"
				>
					{shortCodeWithBreaks(code)}
				</div>
				<Button
					variant="ghost"
					size="none"
					onClick={() => copy(code)}
					className="shrink-0 p-1.5"
					aria-label={t`Copy short code`}
				>
					{copied ? <Check className="w-4 h-4 text-tint-ink" /> : <Copy className="w-4 h-4" />}
				</Button>
			</div>
		</div>
	);
}

/** Copy the full code, or share it where the app can. */
function FullCodeButtons({ code, onCopy }: { code: string; onCopy: () => void }) {
	const { shell } = usePlatform();
	const [copied, copy] = useCopy(onCopy);
	return (
		<div className="flex shrink-0 flex-wrap gap-2">
			<Button variant="secondary" size="sm" onClick={() => copy(code)}>
				{copied ? <Trans>Copied</Trans> : <Trans>Copy full code</Trans>}
			</Button>
			{shell.shareText && (
				<Button
					variant="secondary"
					size="sm"
					onClick={() => {
						onCopy();
						void shell.shareText?.(code);
					}}
				>
					<Trans>Share</Trans>
				</Button>
			)}
		</div>
	);
}

function Step({ n, say, children }: { n: number; say: ReactNode; children?: ReactNode }) {
	return (
		<li className="flex gap-3">
			<span className="icon-sized flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-semibold">
				{n}
			</span>
			<div className="min-w-0 flex-1">
				<p className="text-base leading-snug">{say}</p>
				{children && <div className="pt-2">{children}</div>}
			</div>
		</li>
	);
}

/** A question under Need help?, with its answer. */
function Help({
	ask,
	children,
	action,
}: {
	ask: ReactNode;
	children: ReactNode;
	action?: ReactNode;
}) {
	return (
		<div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
			<div className="min-w-0 flex-1 basis-48">
				<p className="font-medium text-foreground">{ask}</p>
				<div>{children}</div>
			</div>
			{action}
		</div>
	);
}

/** m:ss for the invite countdown. */
const mmss = (seconds: number): string =>
	`${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

interface AddDeviceStepsProps {
	/** The full pairing code, which works for as long as the invite does. */
	code: string;
	/** Null when this invite has none, or once it has stopped working. */
	shortCode: string | null;
	/** Too many wrong tries ended the short code. */
	withdrawn: boolean;
	/** A device used the short code and is on its way, so there is nothing to scan or type. */
	arriving: boolean;
	/** An attempt that failed without ending the invite. */
	note: string | null;
	secondsLeft: number | null;
	/** The code is being copied or shared, to be entered in another app. */
	onCopy: () => void;
	onClose: () => void;
}

/** What to do on the other device, for a phone or a computer. */
export function AddDeviceSteps({
	code,
	shortCode,
	withdrawn,
	arriving,
	note,
	secondsLeft,
	onCopy,
	onClose,
}: AddDeviceStepsProps) {
	const { t } = useLingui();
	// A phone mostly adds a computer; anything else, a phone. Only the phone apps scan.
	const onPhone = useCan("cameraScan");
	const [phone, setPhone] = useState(!onPhone);
	const [help, setHelp] = useState(false);
	const helpRef = useRef<HTMLDivElement>(null);
	// The extension's popup is too short for the steps and the help: opened, it would start below the
	// edge, with only its line to see.
	useEffect(() => {
		if (help) helpRef.current?.scrollIntoView?.({ block: "nearest" });
	}, [help]);

	// The other device's own labels, so the steps always say what is on its screen.
	const addVault = t`Add a vault`;
	const add = <span className="whitespace-nowrap">{addVault}</span>;
	const join = <span className="whitespace-nowrap">{t`Join a device`}</span>;
	const path = (
		<strong className="font-semibold">
			<Trans>
				{add} → {join}
			</Trans>
		</strong>
	);
	const enterInstead = (
		<strong className="font-semibold text-foreground">{t`Enter code instead`}</strong>
	);

	const connecting = (
		<p className="flex items-center gap-2 text-sm text-muted-foreground">
			<Loader2 className="w-4 h-4 shrink-0 animate-spin" />
			<Trans>Connecting to your other device…</Trans>
		</p>
	);

	return (
		<div className="space-y-4 p-5">
			<ModalHeader title={<Trans>Add a device</Trans>} onClose={onClose} />
			<PillTabs>
				<PillTab active={phone} onClick={() => setPhone(true)}>
					<Trans context="kind of device">Phone</Trans>
				</PillTab>
				<PillTab active={!phone} onClick={() => setPhone(false)}>
					<Trans context="kind of device">Computer</Trans>
				</PillTab>
			</PillTabs>
			{withdrawn ? (
				<p className="text-xs text-warning">
					<Trans>Too many wrong tries. The code below has changed.</Trans>
				</p>
			) : (
				note !== null && <p className="text-xs text-warning">{note}</p>
			)}
			<ol className="space-y-4">
				<Step
					n={1}
					say={
						phone ? (
							<Trans>Open Bramble on your phone and tap {path}</Trans>
						) : (
							<Trans>Open Bramble on the other computer and choose {path}</Trans>
						)
					}
				/>
				{phone ? (
					<Step n={2} say={<Trans>Scan this code</Trans>}>
						{arriving ? (
							// As tall as the code it stands in for, so the dialog doesn't jump.
							<div className="flex h-40 items-center">{connecting}</div>
						) : shortCode !== null ? (
							<ShortCodeQr code={shortCode} title={t`QR code`} />
						) : (
							<div className={cn(QR_BOX, "max-w-80")}>
								<QRCodeSVG
									value={code}
									size={320}
									marginSize={2}
									title={t`QR code`}
									className="block h-auto w-full"
								/>
							</div>
						)}
					</Step>
				) : (
					<Step
						n={2}
						say={
							shortCode !== null || arriving ? (
								<Trans>Type this code</Trans>
							) : (
								<Trans>Paste this code</Trans>
							)
						}
					>
						{arriving ? (
							connecting
						) : shortCode !== null ? (
							<ShortCode code={shortCode} onCopy={onCopy} />
						) : (
							<div className="space-y-2">
								{/* Wrapped, not one line: a one-line field showed a few dozen of its ~300
								    characters, and that part got typed by hand (issue #283). */}
								<textarea
									readOnly
									aria-label={t`Pairing code`}
									value={code}
									rows={4}
									spellCheck={false}
									onFocus={(e) => e.currentTarget.select()}
									className="block w-full resize-none rounded-lg border border-input-border bg-transparent px-3 py-1.5 font-mono text-xs break-all focus:border-primary focus:outline-none"
								/>
								<FullCodeButtons code={code} onCopy={onCopy} />
							</div>
						)}
					</Step>
				)}
				<Step n={3} say={<Trans>Enter your master password there</Trans>} />
			</ol>
			<div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
				<span className="tabular-nums">
					{secondsLeft !== null && <Trans>Expires in {mmss(secondsLeft)}</Trans>}
				</span>
				<Button
					variant="link"
					size="none"
					className="text-xs"
					aria-expanded={help}
					onClick={() => setHelp((open) => !open)}
				>
					<Trans>Need help?</Trans>
				</Button>
			</div>
			{help && (
				<div
					ref={helpRef}
					className="scroll-mb-5 space-y-3 border-t border-border pt-4 text-sm text-muted-foreground"
				>
					{phone && !arriving && (
						<Help
							ask={<Trans>Can't scan it?</Trans>}
							action={shortCode === null && <FullCodeButtons code={code} onCopy={onCopy} />}
						>
							{shortCode !== null ? (
								<>
									<Trans>Tap {enterInstead} and type:</Trans>
									<ShortCode code={shortCode} onCopy={onCopy} />
								</>
							) : (
								<Trans>Tap {enterInstead} and paste the full code.</Trans>
							)}
						</Help>
					)}
					<Help ask={<Trans>Can't find {addVault}?</Trans>}>
						{phone ? (
							<Trans>Tap the vault's name at the top.</Trans>
						) : (
							<Trans>Choose the vault's name at the top.</Trans>
						)}
					</Help>
					{!phone && shortCode !== null && (
						<Help
							ask={<Trans>Older version there?</Trans>}
							action={<FullCodeButtons code={code} onCopy={onCopy} />}
						>
							<Trans>Paste the full code instead.</Trans>
						</Help>
					)}
				</div>
			)}
		</div>
	);
}

/** How long Approve waits: these symbols take the place of the steps, so they can appear under a
 * press meant for something there. */
export const APPROVE_AFTER_MS = 600;

/** The last gate before the vault leaves this device: do both screens show the same symbols?
 * Closing it is a refusal, as the host treats it. */
export function ApproveDevice({
	approval,
	onAnswer,
}: {
	approval: EnrollApproval;
	onAnswer: (approved: boolean) => void;
}) {
	const [ready, setReady] = useState(false);
	useEffect(() => {
		const id = setTimeout(() => setReady(true), APPROVE_AFTER_MS);
		return () => clearTimeout(id);
	}, []);
	return (
		<div className="space-y-5 p-5">
			<ModalHeader
				title={<Trans>Does the other device show these?</Trans>}
				onClose={() => onAnswer(false)}
			/>
			<SasDisplay digits={approval.sas} emoji={approval.sasEmoji} />
			<div className="flex flex-wrap justify-end gap-2">
				<Button variant="destructiveOutline" size="sm" onClick={() => onAnswer(false)}>
					<Trans>No, reject</Trans>
				</Button>
				<Button variant="secondary" size="sm" disabled={!ready} onClick={() => onAnswer(true)}>
					<Trans>Yes, approve</Trans>
				</Button>
			</div>
		</div>
	);
}
