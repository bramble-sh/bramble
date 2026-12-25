import type { VisibleEntryType } from "../../hooks/useVault";
import { cardMode } from "./card";
import { identityMode } from "./identity";
import { loginMode } from "./login";
import { noteMode } from "./note";
import { sshKeyMode } from "./ssh-key";
import type { EntryMode } from "./types";
import { unknownMode } from "./unknown";

/** Entry-mode registry: the extension point. Add a kind to EntryType, write a descriptor, register here. */
const entryModes: Record<VisibleEntryType, EntryMode> = {
	login: loginMode,
	card: cardMode,
	identity: identityMode,
	note: noteMode,
	"ssh-key": sshKeyMode,
};

/** Display order for the "Add new" menu. Identity is offered only with its flag on (useModeList). */
export const modeList: EntryMode[] = [loginMode, cardMode, identityMode, noteMode, sshKeyMode];

/** True for a type this build has a mode for. */
export function isKnownEntryType(type: string): type is VisibleEntryType {
	return Object.hasOwn(entryModes, type);
}

/** Resolve an entry mode by type; a type this build doesn't know gets the read-only `unknownMode`. */
export function getEntryMode(type: string): EntryMode<VisibleEntryType | "unknown"> {
	return isKnownEntryType(type) ? entryModes[type] : unknownMode;
}

export type { EntryMode } from "./types";
