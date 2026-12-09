import { useLingui } from "@lingui/react/macro";
import { useRef } from "react";
import { VAULT_COLORS, type VaultColor, vaultColorClass } from "../../vault/vault-colors";
import { Button } from "./ui/button";
import { cn } from "./ui/utils";

/** The vault colours as a row of swatches, after Bramble's own when `withDefault`. */
export function VaultColorPicker({
	value,
	onChange,
	withDefault = false,
	className,
}: {
	value: VaultColor | undefined;
	onChange: (color: VaultColor | undefined) => void;
	/** Lead with Bramble's own colour (Old rose), which is no colour of the vault's own. */
	withDefault?: boolean;
	className?: string;
}) {
	const { t } = useLingui();
	const names: Record<VaultColor, string> = {
		berry: t`Berry`,
		leaf: t`Leaf`,
		sky: t`Sky`,
		honey: t`Honey`,
		rust: t`Rust`,
		teal: t`Teal`,
		rose: t`Rose`,
		slate: t`Slate`,
		mono: t`Black and white`,
	};
	const group = useRef<HTMLDivElement>(null);
	// The swatches in order; "none" is Bramble's own colour, a vault with no colour of its own.
	const options: (VaultColor | "none")[] = withDefault
		? ["none", ...VAULT_COLORS]
		: [...VAULT_COLORS];
	const current: VaultColor | "none" = value ?? "none";
	const label = (c: VaultColor | "none") => (c === "none" ? t`Default` : names[c]);
	const pick = (c: VaultColor | "none") => onChange(c === "none" ? undefined : c);
	// One Tab stop, on the colour picked; the arrow keys move between them, as a radio group does.
	const focusable = options.includes(current) ? current : options[0];
	const step = (from: VaultColor | "none", by: number) => {
		const i = options.indexOf(from);
		const next = options[(i + by + options.length) % options.length] as VaultColor | "none";
		pick(next);
		group.current?.querySelector<HTMLElement>(`[data-color="${next}"]`)?.focus();
	};
	return (
		<div
			ref={group}
			role="radiogroup"
			aria-label={t`Vault color`}
			className={cn("flex flex-wrap gap-2.5", className)}
		>
			{options.map((c) => (
				<Button
					key={c}
					variant="link"
					size="none"
					role="radio"
					data-color={c}
					aria-checked={current === c}
					aria-label={label(c)}
					title={label(c)}
					tabIndex={c === focusable ? 0 : -1}
					onClick={() => pick(c)}
					onKeyDown={(e) => {
						const by =
							e.key === "ArrowRight" || e.key === "ArrowDown"
								? 1
								: e.key === "ArrowLeft" || e.key === "ArrowUp"
									? -1
									: 0;
						if (by === 0) return;
						e.preventDefault();
						step(c, by);
					}}
					// The colour is the choice, so a Windows contrast theme mustn't paint over it; the
					// ring it draws the chosen one with goes too, so that one gets an outline.
					className={cn(
						"w-7 h-7 rounded-full ring-offset-2 ring-offset-background transition-shadow forced-colors:forced-color-adjust-none",
						"shadow-[inset_0_0_0_1px_oklch(0%_0_0/0.16)] dark:shadow-[inset_0_0_0_1px_oklch(100%_0_0/0.2)]",
						vaultColorClass(c === "none" ? undefined : c).swatch,
						current === c
							? "ring-2 ring-foreground forced-colors:outline-2 forced-colors:outline-offset-2 forced-colors:outline-[CanvasText]"
							: "hover:ring-2 hover:ring-border",
					)}
				/>
			))}
		</div>
	);
}
