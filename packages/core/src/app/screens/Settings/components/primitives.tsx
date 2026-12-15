import { useLayoutEffect, useRef, useState } from "react";

interface SectionProps {
	icon?: React.ReactNode;
	title: string;
	children: React.ReactNode;
}

/**
 * A group of Settings rows under its name, in small italic type: no card around it, no icon. A
 * group whose rows all render themselves away (a platform without the feature) goes with them,
 * and is back when one arrives. Read from the rows rather than left to `:has(:empty)`, which
 * WebKit before April 2026 never checks again (webkit.org/b/286403).
 */
export function Section({ title, children }: SectionProps) {
	const rows = useRef<HTMLDivElement>(null);
	const [empty, setEmpty] = useState(false);
	useLayoutEffect(() => {
		const el = rows.current;
		if (!el) return;
		const read = () => setEmpty(!el.hasChildNodes());
		read();
		const observer = new MutationObserver(read);
		observer.observe(el, { childList: true });
		return () => observer.disconnect();
	}, []);
	return (
		<section hidden={empty}>
			<h3 className="font-heading font-normal italic text-sm text-muted-foreground pt-5 pb-2">
				{title}
			</h3>
			<div ref={rows} className="space-y-4">
				{children}
			</div>
		</section>
	);
}

interface RowProps {
	icon?: React.ReactNode;
	title: string;
	subtitle: string;
	children: React.ReactNode;
}

/**
 * The setting and its one-line reason at left, its switch, value or button at right. When large
 * text leaves the words too little room beside the control, the control moves under them and a
 * select (the `w-40` wrapper) takes the full width. `icon` is accepted but not drawn.
 */
export function Row({ title, subtitle, children }: RowProps) {
	return (
		<div className="@container">
			<div className="flex items-center justify-between gap-3 @max-[19rem]:flex-col @max-[19rem]:items-stretch">
				<div className="min-w-0">
					<p className="text-sm font-medium">{title}</p>
					<p className="text-xs text-muted-foreground mt-0.5 leading-snug">{subtitle}</p>
				</div>
				<div className="shrink-0 @max-[19rem]:[&>.w-40]:w-full">{children}</div>
			</div>
		</div>
	);
}

interface RowGroupProps {
	label: string;
	children: React.ReactNode;
}

/** Captioned group of rows inside a Section, for a section that splits into two concerns
 * (e.g. our own backup format vs other vendors'). h4 keeps the heading order under Section's h3. */
export function RowGroup({ label, children }: RowGroupProps) {
	return (
		<div className="space-y-4">
			<h4 className="text-xs font-semibold text-muted-foreground">{label}</h4>
			{children}
		</div>
	);
}
