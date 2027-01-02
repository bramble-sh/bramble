import { useNavigate, useParams } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { usePlatform } from "../../context/PlatformContext";
import { usePrefs } from "../../hooks/usePrefs";
import { type EntryData, useVaultActions, useVaultState } from "../../hooks/useVault";
import { checkPasswordBreach } from "../../util/pwned";
import { withoutEmptyObjects } from "../../vault/merge-edit";
import { isKnownEntryType } from "../entry-modes";
import { usePopOut } from "../hooks/usePopOut";
import { useRouteBack } from "../hooks/useRouteBack";
import { takePendingCreateEntry } from "../pending-create-entry";
import { EntryForm, type EntryFormDraft } from "../screens/CreateEntry/EntryForm";

/** Route for creating a new entry, seeding logins from the active tab origin or a pop-out draft. */
export function CreateEntryRoute() {
	const navigate = useNavigate();
	const back = useRouteBack();
	const { type } = useParams({ from: "/_app/vault/new/$type" });
	// Normalise the route param against the registry so an unknown value falls
	// back to a real mode rather than rendering a broken form.
	const entryType = isKnownEntryType(type) ? type : "login";
	const { addEntry } = useVaultActions();
	const { entries } = useVaultState();
	const addedRef = useRef<string | undefined>(undefined);
	const [savedId, setSavedId] = useState<string | null>(null);
	const { shell } = usePlatform();
	const { prefs } = usePrefs();
	const { registerDraftGetter, takeInitialDraft } = usePopOut();
	// A draft handed over from a pop-out already carries its own values, so skip
	// the active-tab lookup and seed the form from it verbatim.
	const [draft] = useState(() => takeInitialDraft() as EntryFormDraft | undefined);
	// A credential captured by the mobile autofill provider, seeded as the initial
	// entry (its urls already carry the host, so the active-tab lookup is skipped too).
	const [pendingInitial] = useState(() => takePendingCreateEntry());
	// Only logins seed their website field from the active tab; other modes are
	// ready immediately. Wait until the origin is known so the form's
	// defaultValues see it on first render.
	const [defaultUrl, setDefaultUrl] = useState<string | null>(
		draft || pendingInitial || entryType !== "login" ? "" : null,
	);

	useEffect(() => {
		if (draft || pendingInitial || entryType !== "login") return;
		let cancelled = false;
		shell.getCurrentTabOrigin().then((origin) => {
			if (!cancelled) setDefaultUrl(origin ?? "");
		});
		return () => {
			cancelled = true;
		};
	}, [shell, draft, pendingInitial, entryType]);

	// The item's route turns away an id the vault doesn't show yet, so wait for it. Replacing the
	// form keeps it out of history: back goes to the list, where it was.
	const saved = savedId !== null && entries.some((e) => e.id === savedId);
	useEffect(() => {
		if (!saved || savedId === null) return;
		void navigate({
			to: "/vault/$entryId",
			params: { entryId: savedId },
			search: true,
			replace: true,
		});
	}, [saved, savedId, navigate]);

	if (defaultUrl === null) return null;

	const handleSave = async (values: EntryData) => {
		const data = withoutEmptyObjects(values);
		if (data.type === "login") {
			const breach = prefs.breachCheckEnabled
				? await checkPasswordBreach(data.password)
				: undefined;
			addedRef.current = await addEntry({ ...data, breach });
			return;
		}
		addedRef.current = await addEntry(data);
	};

	const toVault = () => navigate({ to: "/vault" });
	const onSaved = () => {
		if (addedRef.current) setSavedId(addedRef.current);
		else toVault();
	};

	return (
		<EntryForm
			key={entryType}
			type={entryType}
			defaultUrl={defaultUrl}
			initialEntry={pendingInitial}
			isNew
			draftValues={draft}
			registerDraft={registerDraftGetter}
			onBack={back ?? toVault}
			onSaved={onSaved}
			onSave={handleSave}
		/>
	);
}
