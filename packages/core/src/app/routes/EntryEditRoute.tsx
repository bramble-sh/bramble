import { useNavigate, useParams } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { usePrefs } from "../../hooks/usePrefs";
import { type EntryData, type OpenedVersion, useVault } from "../../hooks/useVault";
import { checkPasswordBreach } from "../../util/pwned";
import { mergeEdit } from "../../vault/merge-edit";
import { getEntryMode } from "../entry-modes";
import { usePopOut } from "../hooks/usePopOut";
import { useRouteBack } from "../hooks/useRouteBack";
import { EntryForm, type EntryFormDraft } from "../screens/CreateEntry/EntryForm";
import { type EditDraft, readEditDraft } from "./edit-draft";

/** Edit route for an existing entry; restores pop-out drafts and re-checks breach on password change. */
export function EntryEditRoute() {
	const navigate = useNavigate();
	const { entryId } = useParams({ from: "/_app/vault/$entryId/edit" });
	const { entries, updateEntry, openVersion } = useVault();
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

	const handleSave = async (edited: EntryData) => {
		const before = opened?.data ?? entry;
		// The form returns each field it edits, cleared ones included; everything else the opened
		// version holds stays (archived state, a field a newer build added).
		const { id: _id, ...kept } = before;
		const data = mergeEdit(kept, edited);
		// The result belongs to the password it checked: a new password is checked now, or left
		// without one (checks off, or offline) for the next check to fill in.
		if (data.type === "login" && before.type === "login") {
			let breach = before.breach;
			if (data.password !== before.password) {
				breach = prefs.breachCheckEnabled ? await checkPasswordBreach(data.password) : undefined;
				// Accepted for the old password; its fingerprint already voids it for the new one.
				const { riskAccepted: _riskAccepted, ...rest } = data;
				await updateEntry(entryId, { ...rest, breach }, opened);
				return;
			}
			await updateEntry(entryId, { ...data, breach }, opened);
			return;
		}
		await updateEntry(entryId, data, opened);
	};

	return (
		<EntryForm
			key={entry.type}
			type={entry.type}
			initialEntry={entry}
			initialBreach={prefs.breachCheckEnabled && entry.type === "login" ? entry.breach : undefined}
			draftValues={draft?.values}
			registerDraft={registerDraft}
			onBack={back ?? (() => navigate({ to: "/vault/$entryId", params: { entryId } }))}
			onSave={handleSave}
		/>
	);
}
