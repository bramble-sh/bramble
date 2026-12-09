import { useLingui } from "@lingui/react/macro";
import { Check, Copy } from "lucide-react";
import { useEffect, useState } from "react";
import { type ParsedTotp, totpAt } from "../../util/totp";
import { Button } from "./ui/button";
import { cn } from "./ui/utils";

/** The current code for an authenticator key, recomputed every second, with a countdown ring. */
export function TotpCode({
	totp,
	copied,
	onCopy,
}: {
	totp: ParsedTotp["totp"];
	copied: boolean;
	onCopy: (code: string) => void;
}) {
	const { t } = useLingui();
	const [now, setNow] = useState(() => Date.now());

	useEffect(() => {
		const id = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(id);
	}, []);

	const { code, secondsRemaining } = totpAt(totp, now);

	return (
		<div className="flex items-center justify-between gap-3">
			<div className="flex items-baseline gap-3 font-mono text-2xl tracking-wider tabular-nums">
				{code.length === 6 ? (
					<>
						<span>{code.slice(0, 3)}</span>
						<span>{code.slice(3)}</span>
					</>
				) : (
					<span>{code}</span>
				)}
			</div>
			<div className="flex items-center gap-3">
				<CountdownRing remaining={secondsRemaining} period={totp.period} />
				<Button
					variant="ghost"
					size="none"
					onClick={() => onCopy(code)}
					className="p-1.5 rounded-md"
					aria-label={t`Copy verification code`}
				>
					{copied ? <Check className="w-4 h-4 text-primary" /> : <Copy className="w-4 h-4" />}
				</Button>
			</div>
		</div>
	);
}

/** Ring + number that drains as the current code ages out, turning red in the final few seconds. */
function CountdownRing({ remaining, period }: { remaining: number; period: number }) {
	const { t } = useLingui();
	const radius = 11;
	const circumference = 2 * Math.PI * radius;
	const fraction = Math.max(0, Math.min(1, remaining / period));
	const low = remaining <= 5;
	return (
		<div
			className="relative flex items-center justify-center w-7 h-7"
			title={t`${remaining}s left`}
		>
			<svg width="28" height="28" viewBox="0 0 28 28" className="-rotate-90" aria-hidden="true">
				<circle cx="14" cy="14" r={radius} fill="none" strokeWidth="2" className="stroke-muted" />
				<circle
					cx="14"
					cy="14"
					r={radius}
					fill="none"
					strokeWidth="2"
					strokeLinecap="round"
					strokeDasharray={circumference}
					strokeDashoffset={circumference * (1 - fraction)}
					className={low ? "stroke-destructive" : "stroke-foreground"}
					style={{ transition: "stroke-dashoffset 1s linear" }}
				/>
			</svg>
			<span
				className={`absolute text-2xs tabular-nums ${
					low ? "text-destructive" : "text-muted-foreground"
				}`}
			>
				{remaining}
			</span>
		</div>
	);
}

/**
 * The current code as a detail row's value, as the mockup draws it: the code in monospace at the
 * row's size, a small ring in the tint draining with the seconds, and the seconds left. Both turn
 * red for the last five.
 */
export function TotpLine({ totp }: { totp: ParsedTotp["totp"] }) {
	const { i18n } = useLingui();
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const id = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(id);
	}, []);
	const { code, secondsRemaining } = totpAt(totp, now);
	const low = secondsRemaining <= 5;
	const radius = 7.5;
	const circumference = 2 * Math.PI * radius;
	const fraction = Math.max(0, Math.min(1, secondsRemaining / totp.period));
	// "19s", "19 s", "19초": the locale's own short form, with no string of ours to translate.
	const seconds = new Intl.NumberFormat(i18n.locale, {
		style: "unit",
		unit: "second",
		unitDisplay: "narrow",
	}).format(secondsRemaining);
	return (
		<span className="flex items-center gap-2 text-sm">
			<span className="font-mono tabular-nums">
				{code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code}
			</span>
			<svg viewBox="0 0 20 20" className="size-4 shrink-0 -rotate-90" aria-hidden="true">
				<circle cx="10" cy="10" r={radius} fill="none" strokeWidth="3" className="stroke-muted" />
				<circle
					cx="10"
					cy="10"
					r={radius}
					fill="none"
					strokeWidth="3"
					strokeDasharray={circumference}
					strokeDashoffset={circumference * (1 - fraction)}
					className={low ? "stroke-destructive" : "stroke-tint-ink"}
					style={{ transition: "stroke-dashoffset 1s linear" }}
				/>
			</svg>
			<span
				className={cn("text-xs tabular-nums", low ? "text-destructive" : "text-muted-foreground")}
			>
				{seconds}
			</span>
		</span>
	);
}
