import { useLingui } from "@lingui/react/macro";
import {
	Archive,
	ArrowUpDown,
	ChevronDown,
	type LucideIcon,
	Paperclip,
	Search,
	Tag,
	X,
} from "lucide-react";
import {
	type KeyboardEvent,
	type ReactNode,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import { tagKey } from "../../../vault/tags";
import { Button } from "../../components/ui/button";
import { ScrollEdgeFades, useScrollEdges } from "../../components/ui/scroll-edges";
import { TextField } from "../../components/ui/text-field";
import { useModeList } from "../../entry-modes/use-mode-list";
import {
	completeTagFragment,
	type SortKey,
	type TypeFilter,
	trailingTagFragment,
	type VaultSearch,
} from "./vault-search";

interface VaultSearchBarProps {
	search: VaultSearch;
	onChange: (patch: Partial<VaultSearch>) => void;
	/**
	 * How many entries are archived. The archive toggle appears only once there is
	 * something in there (or while the archive is open), so a vault that never uses the
	 * feature keeps a two-control bar. Discovery happens at the entry, where the archive
	 * action lives.
	 */
	archivedCount: number;
	/** How many listed entries have an attachment. Like the archive toggle, the attachments
	 * toggle appears only when that is more than none (or while it is on). */
	attachedCount: number;
	/** The vault's tag vocabulary, offered while the user is typing a `#` token. */
	tags: string[];
	/** Rendered to the right of the search input (the add-entry control). */
	trailing?: ReactNode;
	/** Ends the control line: the button into selection mode. */
	selectButton?: ReactNode;
	/** In selection mode, the selection bar, which takes the control line's place. */
	selecting?: ReactNode;
	/** Nothing in the vault: no control line, as there is nothing to sort, filter or select. */
	empty?: boolean;
}

interface SelectPillProps<T extends string> {
	icon: LucideIcon;
	label: string;
	value: T;
	options: { value: T; label: string }[];
	onChange: (value: T) => void;
	className?: string;
}

/**
 * A compact one-of-N control: an icon, the chosen option, a chevron.
 *
 * The native select is the invisible layer on top, because a visible one is
 * sized by its widest option and in a language like Spanish that took most of
 * the row (leaving the filters stacked one per line). The painted label
 * truncates instead, and tapping anywhere still opens the platform's own picker.
 */
interface FilterToggleProps {
	icon: LucideIcon;
	count: number;
	pressed: boolean;
	onToggle: () => void;
	label: string;
	title: string;
}

/** An on/off filter chip. The count is the point of the resting state: it says there is
 * something to show without the user having to switch it on. */
function FilterToggle({ icon: Icon, count, pressed, onToggle, label, title }: FilterToggleProps) {
	return (
		<Button
			variant="link"
			size="none"
			onClick={onToggle}
			aria-pressed={pressed}
			aria-label={label}
			title={title}
			className={`shrink-0 flex items-center gap-1 rounded-md px-1.5 py-1 text-xs transition-colors pointer-coarse:py-2 ${
				pressed
					? "bg-muted text-foreground font-semibold"
					: "text-muted-foreground hover:text-foreground"
			}`}
		>
			<Icon className="w-3.5 h-3.5 shrink-0" />
			<span className="tabular-nums">{count}</span>
		</Button>
	);
}

function SelectPill<T extends string>({
	icon: Icon,
	label,
	value,
	options,
	onChange,
	className = "",
}: SelectPillProps<T>) {
	const current = options.find((o) => o.value === value)?.label ?? "";
	return (
		<div
			className={`relative flex items-center gap-1 rounded-md py-1 text-xs font-medium text-tint-ink transition-opacity hover:opacity-80 focus-within:outline-2 focus-within:outline-ring ${className}`}
		>
			<Icon className="w-3.5 h-3.5 shrink-0" />
			<span className="truncate whitespace-nowrap text-start">{current}</span>
			<ChevronDown className="w-3.5 h-3.5 shrink-0" />
			<select
				value={value}
				onChange={(e) => onChange(e.target.value as T)}
				aria-label={label}
				className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
			>
				{options.map((o) => (
					<option key={o.value} value={o.value}>
						{o.label}
					</option>
				))}
			</select>
		</div>
	);
}

/** Vault-list controls: text search, tag suggestions, a type filter, the sort order, and the archive toggle. */
export function VaultSearchBar({
	search,
	onChange,
	archivedCount,
	attachedCount,
	tags,
	trailing,
	selectButton,
	selecting,
	empty = false,
}: VaultSearchBarProps) {
	const { t } = useLingui();
	const modes = useModeList();
	const chipStrip = useScrollEdges<HTMLDivElement>();
	const menuId = useId();
	const wrapRef = useRef<HTMLDivElement>(null);
	const inputRef = useRef<HTMLInputElement>(null);
	const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
	// Dismissal is per-query: typing again is a new intent, so the menu comes back.
	const [dismissed, setDismissed] = useState(false);
	// The field's own copy of the query. The route keeps it in the URL, which the router updates a
	// moment after each keystroke, and React putting the old value back in the meantime ended a
	// Korean IME's composition on every key (#369). `sent` holds what is on its way, so a late
	// arrival of an older keystroke doesn't undo a newer one; anything else came from outside. The
	// router can skip a keystroke that is already stale, so the list is let go once the user leaves
	// the field: a tag picked beside the list or Back takes the focus first.
	const [query, setQuery] = useState(search.q);
	const sent = useRef<string[]>([]);
	useEffect(() => {
		const at = sent.current.indexOf(search.q);
		if (at >= 0) {
			sent.current.splice(0, at + 1);
			return;
		}
		sent.current = [];
		setQuery(search.q);
	}, [search.q]);
	const changeQuery = (q: string) => {
		setQuery(q);
		sent.current.push(q);
		onChange({ q });
	};

	const typeOptions = useMemo<{ value: TypeFilter; label: string }[]>(
		() => [
			{ value: "all", label: t`All` },
			// The add menu's names, so the two can't drift apart in translation (#203).
			...modes.map((mode) => ({ value: mode.type, label: mode.label })),
		],
		[t, modes],
	);

	const sortOptions = useMemo<{ value: SortKey; label: string }[]>(
		() => [
			{ value: "name-asc", label: t`Name A-Z` },
			{ value: "name-desc", label: t`Name Z-A` },
			{ value: "recent-activity", label: t`Recent activity` },
			{ value: "recent-used", label: t`Recently used` },
			{ value: "recent-added", label: t`Recently added` },
			{ value: "recent-updated", label: t`Recently updated` },
		],
		[t],
	);

	// The chips only ever scroll on a narrow desktop window or a long-worded
	// locale, and a chip scrolled out of sight reads as no filter at all.
	useEffect(() => {
		const strip = chipStrip.ref.current;
		const active = strip?.querySelector<HTMLElement>(`[data-type="${search.type}"]`);
		if (!strip || !active) return;
		strip.scrollLeft = active.offsetLeft - (strip.clientWidth - active.offsetWidth) / 2;
	}, [search.type, chipStrip.ref]);

	// Only while the caret is inside a `#` token, and only tags that extend it. A trailing
	// space ends the token, so the list clears once the tag is committed.
	const fragment = trailingTagFragment(query);
	const tagSuggestions = useMemo(
		() =>
			fragment === null ? [] : tags.filter((tag) => tagKey(tag).startsWith(fragment)).slice(0, 8),
		[fragment, tags],
	);
	const menuOpen = tagSuggestions.length > 0 && !dismissed;

	// Escape and an outside click put the menu away without touching the query, so a user
	// who wants to keep typing `#wo` as literal text is not fighting a panel.
	useEffect(() => {
		if (!menuOpen) return;
		const onPointer = (e: MouseEvent) => {
			if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setDismissed(true);
		};
		document.addEventListener("mousedown", onPointer);
		return () => document.removeEventListener("mousedown", onPointer);
	}, [menuOpen]);

	const pick = (tag: string) => {
		changeQuery(completeTagFragment(query, tag));
		inputRef.current?.focus();
	};

	const onSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
		if (!menuOpen) return;
		if (e.key === "ArrowDown") {
			e.preventDefault();
			itemRefs.current[0]?.focus();
		} else if (e.key === "Escape") {
			e.preventDefault();
			setDismissed(true);
		}
	};

	const onItemKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
		switch (e.key) {
			case "ArrowDown":
				e.preventDefault();
				itemRefs.current[Math.min(tagSuggestions.length - 1, index + 1)]?.focus();
				break;
			case "ArrowUp":
				e.preventDefault();
				// Up from the first item is back to the query, not a wrap to the bottom:
				// the input is what this menu belongs to.
				if (index === 0) inputRef.current?.focus();
				else itemRefs.current[index - 1]?.focus();
				break;
			case "Escape":
				e.preventDefault();
				setDismissed(true);
				inputRef.current?.focus();
				break;
			default:
				break;
		}
	};

	return (
		<div className="space-y-2">
			<div className="flex gap-2 items-stretch">
				<div className="relative flex-1" ref={wrapRef}>
					<TextField
						ref={inputRef}
						label={t`Search vault`}
						type="text"
						value={query}
						onChange={(e) => {
							setDismissed(false);
							changeQuery(e.target.value);
						}}
						onBlur={() => {
							sent.current = [];
						}}
						onKeyDown={onSearchKeyDown}
						size="search"
						startAdornment={<Search className="w-4 h-4" />}
						endAdornment={
							query ? (
								<Button
									variant="ghost"
									size="none"
									onClick={() => {
										changeQuery("");
										inputRef.current?.focus();
									}}
									className="p-1"
									aria-label={t`Clear search`}
								>
									<X className="w-4 h-4" />
								</Button>
							) : undefined
						}
						// A combobox, as a plain text field can't say it has opened a list.
						role="combobox"
						aria-autocomplete="list"
						aria-haspopup="listbox"
						aria-expanded={menuOpen}
						aria-controls={menuOpen ? menuId : undefined}
					/>

					{menuOpen && (
						// Overlays the row below rather than displacing it, so the filters don't
						// jump down the moment a `#` is typed. Panel styling matches the app's
						// DropdownMenu; the trigger here is the caret, not a button, which is
						// why it can't reuse that component outright.
						<div
							id={menuId}
							role="listbox"
							aria-label={t`Matching tags`}
							className="absolute inset-s-0 inset-e-0 top-full z-50 mt-1 overflow-hidden rounded-xl border border-border bg-popover p-1 shadow-xl shadow-black/15"
						>
							{/* Capped and scrolled on the inner element so the panel keeps its
							    rounded corners while the list clips. */}
							<div className="max-h-[125px] overflow-y-auto overscroll-contain">
								{tagSuggestions.map((tag, index) => (
									<button
										key={tagKey(tag)}
										ref={(el) => {
											itemRefs.current[index] = el;
										}}
										type="button"
										role="option"
										onClick={() => pick(tag)}
										onKeyDown={(e) => onItemKeyDown(e, index)}
										className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-start text-sm transition-colors hover:bg-muted focus-visible:bg-muted focus-visible:-outline-offset-2"
									>
										<Tag className="w-3 h-3 shrink-0 text-muted-foreground" />
										{tag}
									</button>
								))}
							</div>
						</div>
					)}
				</div>
				{trailing}
			</div>

			{/* The item types as text tabs, scrolling sideways where they don't all fit. */}
			<fieldset className="relative min-w-0 border-0 p-0 m-0" aria-label={t`Filter by type`}>
				<div
					ref={chipStrip.ref}
					className="flex items-end gap-5 overflow-x-auto overflow-y-hidden touch-pan-x border-b border-border [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
				>
					{typeOptions.map((chip) => {
						const active = search.type === chip.value;
						return (
							<Button
								key={chip.value}
								variant="link"
								size="none"
								data-type={chip.value}
								onClick={() => onChange({ type: chip.value })}
								aria-pressed={active}
								className={`relative shrink-0 whitespace-nowrap pt-1 pb-2 text-sm font-medium transition-colors focus-visible:-outline-offset-2 after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:rounded-full ${
									active
										? "text-foreground [text-shadow:0_0_0.6px_currentColor] after:bg-foreground"
										: "text-muted-foreground hover:text-foreground"
								}`}
							>
								{chip.label}
							</Button>
						);
					})}
				</div>
				<ScrollEdgeFades strip={chipStrip} />
			</fieldset>

			{/* The control line: sort at left, then the filters and selection. Selecting swaps in the
			    selection bar. */}
			{selecting ??
				(!empty && (
					<div className="flex items-center gap-2 min-h-9">
						<SelectPill
							icon={ArrowUpDown}
							label={t`Sort`}
							value={search.sort}
							options={sortOptions}
							onChange={(sort) => onChange({ sort })}
							className="min-w-0 shrink"
						/>
						<span className="flex-1" />

						{(attachedCount > 0 || search.attachments) && (
							<FilterToggle
								icon={Paperclip}
								count={attachedCount}
								pressed={search.attachments}
								onToggle={() => onChange({ attachments: !search.attachments })}
								label={t`Show items with attachments`}
								title={t`Items with attachments`}
							/>
						)}

						{(archivedCount > 0 || search.archived) && (
							<FilterToggle
								icon={Archive}
								count={archivedCount}
								pressed={search.archived}
								onToggle={() => onChange({ archived: !search.archived })}
								label={t`Show archived items`}
								title={t`Archived items`}
							/>
						)}
						{selectButton}
					</div>
				))}
		</div>
	);
}
