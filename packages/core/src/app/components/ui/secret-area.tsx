import { useLingui } from "@lingui/react/macro";
import { Eye, EyeOff } from "lucide-react";
import { type ComponentProps, forwardRef, useId } from "react";
import { useRevealState } from "../../hooks/useRevealState";
import { FieldAction } from "./field-action";
import { BELOW_LABEL, FieldOutline } from "./field-outline";
import { cn } from "./utils";

interface SecretAreaProps extends Omit<ComponentProps<"textarea">, "id" | "placeholder"> {
	label: string;
	error?: string;
	// Start revealed instead of masked (e.g. when there's nothing secret to hide yet).
	defaultRevealed?: boolean;
}

/**
 * Multi-line secret field for SSH keys etc. Masking uses CSS `-webkit-text-security`
 * (Chromium-only) so the textarea stays editable while hidden.
 */
export const SecretArea = forwardRef<HTMLTextAreaElement, SecretAreaProps>(function SecretArea(
	{ label, error, className, disabled, rows = 6, defaultRevealed = false, ...props },
	ref,
) {
	const { t } = useLingui();
	const id = useId();
	const invalid = Boolean(error);
	const [revealed, setRevealed] = useRevealState(defaultRevealed);
	return (
		<div>
			<div className="group relative isolate">
				<textarea
					ref={ref}
					id={id}
					rows={rows}
					disabled={disabled}
					placeholder=" "
					spellCheck={false}
					autoCapitalize="off"
					autoCorrect="off"
					aria-invalid={invalid || undefined}
					className={cn(
						"peer relative block w-full appearance-none bg-transparent",
						"px-3.5 pb-2.5 pe-10 text-sm text-foreground font-mono resize-none",
						BELOW_LABEL,
						"placeholder-transparent outline-none",
						"disabled:opacity-50 disabled:cursor-not-allowed",
						// Mask characters while hidden, editable unlike type=password.
						!revealed && "[-webkit-text-security:disc]",
						className,
					)}
					{...props}
				/>
				<FieldAction
					onClick={() => setRevealed((v) => !v)}
					className="absolute inset-e-2 top-2 z-10"
					aria-label={revealed ? t`Hide value` : t`Show value`}
				>
					{revealed ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
				</FieldAction>
				<FieldOutline invalid={invalid} />
				<label
					htmlFor={id}
					className={cn(
						"pointer-events-none absolute inset-s-3.5 top-[1.4rem] origin-left rtl:origin-right",
						"whitespace-nowrap truncate max-w-[calc(100%_-_28px)] peer-focus:max-w-[calc((100%_-_28px)/0.72)] peer-[:not(:placeholder-shown)]:max-w-[calc((100%_-_28px)/0.72)]",
						"text-sm text-muted-foreground transition-all duration-150",
						"peer-focus:top-[0.25rem] peer-focus:scale-[0.72]",
						"peer-[:not(:placeholder-shown)]:top-[0.25rem] peer-[:not(:placeholder-shown)]:scale-[0.72]",
						"peer-[:not(:placeholder-shown)]:transition-none",
						invalid && "text-destructive",
					)}
				>
					{label}
				</label>
			</div>
			{error && <p className="text-xs text-destructive mt-1">{error}</p>}
		</div>
	);
});
