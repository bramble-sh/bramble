import { Check } from "lucide-react";
import type { ReactNode } from "react";
import { BrambleGlyph } from "./BrambleGlyph";

/** A screen of its own (import, restore): Bramble's glyph in the tint over the screen's title, as
 *  the vault picker and the setup screens open. */
export function GlyphHeader({ title, subtitle }: { title: ReactNode; subtitle?: ReactNode }) {
	return (
		<div className="text-center mb-6">
			<BrambleGlyph className="size-12 text-foreground mb-3 inline-block" />
			<h1 className="font-heading text-2xl leading-tight">{title}</h1>
			{subtitle && <p className="mt-1 text-sm text-muted-foreground">{subtitle}</p>}
		</div>
	);
}

/** Over a finished screen's title (imported, restored, ready): a check in the tint on a quiet tile. */
export function DoneMark() {
	return (
		<span
			aria-hidden
			className="icon-sized inline-flex size-14 items-center justify-center rounded-full bg-muted"
		>
			<Check className="size-7 text-tint-ink" />
		</span>
	);
}
