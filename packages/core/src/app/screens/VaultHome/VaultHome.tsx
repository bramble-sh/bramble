import { Trans, useLingui } from "@lingui/react/macro";
import { useVirtualizer, type VirtualItem } from "@tanstack/react-virtual";
import { Archive, ListChecks, type LucideIcon, SearchX, ShieldCheck, X } from "lucide-react";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type { Entry, EntryType, LoginRisk } from "../../../hooks/useVault";
import type { VaultSyncSummary } from "../../../vault/sync-summary";
import { AddDropdown } from "../../components/AddDropdown";
import { EntryRow } from "../../components/EntryRow";
import { StateScreen } from "../../components/StateScreen";
import { Button } from "../../components/ui/button";
import type { CopyItem } from "../../entry-modes/types";
import { useTextLarge, useTextScale } from "../../hooks/useDisplay";
import { drawnPalette } from "../../palettes";
import { SelectionBar } from "./SelectionBar";
import { StatusBar } from "./StatusBar";
import {
	allSelected,
	EMPTY_SELECTION,
	hiddenSelectedCount,
	pruneSelection,
	type Selection,
	selectAll,
	selectRange,
	toggleSelected,
} from "./selection";
import { VaultSearchBar } from "./VaultSearchBar";
import {
	filterAndSortEntries,
	type HealthFilter,
	isAtRisk,
	type LoginHealth,
	rowTime,
	type VaultSearch,
} from "./vault-search";

/** Ties the list's scroller to the router's saved position for it. */
export const VAULT_LIST_SCROLL_ID = "vault-list";

/**
 * Row heights the list measured before it last unmounted, by row key. A restored scroll offset is
 * in pixels, so it only lands on the same row if every row above it is as tall as it was: with
 * names that wrap at a large text size, no single estimate is. The key carries the text scale
 * and the palette (Legacy's rows are smaller), so heights measured at one size are never reused at
 * another.
 */
let measuredRows: VirtualItem[] = [];

/** A row with one line of name and one of detail, plus the 4px gap under it, at a text scale: 64
 * at the default size. Rows that wrap are measured as they render. */
function estimateRowHeight(scale: number): number {
	const tile = 36 * (1 + (scale - 1) * 0.5);
	return Math.round(Math.max(tile, 36 * scale + 2) + 26);
}

/** List-ready projection of an entry: shared id/name plus mode-contributed display fields. */
export interface VaultListItem {
	id: string;
	type: EntryType;
	name: string;
	icon: LucideIcon;
	initials?: string;
	secondary: string;
	/** Logins only: the password's standing, for the badge and the Overview. */
	health?: LoginHealth;
	/** Logins only: every warning it has now, accepted ones included, for Accept risk. */
	risks?: LoginRisk[];
	/** Shared by the live logins with the same password, for the same-password filter. */
	reuseGroup?: number;
	passkeys?: number;
	/** Sync kept other versions of it, or a concurrent delete, awaiting a choice. */
	conflict?: boolean;
	copyItems: CopyItem[];
	launchUrl?: string;
	site?: string;
	/** The icon saved on the entry, as stored (EntryTile checks it). */
	savedIcon?: unknown;
	// Lowercased text the search box matches against.
	searchText: string;
	// The same text by rank: name, then username and the like, then notes and custom fields.
	searchTiers?: readonly string[];
	createdAt?: number;
	updatedAt?: number;
	lastUsedAt?: number;
	/** Archived entries are listed only in the archive view; see VaultSearch.archived. */
	archived: boolean;
	/** Lowercased tag keys, for the `#tag` filter. Rows themselves don't show tags. */
	tagKeys?: string[];
	/** Has at least one attachment, for the attachments filter. */
	hasFiles?: boolean;
	/** A type this build can only show: no edit, no duplicate. */
	readOnly?: true;
}

