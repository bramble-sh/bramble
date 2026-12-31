import { Trans, useLingui } from "@lingui/react/macro";
import {
	AlertTriangle,
	Archive,
	ArchiveRestore,
	Check,
	Copy,
	CopyPlus,
	KeyRound,
	ListFilter,
	type LucideIcon,
	MoreVertical,
	Paperclip,
	Pencil,
	Trash2,
} from "lucide-react";
import { memo, type ReactNode, useEffect, useRef, useState } from "react";
import { usePlatform, useSurface } from "../../context/PlatformContext";
import { useLongPress } from "../../hooks/useLongPress";
import { formatAgo } from "../../util/format-date";
import type { CopyItem } from "../entry-modes/types";
import { useTextLarge } from "../hooks/useDisplay";
import { EntryTile } from "./EntryTile";
import { OpenWebsiteLink } from "./OpenWebsiteLink";
import { breakable } from "./ui/breakable";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { InlineConfirm } from "./ui/inline-confirm";
import { useMenuPlacement } from "./ui/menu-placement";
import { cn } from "./ui/utils";

interface EntryRowProps {
	id: string;
	name: string;
	/** Secondary line under the name (username, masked card number, note preview). */
	secondary: string;
	/** Avatar icon, shown unless `initials` is provided. */
	icon: LucideIcon;
	initials?: string;
	/** Login-only badge: the password's worst standing (Breached, then Reused, then Weak). */
	risk?: "breached" | "reused" | "weak";
	/** List the logins that share this one's password. Set only where some do. */
	onShowReused?: (id: string) => void;
	/** Login-only: passkeys held by this entry. Marked on the row because deleting the entry
	 * deletes them with it, so a duplicate carrying one is the copy worth keeping. */
	passkeys?: number;
	/** Sync kept other versions of this entry, or a concurrent delete (docs/sync-conflicts.md). */
	conflict?: boolean;
	/** Quick-copy actions; empty hides the copy button. */
	copyItems: CopyItem[];
	/** Login-only: an http(s) URL from `launchableUrl`, shown as an open-website button. */
	launchUrl?: string;
	/** The site the entry is for, whose built-in icon replaces the tile when there is one. */
	site?: string;
	/** The icon saved on the entry, as stored. */
	savedIcon?: unknown;
	/** The time at the row's end (rowTime, vault-search.ts), until hover swaps in the actions. */
	at?: number;
	onSelect: (id: string) => void;
	// Absent for an entry this build can only show (a type a newer build made).
	onEdit?: (id: string) => void;
	onDelete?: (id: string) => Promise<void>;
	/** Open a new entry seeded from this one (#259). */
	onDuplicate?: (id: string) => void;
	/** Attach a file to this entry (#260). Absent where files can't be added. */
	onAttach?: (id: string) => void;
	/** Listed in the archive view: the menu offers Restore instead of Archive. */
	archived?: boolean;
	/** Archive or restore this entry (#304). Reversible, so it runs without a confirmation. */
	onSetArchived?: (id: string, archived: boolean) => void;
	/** Called after a successful quick-copy, to record the entry as recently used. */
	onUse?: (id: string) => void;
	/** Tint the row when it matches the current site (surfaced at the top of the list). */
	highlighted?: boolean;
	/** Open beside the list (two panes): filled, with the tint's bar, and announced as current. */
	current?: boolean;
	/**
	 * Bulk selection is active: show the checkbox, and make a tap toggle it instead of
	 * opening the entry. Entered by hovering a row on the extension, by long-press on mobile.
	 */
	selectMode?: boolean;
	selected?: boolean;
	/** `range` is a shift-click: select from the last row clicked to this one. */
	onToggleSelect?: (id: string, range: boolean) => void;
	/** Touch long-press on the row. Omitted where selection isn't offered. */
	onLongPress?: (id: string) => void;
}

