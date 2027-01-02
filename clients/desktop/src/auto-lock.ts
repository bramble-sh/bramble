import { listen } from "@tauri-apps/api/event";
import { reportActivity } from "./activity";
import { closed, openedElsewhere } from "./adapters/vault-session";

const LOCKED_EVENT = "vault://auto-locked";
/** Which vault sat unused, or null when every one locked. */
interface AutoLocked {
	vaultId: string | null;
	othersOpen: boolean;
}
// The AutoFill extension unlocked a vault and handed the shell its key (autofill_session.rs).
const AUTOFILL_UNLOCKED_EVENT = "vault://autofill-unlocked";

/** The main window: report input, and take the shell's auto-lock, and an unlock in AutoFill, into
 * the app. */
export function startAutoLock(target: EventTarget = document): () => void {
	const stopReporting = reportActivity(target);
	const unlisten = [
		listen<AutoLocked>(LOCKED_EVENT, ({ payload: { vaultId, othersOpen } }) =>
			closed({ vaultId: vaultId ?? undefined, othersOpen, cause: "auto", external: "idle" }),
		),
		listen<string>(AUTOFILL_UNLOCKED_EVENT, (e) => openedElsewhere(e.payload)),
	];
	return () => {
		stopReporting();
		for (const off of unlisten) void off.then((f) => f());
	};
}
