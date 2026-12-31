import { Trans, useLingui } from "@lingui/react/macro";
import {
	AlertTriangle,
	Archive,
	ArchiveRestore,
	ArrowRightLeft,
	CopyPlus,
	ExternalLink,
	Trash2,
} from "lucide-react";
import { useEffect, useState } from "react";
import { usePlatform } from "../../../context/PlatformContext";
import type { ConflictChoice, ConflictVersion, CustomField, Entry } from "../../../hooks/useVault";
import type { EntryConflict } from "../../../sync";
import { formatDateTime } from "../../../util/format-date";
import { EntryTile } from "../../components/EntryTile";
import { BackButton } from "../../components/ui/back-button";
import { Button } from "../../components/ui/button";
import { ConfirmDialog } from "../../components/ui/confirm-dialog";
import { getEntryMode } from "../../entry-modes";
import { AttachmentsDetail } from "../../entry-modes/attachments";
import { CustomFieldsDetail } from "../../entry-modes/custom-fields";
import { TagsDetail } from "../../entry-modes/tags";
import type { PasswordReport } from "../../entry-modes/types";
import { ConflictBanner } from "./ConflictBanner";

interface EntryDetailProps {
	entry: Entry;
	showAttachments?: boolean;
	onEdit: () => void;
	onDelete?: () => Promise<void>;
	/** Archive or restore this entry. Reversible, so it runs without a confirmation step. */
	onSetArchived?: (archived: boolean) => Promise<void>;
	/** Open a new entry's form seeded from this one. */
	onDuplicate?: () => void;
	/** Move or copy it to another vault; absent with no other vault. */
	onMove?: () => void;
	/** Show every entry carrying this tag. */
	onSelectTag: (tag: string) => void;
	/** Called after a successful field copy, to record the entry as recently used. */
	onUse?: () => void;
	/** Save the custom fields straight away (a recovery code marked used). */
	onSetCustomFields?: (fields: CustomField[]) => Promise<void>;
	/** Sync kept other versions of this entry, or a concurrent delete (docs/sync-conflicts.md). */
	conflict?: EntryConflict;
	onReadConflictVersions?: () => Promise<ConflictVersion[]>;
	onResolveConflict?: (choice: ConflictChoice) => Promise<void>;
	/** A login's password standing: breach checks, other logins using it. */
	passwordReport?: PasswordReport;
	/** Leave this screen; drawn as the header's back button. */
	onBack?: () => void;
	/** Open this screen in a window of its own; set only in the extension's popup. */
	onPopOut?: () => void;
}

