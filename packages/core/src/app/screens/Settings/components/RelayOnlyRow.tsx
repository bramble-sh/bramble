import { useLingui } from "@lingui/react/macro";
import { RadioTower } from "lucide-react";
import { usePlatform } from "../../../../context/PlatformContext";
import { usePrefs } from "../../../../hooks/usePrefs";
import { Toggle } from "../../../components/ui/toggle";
import { Row } from "./primitives";

/**
 * "Relay only": this device syncs through the relay and never connects to a peer directly.
 * Android only, where the WebView may offer WebRTC no route but the default one, so a relay
 * reachable over an overlay (Yggdrasil) is the only path that stays inside it. Device-scoped.
 */
export function RelayOnlyRow() {
	const { prefs, loaded, update } = usePrefs();
	const { target, shell } = usePlatform();
	const { t } = useLingui();

	if (target !== "android" || !loaded) return null;

	return (
		<Row
			icon={<RadioTower className="w-4 h-4 text-primary" />}
			title={t`Relay only`}
			subtitle={t`Sync through the relay and never connect to your devices directly. Slower, and attachments sync only through a mailbox.`}
		>
			<Toggle
				checked={prefs.relayOnly}
				onChange={(on) => {
					void update("relayOnly", on).then(() => shell.syncNow?.());
				}}
				label={t`Toggle relay only`}
			/>
		</Row>
	);
}
