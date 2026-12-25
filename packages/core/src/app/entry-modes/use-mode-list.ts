import { useFlag } from "../../hooks/useFlag";
import { type EntryMode, modeList } from ".";

/** The modes a person can add or filter by in this build: Identity waits for its flag. */
export function useModeList(): EntryMode[] {
	const identities = useFlag("identityEntries");
	return identities ? modeList : modeList.filter((mode) => mode.type !== "identity");
}
