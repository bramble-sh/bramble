import { useLingui } from "@lingui/react/macro";
import { useNavigate, useParams } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePrefs } from "../../hooks/usePrefs";
import { useVault } from "../../hooks/useVault";
import { useVaultRegistry } from "../../hooks/useVaultRegistry";
import { checkPasswordBreach, isBreachCheckDue } from "../../util/pwned";
import { sharingPassword } from "../../vault/password-reuse";
import { MoveEntriesDialog } from "../components/MoveEntriesDialog";
import { useToast } from "../components/ui/toast";
import { useDuplicateEntry } from "../hooks/useDuplicateEntry";
import { usePopOut } from "../hooks/usePopOut";
import { useRouteBack } from "../hooks/useRouteBack";
import { useTwoPane } from "../hooks/useTwoPane";
import { EntryDetail } from "../screens/EntryDetail/EntryDetail";

/** Route for a single entry's detail view; lazily refreshes login breach status. */
export function EntryDetailRoute() {
	const { t } = useLingui();
	const duplicate = useDuplicateEntry();
	const { show } = useToast();
	const navigate = useNavigate();
	const back = useRouteBack();
	const { popOut, canPopOut } = usePopOut();
	const twoPane = useTwoPane();
	const { entryId } = useParams({ from: "/_app/vault/$entryId" });
	const {
		entries,
		conflicts,
		deleteEntry,
		setEntriesArchived,
		touchEntry,
		setEntriesBreach,
		setEntriesAcceptedRisks,
		readConflictVersions,
		resolveConflict,
		updateEntry,
		openVersion,
	} = useVault();
	const { prefs, loaded: prefsLoaded } = usePrefs();
	const { vaults } = useVaultRegistry();
	const [moving, setMoving] = useState(false);
	const entry = entries.find((e) => e.id === entryId);
	const refreshAttemptedRef = useRef<string | null>(null);
	const reusedBy = useMemo(() => sharingPassword(entries, entryId), [entries, entryId]);
	// This screen's own check, by entry, so moving to another entry doesn't carry it over.
	const [check, setCheck] = useState<{ id: string; state: "checking" | "failed" } | null>(null);

	const runCheck = useCallback(
		async (id: string, password: string) => {
			setCheck({ id, state: "checking" });
			const breach = await checkPasswordBreach(password);
			setCheck((c) => (c?.id !== id ? c : breach ? null : { id, state: "failed" }));
			// Dropped if the vault locked meanwhile; the next unlock checks it again.
			if (breach) await setEntriesBreach([{ id, password, breach }]).catch(() => {});
		},
		[setEntriesBreach],
	);

	// Lazily refresh stale/missing breach status, once per entry per mount.
	// refreshAttemptedRef stops the write-back from re-triggering the effect.
	useEffect(() => {
		// Breach status is login-only.
		if (entry?.type !== "login" || !prefsLoaded) return;
		if (!prefs.breachCheckEnabled || !entry.password) return;
		if (refreshAttemptedRef.current === entry.id) return;
		if (!isBreachCheckDue(entry.breach, Date.now())) return;
		refreshAttemptedRef.current = entry.id;
		void runCheck(entry.id, entry.password);
	}, [entry, prefsLoaded, prefs.breachCheckEnabled, runCheck]);

	if (!entry) return null;

	// Hide a stored breach result while breach checking is off.
	const viewEntry =
		prefs.breachCheckEnabled || entry.type !== "login" ? entry : { ...entry, breach: undefined };

	return (
		<div className="flex-1 overflow-y-auto">
			<EntryDetail
				entry={viewEntry}
				// In two panes the list is beside it, so there is nowhere to go back to.
				onBack={twoPane ? undefined : (back ?? undefined)}
				onPopOut={canPopOut ? popOut : undefined}
				onEdit={() => navigate({ to: "/vault/$entryId/edit", params: { entryId } })}
				onDelete={async () => {
					await deleteEntry(entryId);
					// Back, not a push: the list reopens where it was.
					if (back) back();
					else navigate({ to: "/vault" });
				}}
				onSetArchived={(archived) =>
					setEntriesArchived([entryId], archived).catch(() => {
						show({
							message: archived
								? t`Couldn't archive this entry. Try again.`
								: t`Couldn't restore this entry. Try again.`,
							variant: "error",
						});
					})
				}
				onDuplicate={() => duplicate(entry)}
				onMove={vaults.length > 1 ? () => setMoving(true) : undefined}
				// The tag filter lives in `q`, so picking a tag is just a search: one source of
				// truth, and the resulting URL is the same one typing `#tag` would produce.
				onSelectTag={(tag) => navigate({ to: "/vault", search: { q: `#${tag}` } })}
				onUse={() => void touchEntry(entryId)}
				onSetCustomFields={async (customFields) => {
					const { id: _id, ...data } = entry;
					await updateEntry(entryId, { ...data, customFields }, openVersion(entryId));
				}}
				conflict={conflicts.get(entryId)}
				onReadConflictVersions={() => readConflictVersions(entryId)}
				onResolveConflict={(choice) => resolveConflict(entryId, choice)}
				passwordReport={
					entry.type === "login"
						? {
								breachChecks: prefs.breachCheckEnabled,
								breachCheck: check?.id === entry.id ? check.state : undefined,
								onRetryBreachCheck: () => void runCheck(entry.id, entry.password),
								reusedBy,
								onShowReused: () => navigate({ to: "/vault", search: { samePassword: entryId } }),
								onSetAcceptedRisks: (kinds) =>
									void setEntriesAcceptedRisks([{ id: entry.id, password: entry.password, kinds }]),
							}
						: undefined
				}
			/>
			{moving && (
				<MoveEntriesDialog
					open
					entries={[entry]}
					onClose={() => setMoving(false)}
					onDone={() => setMoving(false)}
				/>
			)}
		</div>
	);
}
