import { i18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { FileText } from "lucide-react";
import { useFormContext } from "react-hook-form";
import type { NoteEntryData } from "../../hooks/useVault";
import { markdownPreview } from "../../util/markdown";
import { NotesField } from "../components/ui/notes-field";
import { TextField } from "../components/ui/text-field";
import { DetailNotes } from "./DetailField";
import { NameRow } from "./icon";
import type { EntryDetailBodyProps, EntryMode } from "./types";

interface NoteFormValues {
	name: string;
	notes: string;
}

function NoteFields() {
	const { register } = useFormContext<NoteFormValues>();
	const { t } = useLingui();
	return (
		<>
			<NameRow>
				<TextField label={t`Title`} type="text" {...register("name")} />
			</NameRow>
			<NotesField label={t`Content`} rows={8} autoGrow {...register("notes")} />
		</>
	);
}

function NoteDetail({ entry, copied, copy }: EntryDetailBodyProps) {
	const note = entry as NoteEntryData & { id: string };
	const { t } = useLingui();
	return <DetailNotes label={t`Content`} value={note.notes ?? ""} copied={copied} copy={copy} />;
}

/** EntryMode for secure notes. */
export const noteMode: EntryMode = {
	type: "note",
	get label() {
		return i18n._(msg`Secure note`);
	},
	get description() {
		return i18n._(msg`Store sensitive text`);
	},
	icon: FileText,

	emptyForm: () => ({ name: "", notes: "" }),

	toForm: (entry) => {
		const note = entry as NoteEntryData;
		return { name: note.name, notes: note.notes ?? "" };
	},

	toEntry: (values) => {
		const v = values as NoteFormValues;
		return { type: "note", name: v.name, notes: v.notes || undefined };
	},

	Fields: NoteFields,
	Detail: NoteDetail,

	row: (entry) => {
		const note = entry as NoteEntryData & { id: string };
		const preview = markdownPreview(note.notes ?? "");
		return {
			icon: FileText,
			secondary: preview || i18n._(msg`Secure note`),
			copyItems: note.notes ? [{ label: i18n._(msg`contents`), value: note.notes }] : [],
		};
	},

	// A note is its name and text, which every type's search covers.
	searchText: () => "",
};