/** Shared chrome for viewing any entry (banner, Edit header, archive/delete footer); the mode supplies the fields. */
export function EntryDetail({
	entry,
	showAttachments = true,
	onEdit,
	onDelete,
	onSetArchived,
	onDuplicate,
	onMove,
	onSelectTag,
	onUse,
	onSetCustomFields,
	conflict,
	onReadConflictVersions,
	onResolveConflict,
	passwordReport,
	onBack,
	onPopOut,
}: EntryDetailProps) {
	const { clipboard } = usePlatform();
	const { t } = useLingui();
	const [copied, setCopied] = useState<string | null>(null);
	const [confirmDelete, setConfirmDelete] = useState(false);
	const [archiving, setArchiving] = useState(false);
	const archived = entry.archivedAt !== undefined;

	const mode = getEntryMode(entry.type);
	const { icon: Icon, initials, site } = mode.row(entry);
	const subtitle = mode.detailSubtitle?.(entry);
	const alert = mode.detailAlert?.(entry) ?? null;
	const Detail = mode.Detail;

	useEffect(() => {
		if (!copied) return;
		const id = setTimeout(() => setCopied(null), 1500);
		return () => clearTimeout(id);
	}, [copied]);

	const copy = async (label: string, value: string) => {
		try {
			await clipboard.copy(value);
			setCopied(label);
			onUse?.();
		} catch {
			// Clipboard write can fail when the document isn't focused. Best-effort.
		}
	};

	const handleDelete = async () => {
		await onDelete?.();
		setConfirmDelete(false);
	};

	// Stays on this screen afterwards rather than returning to the list: the banner then
	// explains what happened, and restoring is one tap away instead of a hunt through the
	// archive for the entry that just vanished.
	const handleSetArchived = async () => {
		setArchiving(true);
		try {
			await onSetArchived?.(!archived);
		} finally {
			setArchiving(false);
		}
	};

	return (
		<main className="max-w-5xl mx-auto pb-4">
			{/* The screen's own header: back, the entry's tile, its name, and Edit, kept in view. */}
			<div className="sticky top-0 z-10 bg-background flex items-center gap-2.5 px-3 pt-2.5 pb-2 @container">
				{onBack && <BackButton onClick={onBack} />}
				<EntryTile
					name={entry.name}
					site={site}
					icon={entry.icon}
					className="icon-sized flex items-center justify-center w-9 h-9 rounded-full shrink-0 forced-colors:border @max-[17rem]:hidden"
				>
					{initials ? (
						<span className="text-xs font-semibold">{initials}</span>
					) : (
						<Icon className="w-4 h-4" />
					)}
				</EntryTile>
				<div className="min-w-0 flex-1">
					<h2 className="font-heading text-xl leading-tight truncate">{entry.name}</h2>
					<p
						className="text-xs text-muted-foreground truncate whitespace-nowrap"
						title={subtitle ?? undefined}
					>
						{subtitle ?? mode.label}
					</p>
				</div>
				{onPopOut && (
					<Button
						variant="ghost"
						size="none"
						onClick={onPopOut}
						aria-label={t`Open in window`}
						title={t`Open in window`}
						className="shrink-0 p-[7px]"
					>
						<ExternalLink className="w-4 h-4" />
					</Button>
				)}
				{!mode.readOnly && (
					<Button
						variant="primary"
						size="none"
						onClick={onEdit}
						aria-label={t`Edit entry`}
						className="shrink-0 px-4 py-1 text-sm font-semibold"
					>
						<Trans>Edit</Trans>
					</Button>
				)}
			</div>

			<div className="px-4 space-y-2">
				{archived && (
					<div
						className="flex items-start gap-2.5 px-3.5 py-2.5 rounded-xl bg-muted text-muted-foreground"
						role="status"
					>
						<Archive className="w-4 h-4 mt-0.5 shrink-0" />
						<div className="text-sm">
							<p className="font-medium text-foreground">
								<Trans>Archived</Trans>
							</p>
							<p className="text-xs mt-0.5">
								<Trans>Hidden from the list and autofill.</Trans>
							</p>
						</div>
					</div>
				)}

				{conflict && onDelete && onReadConflictVersions && onResolveConflict && (
					<ConflictBanner
						entry={entry}
						conflict={conflict}
						onReadVersions={onReadConflictVersions}
						onResolve={onResolveConflict}
						onDelete={onDelete}
					/>
				)}

				{alert && (
					<div
						className="flex items-start gap-2.5 px-3.5 py-2.5 rounded-xl bg-destructive/10 text-destructive"
						role="alert"
					>
						<AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
						<div className="text-sm">
							<p className="font-medium">{alert.title}</p>
							<p className="text-xs mt-0.5 opacity-90">{alert.body}</p>
						</div>
					</div>
				)}
			</div>

			{/* One surface: each field a row, a hairline between rows, no boxes. */}
			<div className="px-4 divide-y divide-border [&>*]:py-3">
				<Detail entry={entry} copied={copied} copy={copy} passwordReport={passwordReport} />

				{entry.customFields && entry.customFields.length > 0 && (
					<CustomFieldsDetail
						fields={entry.customFields}
						copied={copied}
						copy={copy}
						onChange={mode.readOnly ? undefined : onSetCustomFields}
					/>
				)}

				{showAttachments && <AttachmentsDetail entryId={entry.id} />}

				{entry.tags && entry.tags.length > 0 && (
					<div className="space-y-1.5">
						<p className="text-xs text-muted-foreground">
							<Trans>Tags</Trans>
						</p>
						<TagsDetail tags={entry.tags} onSelect={onSelectTag} />
					</div>
				)}
			</div>

			{/* Absent on entries written before timestamps existed; backfilled on the next edit. */}
			{(entry.createdAt !== undefined || entry.updatedAt !== undefined) && (
				<div className="mx-4 py-2.5 border-t border-border flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
					{entry.createdAt !== undefined && (
						<span>{t`Created ${formatDateTime(entry.createdAt)}`}</span>
					)}
					{entry.updatedAt !== undefined && (
						<span>{t`Updated ${formatDateTime(entry.updatedAt)}`}</span>
					)}
					{entry.archivedAt !== undefined && (
						<span>{t`Archived ${formatDateTime(entry.archivedAt)}`}</span>
					)}
				</div>
			)}

			{/* Quiet, and kept away from Edit so a slip on the header can't archive or delete. */}
			{onDelete && onSetArchived && onDuplicate && (
				<>
					<div className="mx-2.5 pt-1.5 border-t border-border flex flex-wrap items-center gap-0.5">
						{!mode.readOnly && (
							<Button
								variant="ghost"
								size="sm"
								onClick={onDuplicate}
								aria-label={t`Duplicate entry`}
								className="gap-1.5 text-sm font-normal"
							>
								<CopyPlus className="w-4 h-4" />
								<Trans>Duplicate</Trans>
							</Button>
						)}
						{onMove && (
							<Button
								variant="ghost"
								size="sm"
								onClick={onMove}
								aria-label={t`Move to another vault`}
								className="gap-1.5 text-sm font-normal"
							>
								<ArrowRightLeft className="w-4 h-4" />
								<Trans>Move</Trans>
							</Button>
						)}
						<Button
							variant="ghost"
							size="sm"
							onClick={handleSetArchived}
							disabled={archiving}
							aria-label={archived ? t`Restore entry` : t`Archive entry`}
							className="gap-1.5 text-sm font-normal"
						>
							{archived ? <ArchiveRestore className="w-4 h-4" /> : <Archive className="w-4 h-4" />}
							{archived ? <Trans>Restore</Trans> : <Trans>Archive</Trans>}
						</Button>
						<Button
							variant="ghost"
							size="sm"
							onClick={() => setConfirmDelete(true)}
							aria-label={t`Delete entry`}
							className="ms-auto gap-1.5 text-sm font-normal text-destructive hover:bg-destructive/10"
						>
							<Trash2 className="w-4 h-4" />
							<Trans>Delete</Trans>
						</Button>
					</div>

					<ConfirmDialog
						open={confirmDelete}
						onClose={() => setConfirmDelete(false)}
						title={<Trans>Delete this entry permanently?</Trans>}
						confirmLabel={<Trans>Delete</Trans>}
						busyLabel={<Trans>Deleting…</Trans>}
						destructive
						onConfirm={handleDelete}
					/>
				</>
			)}
		</main>
	);
}