/** Type-agnostic vault-list row; type-specific projection is computed by the entry mode and passed in. */
export const EntryRow = memo(function EntryRow({
	id,
	name,
	secondary,
	icon: Icon,
	initials,
	risk,
	onShowReused,
	passkeys = 0,
	conflict = false,
	copyItems,
	launchUrl,
	site,
	savedIcon,
	at,
	onSelect,
	onEdit,
	onDelete,
	onDuplicate,
	onAttach,
	archived = false,
	onSetArchived,
	onUse,
	highlighted,
	current = false,
	selectMode = false,
	selected = false,
	onToggleSelect,
	onLongPress,
}: EntryRowProps) {
	const { clipboard } = usePlatform();
	const { t } = useLingui();
	// Touch has no hover, so the row's controls can't hide behind it.
	const touch = useSurface() === "touch";
	// Large text needs the right slot's width for the name, so it drops the time there.
	const textLarge = useTextLarge();
	const [copyOpen, setCopyOpen] = useState(false);
	const [moreOpen, setMoreOpen] = useState(false);
	const [confirmingDelete, setConfirmingDelete] = useState(false);
	const [copied, setCopied] = useState<string | null>(null);
	const passkeyLabel = passkeys === 1 ? t`Holds a passkey` : t`Holds ${passkeys} passkeys`;
	const copyRef = useRef<HTMLDivElement>(null);
	const moreRef = useRef<HTMLDivElement>(null);
	const copyMenuRef = useRef<HTMLDivElement>(null);
	const moreMenuRef = useRef<HTMLDivElement>(null);
	const copyMenuSide = useMenuPlacement(copyOpen, copyRef, copyMenuRef);
	const moreMenuSide = useMenuPlacement(moreOpen, moreRef, moreMenuRef);
	// Whether the click now toggling the row held Shift. Read from the click, since the
	// checkbox only reports a change event, which carries no modifier keys.
	const shift = useRef(false);

	useEffect(() => {
		if (!copyOpen && !moreOpen) return;
		const handler = (e: MouseEvent) => {
			const target = e.target as Node;
			if (copyOpen && copyRef.current && !copyRef.current.contains(target)) {
				setCopyOpen(false);
			}
			if (moreOpen && moreRef.current && !moreRef.current.contains(target)) {
				setMoreOpen(false);
				setConfirmingDelete(false);
			}
		};
		document.addEventListener("mousedown", handler);
		return () => document.removeEventListener("mousedown", handler);
	}, [copyOpen, moreOpen]);

	useEffect(() => {
		if (!copied) return;
		const id = setTimeout(() => setCopied(null), 1500);
		return () => clearTimeout(id);
	}, [copied]);

	const copyToClipboard = async (label: string, value: CopyItem["value"]) => {
		try {
			// Resolved here, not at projection time, so a TOTP code is the one valid right now.
			await clipboard.copy(typeof value === "function" ? value() : value);
			setCopied(label);
			setCopyOpen(false);
			onUse?.(id);
		} catch {
			// Best-effort: clipboard write can fail if unfocused or permission revoked.
		}
	};

	const handleEdit = () => {
		setMoreOpen(false);
		onEdit?.(id);
	};
	const handleShowReused = () => {
		setMoreOpen(false);
		onShowReused?.(id);
	};
	const handleDuplicate = () => {
		setMoreOpen(false);
		onDuplicate?.(id);
	};
	// Called straight from the item's click: a file picker opens only on a user gesture.
	const handleAttach = () => {
		setMoreOpen(false);
		onAttach?.(id);
	};
	const handleSetArchived = () => {
		setMoreOpen(false);
		onSetArchived?.(id, !archived);
	};

	const handleDelete = async () => {
		try {
			await onDelete?.(id);
		} finally {
			setConfirmingDelete(false);
			setMoreOpen(false);
		}
	};

	// In selection mode the row is a checkbox, not a link: tapping it toggles.
	const activate = () => {
		if (selectMode && onToggleSelect) onToggleSelect(id, shift.current);
		else onSelect(id);
	};
	const press = useLongPress({
		onClick: activate,
		onLongPress: () => onLongPress?.(id),
		enabled: touch && !!onLongPress,
	});

	const badge = risk && (
		<span
			className={cn(
				"inline-flex shrink-0 items-center gap-1 rounded-md px-1 py-px text-2xs font-semibold leading-none whitespace-nowrap pointer-events-none",
				risk === "breached" ? "bg-destructive/14 text-destructive" : "bg-warning/14 text-warning",
			)}
			title={
				risk === "breached"
					? t`Password found in a known data breach`
					: risk === "reused"
						? t`Another item uses this password`
						: t`Easy to guess`
			}
		>
			<AlertTriangle className="w-3 h-3" />
			{risk === "breached" ? (
				<Trans>Breached</Trans>
			) : risk === "reused" ? (
				<Trans>Reused</Trans>
			) : (
				<Trans>Weak</Trans>
			)}
		</span>
	);
	const ago = at !== undefined ? formatAgo(at, Date.now(), "narrow") : "";
	// Break points only where the line may wrap: WebKit and Blink break at <wbr> even inside
	// nowrap, so at the default size an email split over three lines instead of ending in "…".
	const addressLine = textLarge ? breakable(secondary) : secondary;

	return (
		// The container its narrow layout is judged against: when the text is large enough that a
		// name has no room beside the avatar and the actions, the row stacks (the @max-[15rem]
		// classes below).
		<div className="@container">
			<div
				// Marks the row while a dropdown is open. The list virtualizer positions each row with a
				// transform, which creates a stacking context the menu's own z-index can't escape, so the
				// NEXT rows paint over it (and swallow its clicks). The list lifts the marked row above
				// its siblings; see VaultHome's row wrapper.
				data-menu-open={copyOpen || moreOpen ? "" : undefined}
				// Targeted by the mobile stylesheet to kill the iOS long-press callout, which
				// inherits down to the pressable button inside.
				data-entry-row=""
				// The list's dividers give way beside a filled row (styles/theme.css, .list-row).
				data-filled={selected || highlighted || current ? "" : undefined}
				onClickCapture={(e) => {
					shift.current = e.shiftKey;
				}}
				// select-none: a long press must enter selection mode, not start an OS text selection.
				className={cn(
					"group relative flex items-center gap-x-3 gap-y-1.5 px-2.5 py-[0.45rem] rounded-lg select-none transition-colors",
					!selectMode && "@max-[15rem]:flex-wrap",
					"has-[[data-row-open]:focus-visible]:outline-2 has-[[data-row-open]:focus-visible]:outline-ring",
					selected || (current && !selectMode)
						? // The fill, and a bar in the tint: a fill alone is too faint to see (1.2:1).
							"bg-muted before:absolute before:inset-s-0 before:top-2.5 before:bottom-2.5 before:w-[3px] before:rounded-full before:bg-tint-ink"
						: highlighted
							? "bg-tint/15 hover:bg-tint/25"
							: "hover:bg-muted",
				)}
			>
				{/* Selection mode only: at rest the list stays clean, and the mode is entered
				deliberately (header button, or long-press on touch). */}
				{onToggleSelect && selectMode && (
					<Checkbox
						checked={selected}
						onChange={() => onToggleSelect(id, shift.current)}
						ariaLabel={t`Select ${name}`}
						// In the icon's place, and as tall as the row: a full-height hit target that
						// doesn't make the row taller.
						className="icon-sized shrink-0 -my-2 py-2 w-7 justify-center"
					/>
				)}

				{/* The press target: long-press here enters selection mode on touch. The
				row's own action buttons sit outside it, so pressing one is never
				ambiguous. */}
				<button
					type="button"
					{...press}
					data-row-open=""
					className="flex-1 min-w-0 flex items-center gap-3 text-start rounded-md focus:outline-none cursor-pointer @max-[15rem]:basis-full"
					// In selection mode this duplicates the checkbox beside it (tapping anywhere
					// on the row toggles, which pointers and thumbs both expect). Hidden from the
					// a11y tree so screen readers get one control per row, not two identical ones.
					// Named by what it shows (name, badge, username), not "Open {name}": a name that
					// leaves out visible text fails WCAG 2.5.3, and voice control users say what they see.
					aria-current={current && !selectMode ? "true" : undefined}
					aria-hidden={selectMode || undefined}
					tabIndex={selectMode ? -1 : undefined}
				>
					{!selectMode && (
						<EntryTile
							name={name}
							site={site}
							icon={savedIcon}
							className="icon-sized flex items-center justify-center w-7 h-7 rounded-full shrink-0 forced-colors:border @max-[15rem]:hidden"
						>
							{initials ? (
								<span className="text-[0.66rem] font-semibold">{initials}</span>
							) : (
								<Icon className="w-4 h-4" />
							)}
						</EntryTile>
					)}

					{/* As tall as a name and a line under it, so a row with no username lines up. */}
					<div className="flex-1 min-w-0 min-h-[calc(2.25rem+var(--spacing)*0.5)] flex flex-col justify-center">
						<div className="flex items-baseline gap-2">
							<h4 className="text-sm font-semibold truncate min-w-0">{name}</h4>
							{passkeys > 0 && (
								<KeyRound
									className="w-3 h-3 text-muted-foreground shrink-0 self-center"
									aria-label={passkeyLabel}
									role="img"
								/>
							)}
							{conflict && (
								<span
									className="shrink-0 self-center text-2xs font-semibold text-warning bg-warning/14 rounded-md px-1.5 py-0.5 leading-none"
									title={t`Changed on two devices before they synced`}
								>
									<Trans>Conflict</Trans>
								</span>
							)}
						</div>
						{badge ? (
							// The badge leads this line rather than sharing the right slot with the time or
							// the actions, where a long translation ("Wiederverwendet") squeezed the name to a
							// few letters (#266). It fits the line's 16px at the default text size, so rows
							// there stay 60px.
							<div className="flex items-center gap-1.5 mt-0.5 h-4 min-w-0 text-large:h-auto text-large:flex-wrap">
								{badge}
								<p className="text-xs text-muted-foreground truncate min-w-0">{addressLine}</p>
							</div>
						) : (
							secondary && (
								<p className="text-xs text-muted-foreground truncate mt-0.5">{addressLine}</p>
							)
						)}
					</div>
				</button>

				{/* Right slot. On a pointer surface the time and the action controls share
				one grid cell, swapping on hover, so the row's right edge never shifts.
				Touch has no hover to swap on, so it shows the actions only. */}
				<div
					className={`${touch ? "shrink-0 flex items-center gap-1.5" : "relative shrink-0 grid"} @max-[15rem]:ms-auto`}
				>
					{!touch && !textLarge && ago && (
						<time className="row-start-1 col-start-1 justify-self-end self-center text-xs text-muted-foreground whitespace-nowrap tabular-nums opacity-100 group-hover:opacity-0 group-focus-within:opacity-0 transition-opacity">
							{ago}
						</time>
					)}
					{/* Dropped in selection mode: the row's job is then the checkbox, and a
					single-entry copy or delete would be an ambiguous tap. Unmounted rather
					than `hidden`, which a display utility on the same element would override. */}
					{!selectMode && (
						<div
							className={`flex items-center gap-1 ${
								touch
									? ""
									: // On a line of their own (stacked), hidden actions would be an empty line.
										"row-start-1 col-start-1 justify-self-end self-center opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity @max-[15rem]:opacity-100"
							}`}
						>
							{launchUrl && (
								<OpenWebsiteLink href={launchUrl} entryId={id} onOpen={() => onUse?.(id)} />
							)}
							{copyItems.length > 0 && (
								<div className="relative" ref={copyRef}>
									<Button
										variant="ghost"
										size="none"
										onClick={() => setCopyOpen((o) => !o)}
										className="p-1.5"
										aria-label={copied ? t`Copied ${copied}` : t`Copy`}
										title={copied ? t`Copied ${copied}` : t`Copy`}
									>
										{copied ? (
											<Check className="w-3.5 h-3.5 text-tint-ink" />
										) : (
											<Copy className="w-3.5 h-3.5" />
										)}
									</Button>
									{copyOpen && (
										<div
											ref={copyMenuRef}
											className={cn(
												"absolute inset-e-0 min-w-44 rounded-xl border border-border bg-popover p-1 shadow-xl shadow-black/15 overflow-hidden z-50",
												copyMenuSide,
											)}
										>
											{copyItems.map((item) => (
												<MenuItem
													key={item.label}
													icon={<Copy className="w-3 h-3 text-muted-foreground" />}
													onClick={() => copyToClipboard(item.label, item.value)}
												>
													<Trans>Copy {item.label}</Trans>
												</MenuItem>
											))}
										</div>
									)}
								</div>
							)}

							<div className="relative" ref={moreRef}>
								<Button
									variant="ghost"
									size="none"
									onClick={() => {
										setMoreOpen((o) => !o);
										setConfirmingDelete(false);
									}}
									className="p-1.5"
									aria-label={t`More options`}
									aria-expanded={moreOpen}
								>
									<MoreVertical className="w-3.5 h-3.5" />
								</Button>
								{moreOpen && (
									<div
										ref={moreMenuRef}
										className={cn(
											"absolute inset-e-0 min-w-44 rounded-xl border border-border bg-popover p-1 shadow-xl shadow-black/15 overflow-hidden z-50",
											moreMenuSide,
										)}
									>
										<InlineConfirm
											layout="stacked"
											className="p-3"
											armed={confirmingDelete}
											onArmedChange={setConfirmingDelete}
											prompt={<Trans>Delete this entry?</Trans>}
											confirmLabel={<Trans>Delete</Trans>}
											busyLabel={<Trans>Deleting…</Trans>}
											onConfirm={handleDelete}
											trigger={(arm) => (
												<>
													{onEdit && (
														<MenuItem
															icon={<Pencil className="w-3 h-3 text-muted-foreground" />}
															onClick={handleEdit}
														>
															<Trans>Edit</Trans>
														</MenuItem>
													)}
													{onShowReused && (
														<MenuItem
															icon={<ListFilter className="w-3 h-3 text-muted-foreground" />}
															onClick={handleShowReused}
														>
															<Trans>Show same password</Trans>
														</MenuItem>
													)}
													{onDuplicate && (
														<MenuItem
															icon={<CopyPlus className="w-3 h-3 text-muted-foreground" />}
															onClick={handleDuplicate}
														>
															<Trans>Duplicate</Trans>
														</MenuItem>
													)}
													{onAttach && (
														<MenuItem
															icon={<Paperclip className="w-3 h-3 text-muted-foreground" />}
															onClick={handleAttach}
														>
															<Trans>Attach a file</Trans>
														</MenuItem>
													)}
													{onSetArchived && (
														<MenuItem
															icon={
																archived ? (
																	<ArchiveRestore className="w-3 h-3 text-muted-foreground" />
																) : (
																	<Archive className="w-3 h-3 text-muted-foreground" />
																)
															}
															onClick={handleSetArchived}
														>
															{archived ? <Trans>Restore</Trans> : <Trans>Archive</Trans>}
														</MenuItem>
													)}
													{onDelete && (
														<MenuItem
															icon={<Trash2 className="w-3 h-3 text-destructive" />}
															destructive
															onClick={arm}
														>
															<Trans>Delete</Trans>
														</MenuItem>
													)}
												</>
											)}
										/>
									</div>
								)}
							</div>
						</div>
					)}
				</div>
			</div>
		</div>
	);
});

function MenuItem({
	icon,
	onClick,
	destructive,
	children,
}: {
	icon: ReactNode;
	onClick: () => void;
	destructive?: boolean;
	children: ReactNode;
}) {
	return (
		<button
			type="button"
			onClick={onClick}
			className={`w-full flex items-center gap-2.5 px-3 py-2 text-sm text-start transition-colors rounded-lg focus-visible:-outline-offset-2 ${
				destructive ? "text-destructive hover:bg-destructive/5" : "hover:bg-muted"
			}`}
		>
			{icon}
			{children}
		</button>
	);
}
