import { useLocation, useNavigate, useParams } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { usePrefs } from "../../hooks/usePrefs";
import { type EntryData, type OpenedVersion, useVault } from "../../hooks/useVault";
import { compareHlc, HlcSchema } from "../../sync/hlc";
import { checkPasswordBreach } from "../../util/pwned";
import { launchableUrl } from "../../util/url";
import { mergeEdit } from "../../vault/merge-edit";
import { getEntryMode } from "../entry-modes";
import { usePopOut } from "../hooks/usePopOut";
import { useRouteBack } from "../hooks/useRouteBack";
import { useVaultHealth } from "../hooks/useVaultHealth";
import { EntryForm, type EntryFormDraft } from "../screens/CreateEntry/EntryForm";
import { type EditDraft, readEditDraft } from "./edit-draft";

/** Edit route for an existing entry; restores pop-out drafts and re-checks breach on password change. */
export function EntryEditRoute() {
	const navigate = useNavigate();
	const { entryId } = useParams({ from: "/_app/vault/$entryId/edit" });
	const { entries, updateEntry, openVersion, conflicts } = useVault();
	const { dispatch, run, paused } = useVaultHealth();
	const website = useLocation({ select: (location) => location.state.website });
	const { prefs } = usePrefs();
	const { registerDraftGetter, takeInitialDraft } = usePopOut();
	// Cancel and Save leave like the header's back, so the form isn't left in history (#150).
	const back = useRouteBack();
	// Pop-out draft takes precedence over the stored entry; consumed once on mount.
	const [draft] = useState(() => readEditDraft(takeInitialDraft()));
	const entry = entries.find((e) => e.id === entryId);
	// The version the form opened, which the save supersedes: a pop-out keeps the original's,
	// otherwise it's taken on the first render the entry exists, the one the form's values come from.
	const openedRef = useRef<{ version?: OpenedVersion } | null>(
		draft?.opened ? { version: draft.opened } : null,
	);
	if (openedRef.current === null && entry) openedRef.current = { version: openVersion(entryId) };
	const opened = openedRef.current?.version;
	const registerDraft = useCallback(
		(getter: (() => EntryFormDraft) | null) =>
			registerDraftGetter(getter && ((): EditDraft => ({ values: getter(), opened }))),
		[registerDraftGetter, opened],
	);
	const readOnly = entry !== undefined && getEntryMode(entry.type).readOnly === true;
	// A type a newer build made: this build's form would rewrite it as something it understands.
	useEffect(() => {
		if (readOnly) navigate({ to: "/vault/$entryId", params: { entryId }, replace: true });
	}, [readOnly, navigate, entryId]);
	if (!entry || readOnly) return null;
	// A reordered list or restored draft isn't the reviewed address; history state holds neither.
	const focusWebsite =
		!draft &&
		website &&
		entry.type === "login" &&
		opened &&
		Number.isInteger(website.index) &&
		HlcSchema.safeParse(website.stamp).success &&
		compareHlc(website.stamp, opened.hlc) === 0 &&
		launchableUrl(entry.urls[website.index] ?? "")?.startsWith("http:")
			? website.index
			: undefined;

	const handleSave = async (edited: EntryData) => {
		const before = opened?.data ?? entry;
		// The form returns each field it edits, cleared ones included; everything else the opened
		// version holds stays (archived state, a field a newer build added).
		const { id: _id, ...kept } = before;
		const data = mergeEdit(kept, edited);
		// The result belongs to the password it checked: a new password is checked now, or left
		// without one (checks off, or offline) for the next check to fill in.
		if (data.type === "login" && before.type === "login") {
			if (data.password === before.password) {
				await updateEntry(entryId, { ...data, breach: before.breach }, opened);
				return;
			}
			const breach = prefs.breachCheckEnabled
				? await checkPasswordBreach(data.password)
				: undefined;
			// Accepted for the old password; its fingerprint already voids it for the new one.
			const { riskAccepted: _riskAccepted, ...rest } = data;
			const track = opened && data.password && (run || paused.size) && !conflicts.has(entryId);
			const prior = track ? openVersion(entryId) : undefined;
			await updateEntry(entryId, { ...rest, breach }, opened);
			if (prior && opened && compareHlc(prior.hlc, opened.hlc) === 0) {
				const saved = openVersion(entryId);
				if (
					saved?.data.type === "login" &&
					saved.data.archivedAt === undefined &&
					saved.data.password === data.password &&
					compareHlc(saved.hlc, opened.hlc) !== 0
				) {
					dispatch({ type: "password-saved", id: entryId });
				}
			}
			return;
		}
		await updateEntry(entryId, data, opened);
	};

	// pb-3 balances EntryForm's pt-3: the card is height-capped here and scrolls internally.
	return (
		<div className="flex-1 min-h-0 flex flex-col pb-3">
			<EntryForm
				key={entry.type}
				type={entry.type}
				initialEntry={entry}
				focusWebsite={focusWebsite}
				initialBreach={
					prefs.breachCheckEnabled && entry.type === "login" ? entry.breach : undefined
				}
				draftValues={draft?.values}
				registerDraft={registerDraft}
				onBack={back ?? (() => navigate({ to: "/vault/$entryId", params: { entryId } }))}
				onSave={handleSave}
			/>
		</div>
	);
}