interface VaultHomeProps {
	items: VaultListItem[];
	search: VaultSearch;
	onSearchChange: (patch: Partial<VaultSearch>) => void;
	/** Ids matching the current site; floated to the top and tinted. */
	matchedIds?: ReadonlySet<string>;
	onCreate: (type: EntryType) => void;
	onSelectEntry: (id: string) => void;
	onEditEntry: (id: string) => void;
	onDeleteEntry: (id: string) => Promise<void>;
	onDuplicateEntry?: (id: string) => void;
	/** Absent where files can't be added. */
	onAttachEntry?: (id: string) => void;
	onSetArchived?: (id: string, archived: boolean) => void;
	/**
	 * The decrypted entries behind `items`. Bulk actions run on real entries (an export
	 * needs the secrets, a delete needs the passkey count), which a list projection drops.
	 */
	entries: Entry[];
	onUseEntry: (id: string) => void;
	/** The vault's tag vocabulary, for the search bar's `#` suggestions. */
	tags: string[];
	/** A card under the list: the store-review ask or the default-password-manager offer. A slot
	 * rather than a component so the list screen keeps knowing nothing about either. */
	nudge?: ReactNode;
	/** Where to open the list: the offset it had when this history entry was left (#200). */
	initialScrollOffset?: number;
	/** The list's offset as it unmounts. */
	onLeave?: (offset: number) => void;
	/** The vault's sync, for the status bar. */
	sync?: VaultSyncSummary;
	/** Opens the sync log, from the status bar's sync line. */
	onOpenSync?: () => void;
	/** The entry open beside the list (two panes), marked as the current row. */
	currentId?: string;
	/** In the list's place while the vault has nothing in it: the ways to fill it, in one pane. In
	 * two they fill the right pane, and the list only says it's empty. */
	emptyVault?: ReactNode;
}

