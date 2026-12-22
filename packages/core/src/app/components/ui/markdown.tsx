import { Square, SquareCheck } from "lucide-react";
import { Fragment, type ReactNode, useId, useMemo } from "react";
import { type Block, type Inline, type ListItem, parseMarkdown } from "../../../util/markdown";
import { cn } from "./utils";

// The tree is rebuilt from the text, so position is each node's identity.
function each<T>(items: T[], render: (item: T, i: number) => ReactNode) {
	return items.map((item, i) => <Fragment key={i}>{render(item, i)}</Fragment>);
}

function inlineNode(n: Inline): ReactNode {
	switch (n.t) {
		case "text":
			return n.v;
		case "code":
			return <code className="rounded bg-muted px-1 font-mono text-[0.9em]">{n.v}</code>;
		case "strong":
			return <strong className="font-semibold">{inline(n.c)}</strong>;
		case "em":
			return <em>{inline(n.c)}</em>;
		case "del":
			return <del>{inline(n.c)}</del>;
		case "link":
			return (
				<a
					href={n.href}
					target="_blank"
					rel="noreferrer noopener"
					title={n.href}
					className="text-primary underline underline-offset-2"
				>
					{inline(n.c)}
				</a>
			);
	}
}

const inline = (nodes: Inline[]) => each(nodes, inlineNode);

const lines = (rows: Inline[][]) =>
	each(rows, (row, k) => (
		<>
			{k > 0 && "\n"}
			{inline(row)}
		</>
	));

const HEADING = ["h3", "h4", "h5"] as const;
const HEADING_CLASS = ["text-base font-semibold", "text-sm font-semibold", "text-sm font-medium"];

function marker(item: ListItem, textId: string) {
	if (item.checked !== undefined) {
		const Icon = item.checked ? SquareCheck : Square;
		return (
			<span
				role="checkbox"
				aria-checked={item.checked}
				aria-readonly
				aria-labelledby={textId}
				className="flex h-5 items-center"
			>
				<Icon className={cn("size-4", item.checked ? "text-primary" : "text-muted-foreground")} />
			</span>
		);
	}
	if (item.marker !== "-") {
		return <span className="min-w-4 text-muted-foreground tabular-nums">{item.marker}</span>;
	}
	return (
		<span aria-hidden className="flex h-5 w-4 shrink-0 items-center justify-center">
			<span className="size-1.5 rounded-full bg-muted-foreground" />
		</span>
	);
}

function block(b: Block, id: string): ReactNode {
	switch (b.t) {
		case "p":
			return <p className="whitespace-pre-wrap">{lines(b.lines)}</p>;
		case "h": {
			const level = Math.min(b.level, 3) - 1;
			const Tag = HEADING[level] as (typeof HEADING)[number];
			return <Tag className={cn("whitespace-pre-wrap", HEADING_CLASS[level])}>{inline(b.c)}</Tag>;
		}
		case "quote":
			return (
				<blockquote className="whitespace-pre-wrap border-s-2 border-border ps-3 text-muted-foreground">
					{lines(b.lines)}
				</blockquote>
			);
		case "code":
			return (
				<pre className="overflow-x-auto rounded-md bg-muted px-3 py-2 font-mono text-xs">{b.v}</pre>
			);
		case "hr":
			return <hr className="my-2 border-border" />;
		case "gap":
			return <div aria-hidden style={{ height: `${b.n * 1.25}rem` }} />;
		case "list":
			return (
				<ul className="space-y-1">
					{each(b.items, (item, k) => (
						<li className="flex gap-2" style={{ paddingInlineStart: `${item.indent * 1.25}rem` }}>
							{marker(item, `${id}-${k}`)}
							<span id={`${id}-${k}`} className="min-w-0 flex-1 whitespace-pre-wrap">
								{inline(item.c)}
							</span>
						</li>
					))}
				</ul>
			);
	}
}

/** A note's markdown as React elements: never HTML, never an image. See docs/notes-markdown.md. */
export function Markdown({ source, className }: { source: string; className?: string }) {
	const blocks = useMemo(() => parseMarkdown(source), [source]);
	const id = useId();
	return (
		<div data-selectable className={cn("text-sm [overflow-wrap:anywhere]", className)}>
			{each(blocks, (b, i) => block(b, `${id}${i}`))}
		</div>
	);
}
