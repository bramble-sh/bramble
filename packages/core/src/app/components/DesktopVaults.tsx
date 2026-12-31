import { Trans, useLingui } from "@lingui/react/macro";
import { Check, ExternalLink, MoreHorizontal } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
	DesktopEntryAction,
	DesktopEntryResult,
	DesktopVault,
} from "../../adapters/desktop-entries";
import { usePlatform } from "../../context/PlatformContext";
import type { EntryType } from "../../hooks/useVault";
import { allTags, tagKey } from "../../vault/tags";
import { getEntryMode } from "../entry-modes";
import { EntryForm } from "../screens/CreateEntry/EntryForm";
import { EntryDetail } from "../screens/EntryDetail/EntryDetail";
import { VaultSearchBar } from "../screens/VaultHome/VaultSearchBar";
import { DEFAULT_SEARCH, filterAndSortEntries, rowTime } from "../screens/VaultHome/vault-search";
import { AddDropdown } from "./AddDropdown";
import { DesktopActions, type useDesktopSession } from "./CommonPassword";
import { EntryRow } from "./EntryRow";
import { Button } from "./ui/button";
import { DropdownMenu, DropdownMenuItem } from "./ui/dropdown-menu";
import { Modal, ModalHeader } from "./ui/modal";
import { avatarClass, initials } from "./VaultChoiceList";

type Detail = Extract<DesktopEntryResult, { kind: "entry" }>;
type Selection = { vault: DesktopVault; type: EntryType; detail?: Detail; editing: boolean };

function VaultLabel({ vault }: { vault: DesktopVault }) {
	return (
		<span className="flex items-center gap-2 min-w-0">
			<span
				className={`icon-sized flex-none size-7 rounded-full text-xs font-semibold flex items-center justify-center ${avatarClass(vault.color)}`}
			>
				{initials(vault.name)}
			</span>
			<span className="truncate">{vault.name}</span>
		</span>
	);
}

/**
 * The browser's own vault may still be locked. Keep only the list and the single
 * open entry here, outside the local vault store, URL, pop-out drafts and sync.
 * The caller keys this view by the desktop session, including its connection.
 */