/** Vault list screen: search, type tabs and filters, the entry rows, and the status bar. */
export function VaultHome({
	items,
	search,
	onSearchChange,
	matchedIds,
	onCreate,
	onSelectEntry,
	onEditEntry,
	onDeleteEntry,
	onDuplicateEntry,
	onAttachEntry,
	onSetArchived,
	entries,
	onUseEntry,
	tags,
	nudge,
	initialScrollOffset,
	onLeave,
	sync,
	onOpenSync,
	currentId,
	emptyVault,
}: VaultHomeProps) {
	const { t } = useLingui();
	// Only "at risk" has a control now (the status bar's count); a "strong" filter kept from the old
	// Overview cards would narrow the list with nothing on screen to lift it.
	const health: HealthFilter = search.health === "atRisk" ? "atRisk" : "all";
	const filtered = useMemo(
		() => filterAndSortEntries(items, { ...search, health }, matchedIds),
		[items, search, health, matchedIds],
	);

	// Bulk selection. An explicit mode, not one derived from `selected.size`: emptying
	// the selection is a normal thing to do mid-edit and must not throw the user out.
	// Entered from the header button, or by long-press on touch.
	const [selected, setSelected] = useState<Selection>(EMPTY_SELECTION);
	const [selectMode, setSelectMode] = useState(false);

	// An entry can leave under the selection: deleted here, or dropped by a sync
	// merge while the list is open. Identity-stable, so a no-op doesn't re-render.
	useEffect(() => {
		setSelected((prev) => pruneSelection(prev, items));
	}, [items]);

	// The row a shift-click selects from: the last one toggled. Refs, so the row callbacks
	// stay stable and the memoized rows don't all re-render on each filter change.
	const anchor = useRef<string | null>(null);
	const shown = useRef(filtered);
	useEffect(() => {
		shown.current = filtered;
	}, [filtered]);

	const exitSelection = () => {
		setSelected(EMPTY_SELECTION);
		setSelectMode(false);
		anchor.current = null;
	};

	const toggleRowSelect = useCallback((id: string, range: boolean) => {
		const from = anchor.current;
		setSelected((prev) =>
			range && from ? selectRange(prev, shown.current, from, id) : toggleSelected(prev, id),
		);
		anchor.current = id;
	}, []);
	const longPressRowSelect = useCallback((id: string) => {
		setSelectMode(true);
		setSelected((prev) => toggleSelected(prev, id));
		anchor.current = id;
	}, []);

	// Actions run on real entries, not the list projection. Filtering `entries` (not
	// mapping `selected`) keeps them in vault order and drops ids a sync merge removed.
	const selectedEntries = useMemo(
		() => entries.filter((e) => selected.has(e.id)),
		[entries, selected],
	);
	// Accept risk reads them from the rows: an entry alone can't say it's reused or weak.
	const risksOf = useMemo(() => {
		const risks = new Map(items.map((item) => [item.id, item.risks ?? []]));
		return (id: string) => risks.get(id) ?? [];
	}, [items]);

	// The counts describe the LIVE vault. An archived entry is one the user has put out
	// of use, so counting it would inflate "Total Items" and, worse, keep a breached
	// password in "At Risk" long after they dealt with it by archiving the account.
	const live = useMemo(() => items.filter((item) => !item.archived), [items]);
	const archivedCount = items.length - live.length;
	// On the side being listed, so the toggle's count is what it would show.
	const attachedCount = useMemo(
		() => items.filter((i) => i.hasFiles && i.archived === search.archived).length,
		[items, search.archived],
	);
	// Password health counts logins only.
	const atRisk = useMemo(() => live.filter(isAtRisk).length, [live]);
	// The whole group, so every other filter is lifted: a narrower list would hide the very login
	// this is for finding.
	const onShowReused = useCallback(
		(id: string) =>
			onSearchChange({
				samePassword: id,
				q: "",
				type: "all",
				health: "all",
				attachments: false,
				archived: false,
			}),
		[onSearchChange],
	);
	// A card is a different question than "which logins share this password".
	const selectHealth = (next: HealthFilter) =>
		onSearchChange({ health: next, samePassword: undefined });

	// Virtualize the row list so a large vault (1000+ entries) mounts only the
	// visible rows, not every EntryRow at once (the main open-time render cost).
	const scrollRef = useRef<HTMLDivElement>(null);
	const scale = useTextScale();
	const palette = drawnPalette();
	// Above the default text size the search, the overview and the list header would leave the
	// list no room, so the whole screen scrolls as one instead and the list reads that scroll,
	// starting `scrollMargin` below its top.
	const large = useTextLarge();
	const mainRef = useRef<HTMLElement>(null);
	const rowsRef = useRef<HTMLDivElement>(null);
	const headerRef = useRef<HTMLDivElement>(null);
	const statusRef = useRef<HTMLElement>(null);
	const [scrollMargin, setScrollMargin] = useState(0);
	const [statusPinned, setStatusPinned] = useState(true);
	const hasRows = filtered.length > 0;
	useLayoutEffect(() => {
		const main = mainRef.current;
		// The rows' box exists only while there are rows to show.
		const rows = hasRows ? rowsRef.current : null;
		if (!large || !main || !rows) {
			setScrollMargin(0);
			return;
		}
		const measure = () => {
			setScrollMargin(
				Math.round(
					rows.getBoundingClientRect().top - main.getBoundingClientRect().top + main.scrollTop,
				),
			);
			const header = headerRef.current?.offsetHeight ?? 0;
			const status = statusRef.current?.offsetHeight ?? 0;
			// The status bar stays in view while the rows keep half the screen. Past that (the largest
			// sizes on a small screen) the two bars would leave no room for a whole row, so it waits
			// at the end of the list.
			const pinned = header + status <= main.clientHeight / 2;
			setStatusPinned(pinned);
			// A row Tab brings into view stops clear of what is pinned over the rows, not under it.
			main.style.scrollPaddingTop = `${header}px`;
			main.style.scrollPaddingBottom = `${pinned ? status : 0}px`;
		};
		measure();
		// Anything above the rows that changes height moves them (the overview folding, a card).
		const observer = new ResizeObserver(measure);
		for (const child of main.children) observer.observe(child);
		return () => {
			observer.disconnect();
			main.style.scrollPaddingTop = "";
			main.style.scrollPaddingBottom = "";
		};
	}, [large, hasRows]);
	const rowVirtualizer = useVirtualizer({
		count: filtered.length,
		getScrollElement: () => (large ? mainRef.current : scrollRef.current),
		scrollMargin,
		estimateSize: () => estimateRowHeight(scale),
		overscan: 8,
		initialOffset: initialScrollOffset,
		initialMeasurementsCache: measuredRows,
		getItemKey: (index) => `${filtered[index]?.id ?? index}@${scale}:${palette}`,
	});
	const leave = useRef(onLeave);
	useEffect(() => {
		leave.current = onLeave;
	});
	// A layout cleanup runs before React detaches the list, so scrollTop is still on screen. The
	// virtualizer's own offset can lag it (a scroll whose event hasn't been handled yet).
	useLayoutEffect(
		() => () => {
			measuredRows = [...rowVirtualizer.itemSizeCache].map(([key, size]) => ({
				key,
				size,
				index: 0,
				start: 0,
				end: size,
				lane: 0,
			}));
			leave.current?.(rowVirtualizer.scrollElement?.scrollTop ?? 0);
		},
		[rowVirtualizer],
	);

	const showingAtRisk = health === "atRisk";
	const toggleAtRisk = () => selectHealth(showingAtRisk ? "all" : "atRisk");
	const selectButton = (
		// The only way into selection mode on a pointer surface; touch also has long-press. Nothing
		// to select in an empty list.
		<Button
			variant="ghost"
			size="none"
			onClick={() => setSelectMode(true)}
			disabled={filtered.length === 0}
			aria-label={t`Select items`}
			title={t`Select items`}
			className="p-1.5 pointer-coarse:p-3 text-muted-foreground hover:text-foreground"
		>
			<ListChecks className="w-4 h-4" />
		</Button>
	);

	return (
		<main
			ref={mainRef}
			data-scroll-restoration-id={large ? VAULT_LIST_SCROLL_ID : undefined}
			className="flex-1 min-h-0 flex flex-col w-full max-w-5xl mx-auto text-large:overflow-y-auto"
		>
			{/* Stays in view while the screen scrolls as one (large text), with the selection
			    actions in it. Above the status bar, which its menus can reach (#439). */}
			<div
				ref={headerRef}
				className="shrink-0 px-4 pt-1.5 text-large:sticky text-large:top-0 text-large:z-30 text-large:bg-background"
			>
				<VaultSearchBar
					search={search}
					onChange={onSearchChange}
					archivedCount={archivedCount}
					attachedCount={attachedCount}
					tags={tags}
					trailing={<AddDropdown onCreate={onCreate} />}
					// Kept while a filter is on, or there would be no way to turn it off.
					empty={items.length === 0 && !search.archived && !search.attachments}
					selectButton={selectButton}
					selecting={
						selectMode ? (
							<SelectionBar
								selectedEntries={selectedEntries}
								hiddenCount={hiddenSelectedCount(selected, filtered)}
								allVisibleSelected={allSelected(selected, filtered)}
								onSelectAll={() => setSelected((prev) => selectAll(prev, filtered))}
								onDeselectAll={() => setSelected(EMPTY_SELECTION)}
								onExit={exitSelection}
								// Clears the selection but stays in selection mode: finishing one action
								// is usually the middle of a cleanup pass, not the end of it.
								onActionDone={() => setSelected(EMPTY_SELECTION)}
								risksOf={risksOf}
							/>
						) : undefined
					}
				/>
				{search.samePassword !== undefined && (
					<div className="flex items-center gap-1 min-w-0 pb-1">
						<h3 className="text-sm font-medium truncate">
							<Trans>Same password ({filtered.length})</Trans>
						</h3>
						<Button
							variant="ghost"
							size="none"
							onClick={() => onSearchChange({ samePassword: undefined })}
							className="p-1.5 shrink-0"
							aria-label={t`Show all items`}
							title={t`Show all items`}
						>
							<X className="w-3.5 h-3.5" />
						</Button>
					</div>
				)}
			</div>
			<div
				ref={scrollRef}
				data-scroll-restoration-id={large ? undefined : VAULT_LIST_SCROLL_ID}
				className="flex-1 min-h-0 overflow-y-auto px-2 pb-2 text-large:flex-[1_0_auto] text-large:overflow-visible"
			>
				{filtered.length > 0 ? (
					<div
						ref={rowsRef}
						className="relative w-full"
						style={{ height: rowVirtualizer.getTotalSize() }}
					>
						{rowVirtualizer.getVirtualItems().map((row) => {
							const item = filtered[row.index];
							if (!item) return null;
							return (
								<div
									key={row.key}
									data-index={row.index}
									ref={rowVirtualizer.measureElement}
									// has-[[data-menu-open]]:z-25 lifts the row whose dropdown is open above the
									// rows below it and the pinned status bar. Each row is transform-positioned
									// (its own stacking context), so a z-index inside the row can't clear them.
									className="list-row absolute top-0 inset-s-0 w-full has-[[data-menu-open]]:z-25"
									style={{ transform: `translateY(${row.start - scrollMargin}px)` }}
								>
									<EntryRow
										id={item.id}
										name={item.name}
										secondary={item.secondary}
										icon={item.icon}
										initials={item.initials}
										risk={riskOf(item.health)}
										onShowReused={item.reuseGroup !== undefined ? onShowReused : undefined}
										passkeys={item.passkeys}
										conflict={item.conflict}
										copyItems={item.copyItems}
										launchUrl={item.launchUrl}
										site={item.site}
										savedIcon={item.savedIcon}
										at={rowTime(item, search.sort)}
										onSelect={onSelectEntry}
										onEdit={item.readOnly ? undefined : onEditEntry}
										onDelete={onDeleteEntry}
										onDuplicate={item.readOnly ? undefined : onDuplicateEntry}
										onAttach={onAttachEntry}
										archived={item.archived}
										onSetArchived={onSetArchived}
										onUse={onUseEntry}
										highlighted={matchedIds?.has(item.id)}
										current={item.id === currentId}
										selectMode={selectMode}
										selected={selected.has(item.id)}
										onToggleSelect={toggleRowSelect}
										onLongPress={longPressRowSelect}
									/>
								</div>
							);
						})}
					</div>
				) : items.length === 0 && !search.archived && emptyVault ? (
					emptyVault
				) : (
					<StateScreen
						quiet
						className="min-h-full"
						// None on an empty vault: its own screen beside the list has the mark.
						icon={
							search.archived && archivedCount === 0
								? Archive
								: items.length === 0
									? undefined
									: !search.archived && health === "atRisk"
										? ShieldCheck
										: SearchX
						}
						text={
							search.archived ? (
								archivedCount === 0 ? (
									<Trans>Nothing is archived.</Trans>
								) : (
									<Trans>No archived items found matching your search.</Trans>
								)
							) : items.length === 0 ? (
								<Trans>Nothing here yet.</Trans>
							) : health === "atRisk" ? (
								<Trans>No logins at risk.</Trans>
							) : (
								<Trans>No items found matching your search.</Trans>
							)
						}
					/>
				)}
			</div>

			{/* Below the list, and never during a bulk selection: mid-cleanup is not the moment, and
			    the card would push the selection bar's targets around under the cursor. */}
			{!selectMode && nudge && <div className="shrink-0 px-4 pb-3">{nudge}</div>}
			<StatusBar
				ref={statusRef}
				pinned={statusPinned}
				count={filtered.length}
				atRisk={atRisk}
				showingAtRisk={showingAtRisk}
				onToggleAtRisk={toggleAtRisk}
				sync={sync}
				onOpenSync={onOpenSync}
			/>
		</main>
	);
}

function riskOf(health: LoginHealth | undefined) {
	return health === "strong" || health === "accepted" ? undefined : health;
}
