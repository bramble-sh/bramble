import { Trans } from "@lingui/react/macro";
import { KeyRound } from "lucide-react";
import type { SecurityKeyStatus } from "../../adapters/security-key";

/** What the security key needs right now, under the field that started the request. */
export function KeyStatusLine({ state }: { state: SecurityKeyStatus["state"] | null }) {
	if (!state || state === "done") return null;
	return (
		<p
			role="status"
			className={`flex items-center gap-1.5 text-xs ${state === "hold-again" ? "text-warning" : "text-muted-foreground"}`}
		>
			<KeyRound className="w-3.5 h-3.5 shrink-0 text-primary motion-safe:animate-pulse" />
			{state === "insert" ? (
				<Trans>Insert your security key</Trans>
			) : state === "hold" ? (
				<Trans>Hold your key to the back of your phone, or plug it in</Trans>
			) : state === "hold-still" ? (
				<Trans>Hold the key still until it's done</Trans>
			) : state === "hold-again" ? (
				<Trans>Lift your key, then hold it to the phone again</Trans>
			) : state === "choose" ? (
				<Trans>Touch the key you want to use</Trans>
			) : state === "touch-again" ? (
				<Trans>Touch your security key again</Trans>
			) : (
				<Trans>Touch your security key</Trans>
			)}
		</p>
	);
}
