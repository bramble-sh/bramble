import { useLingui } from "@lingui/react/macro";
import { usePasswordStrength } from "../../../hooks/usePasswordStrength";
import { MIN_RECOMMENDED_SCORE } from "../../../util/password-strength";
import { cn } from "./utils";

interface PasswordStrengthMeterProps {
	value: string;
	/** Caption above the bar. Defaults to "Strength". */
	label?: string;
	/** Reads out as breached instead of scoring: a leaked password is weak whatever zxcvbn says. */
	breached?: boolean;
	className?: string;
}

/** Password strength bar, hidden until zxcvbn has scored a non-empty field. */
export function PasswordStrengthMeter({
	value,
	label,
	breached,
	className = "mt-2",
}: PasswordStrengthMeterProps) {
	const { t } = useLingui();
	const score = usePasswordStrength(value);
	if (!value || score === null) return null;

	const tone =
		breached || score < 2 ? "destructive" : score < MIN_RECOMMENDED_SCORE ? "warn" : "ok";
	const barColor = tone === "ok" ? "bg-success" : tone === "warn" ? "bg-warning" : "bg-destructive";
	const textColor =
		tone === "ok" ? "text-success" : tone === "warn" ? "text-warning" : "text-destructive";
	// zxcvbn's five tiers, weakest first.
	const readout = [t`Very weak`, t`Weak`, t`Fair`, t`Strong`, t`Very strong`][score];

	return (
		<div className={cn("flex items-center gap-3", className)}>
			<div className="flex-1 h-1 bg-muted rounded-full overflow-hidden">
				<div
					className={`h-full rounded-full transition-all duration-300 ${barColor}`}
					style={{ width: breached ? "5%" : `${((score + 1) / 5) * 100}%` }}
				/>
			</div>
			<span className={`shrink-0 text-xs ${textColor}`}>
				<span className="sr-only">{label ?? t`Strength`}: </span>
				{breached ? t`Breached` : readout}
			</span>
		</div>
	);
}
