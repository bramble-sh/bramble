import { useLingui } from "@lingui/react/macro";
import { ChevronLeft } from "lucide-react";

/** The back button shared by the app header (AppLayout) and the setup shell, so both stay visually
 * identical: a chevron in the tint. Caller supplies the navigation via onClick. */
export function BackButton({ onClick, className }: { onClick: () => void; className?: string }) {
	const { t } = useLingui();
	return (
		<button
			type="button"
			onClick={onClick}
			className={`icon-sized flex shrink-0 items-center justify-center w-9 h-9 -ml-1.5 rounded-full text-tint-ink hover:bg-muted active:scale-[0.95] transition-all${
				className ? ` ${className}` : ""
			}`}
			aria-label={t`Go back`}
			title={t`Go back`}
		>
			<ChevronLeft className="w-6 h-6" strokeWidth={2.2} />
		</button>
	);
}