export function DesktopVaults({
	session,
	onLocal,
	localOpen,
	onPopOut,
}: {
	session: ReturnType<typeof useDesktopSession>;
	onLocal: () => void;
	localOpen?: boolean;
	onPopOut?: () => void;
}) {
	const { t } = useLingui();
	const { desktopLink } = usePlatform();
	const { grant } = session;
	const [vaults, setVaults] = useState<DesktopVault[]>([]);
	const [filter, setFilter] = useState<string>();
	const [selection, setSelection] = useState<Selection>();
	const [creating, setCreating] = useState<EntryType>();
	const [search, setSearch] = useState(DEFAULT_SEARCH);
	const [busy, setBusy] = useState(true);
	const [error, setError] = useState<string>();
	const request = useRef(0);

	const call = useCallback(
		async (action: DesktopEntryAction): Promise<DesktopEntryResult> => {
			const unavailable = { kind: "unavailable" } as const;
			if (!grant || !desktopLink?.entries || document.hidden) return unavailable;
			return desktopLink.entries(grant, action).catch(() => unavailable);
		},
		[desktopLink, grant],
	);

	const message = useCallback(
		(result: DesktopEntryResult) => {
			if (result.kind === "changed") return t`This entry has changed. Reopen it before editing.`;
			if (result.kind === "tooLarge")
				return t`Too much data to send. Open Bramble on this computer.`;
			return t`Could not reach the desktop app.`;
		},
		[t],
	);

	const refresh = useCallback(async () => {
		const id = ++request.current;
		setError(undefined);
		const result = await call({ kind: "list" });
		if (id !== request.current) return;
		setBusy(false);
		if (result.kind !== "list") {
			setVaults([]);
			setError(message(result));
			return;
		}
		setVaults(result.vaults);
	}, [call, message]);

	useEffect(() => {
		if (selection || creating) return;
		void refresh();
		window.addEventListener("focus", refresh);
		return () => {
			++request.current;
			window.removeEventListener("focus", refresh);
		};
	}, [refresh, selection, creating]);

	const open = async (vault: DesktopVault, id: string, editing: boolean) => {
		const token = ++request.current;
		setBusy(true);
		setError(undefined);
		const result = await call({ kind: "read", vault: vault.id, id });
		if (token !== request.current) return;
		setBusy(false);
		if (result.kind !== "entry") {
			setError(message(result));
			return;
		}
		setSelection({ vault, type: result.entry.type, detail: result, editing });
	};

	const back = () => setSelection(undefined);
	if (selection) {
		const { vault, type, detail, editing } = selection;
		return (
			<div className="h-full min-h-0 flex flex-col bg-background">
				<div className="px-4 py-1.5 border-b border-border text-sm font-medium">
					<VaultLabel vault={vault} />
				</div>
				{detail && !editing ? (
					<div className="overflow-y-auto flex-1">
						<EntryDetail
							entry={detail.entry}
							onEdit={() => setSelection({ ...selection, editing: true })}
							onBack={back}
							showAttachments={false}
							onSelectTag={(tag) => {
								setSearch({ ...DEFAULT_SEARCH, q: `#${tag} ` });
								back();
							}}
						/>
					</div>
				) : (
					<EntryForm
						type={type}
						initialEntry={detail?.entry}
						suggestedTags={allTags(vault.rows)}
						onBack={back}
						onSaved={() => {
							setSearch({ ...DEFAULT_SEARCH, archived: detail?.entry.archivedAt !== undefined });
							back();
						}}
						onSave={async (data) => {
							const result = await call(
								detail
									? {
											kind: "edit",
											vault: vault.id,
											id: detail.entry.id,
											revision: detail.revision,
											data,
										}
									: { kind: "add", vault: vault.id, data },
							);
							if (result.kind !== "saved") throw new Error(message(result));
						}}
					/>
				)}
			</div>
		);
	}

	const visible = vaults.filter((v) => !filter || v.id === filter);
	const filtering = search.q.trim() !== "" || search.type !== "all" || search.archived;
	const groups = visible
		.map((vault) => {
			const matched = filterAndSortEntries(
				vault.rows.map((row) => ({
					...row,
					searchText: [row.name, row.secondary, ...row.hosts, ...(row.tags ?? [])]
						.join(" ")
						.toLowerCase(),
					tagKeys: row.tags?.map(tagKey),
				})),
				search,
			);
			return { vault, matched };
		})
		.filter(({ matched }) => !filtering || matched.length > 0);
	const rows = visible.flatMap((v) => v.rows);
	const label = visible.find((v) => v.id === filter)?.name ?? t`All vaults`;
	const create = (vault: DesktopVault, type: EntryType) => {
		setCreating(undefined);
		setSelection({ vault, type, editing: true });
	};
	return (
		<div className="h-full min-h-0 flex flex-col bg-background">
			<header className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-border">
				<div className="min-w-0 flex flex-col items-start">
					<DropdownMenu
						ariaLabel={t`${label}, switch vault`}
						label={<span className="truncate">{label}</span>}
						variant="ghost"
						size="none"
						align="left"
						className="max-w-full gap-1 px-1.5 font-heading text-xl"
						rootClassName="min-w-0 max-w-full"
					>
						<DropdownMenuItem
							icon={!filter ? <Check className="size-4" /> : undefined}
							onSelect={() => setFilter(undefined)}
						>{t`All vaults`}</DropdownMenuItem>
						{vaults.map((v) => (
							<DropdownMenuItem
								key={v.id}
								icon={filter === v.id ? <Check className="size-4" /> : undefined}
								onSelect={() => setFilter(v.id)}
							>
								<VaultLabel vault={v} />
							</DropdownMenuItem>
						))}
					</DropdownMenu>
					<span className="px-1.5 text-xs text-muted-foreground">
						<Trans>Unlocked on this computer</Trans>
					</span>
				</div>
				<div className="flex shrink-0 gap-1">
					{onPopOut && (
						<Button variant="ghost" size="icon" aria-label={t`Open in window`} onClick={onPopOut}>
							<ExternalLink className="size-4" />
						</Button>
					)}
					{localOpen ? (
						<Button variant="ghost" size="sm" onClick={onLocal}>{t`Back`}</Button>
					) : (
						<DropdownMenu
							chevron={false}
							ariaLabel={t`More options`}
							icon={<MoreHorizontal className="size-4" />}
							variant="ghost"
							size="icon"
						>
							<DropdownMenuItem
								onSelect={onLocal}
							>{t`Unlock browser vault separately`}</DropdownMenuItem>
						</DropdownMenu>
					)}
				</div>
			</header>
			<div className="px-3 py-1.5">
				<VaultSearchBar
					search={search}
					onChange={(patch) => setSearch((last) => ({ ...last, ...patch }))}
					attachedCount={0}
					archivedCount={rows.filter((r) => r.archived).length}
					tags={allTags(rows)}
					trailing={
						visible.length > 0 && (
							<AddDropdown
								onCreate={(type) =>
									visible.length === 1 ? create(visible[0]!, type) : setCreating(type)
								}
							/>
						)
					}
				/>
			</div>
			<div className="flex-1 min-h-0 overflow-y-auto px-3" aria-busy={busy}>
				{error && (
					<div role="alert" className="text-sm text-destructive p-2">
						{error}{" "}
						<Button size="sm" variant="link" onClick={() => void refresh()}>{t`Try again`}</Button>
					</div>
				)}
				{busy && (
					<p role="status" className="text-center text-sm text-muted-foreground">{t`Loading…`}</p>
				)}
				{filtering && !busy && !error && groups.length === 0 && (
					<p role="status" className="text-center text-sm text-muted-foreground">
						<Trans>No items found matching your search.</Trans>
					</p>
				)}
				{groups.map(({ vault, matched }) => {
					return (
						<section key={vault.id} className="mb-1">
							<h2 className="flex items-center gap-2 px-2 py-0.5 font-heading text-sm">
								<VaultLabel vault={vault} />
								<span className="ms-auto rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
									{matched.length}
								</span>
							</h2>
							{matched.map((row) => (
								<EntryRow
									key={row.id}
									id={row.id}
									name={row.name}
									secondary={row.secondary || row.hosts[0] || ""}
									icon={getEntryMode(row.type).icon}
									copyItems={[]}
									at={rowTime(row, search.sort)}
									onSelect={() => void open(vault, row.id, false)}
									onEdit={() => void open(vault, row.id, true)}
								/>
							))}
						</section>
					);
				})}
			</div>
			<footer className="border-t border-border p-2">
				<DesktopActions session={session} compact />
			</footer>
			<Modal open={!!creating} onClose={() => setCreating(undefined)}>
				<ModalHeader title={t`Choose a vault`} onClose={() => setCreating(undefined)} />
				<div className="p-3">
					{visible.map((v) => (
						<Button
							key={v.id}
							fullWidth
							variant="ghost"
							className="justify-start"
							onClick={() => creating && create(v, creating)}
						>
							<VaultLabel vault={v} />
						</Button>
					))}
				</div>
			</Modal>
		</div>
	);
}
