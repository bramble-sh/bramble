import { Trans } from "@lingui/react/macro";
import { Segmented, SegmentedTab as Tab } from "../../../components/ui/segmented";
import type { VaultSetupMode } from "../types";

interface ModeTabsProps {
	mode: VaultSetupMode;
	onChange: (mode: VaultSetupMode) => void;
	disabled?: boolean;
	/** Show the "Restore or import" tab: a .bramble backup, or another app's export, rendered
	 * inline (not a page swap), so the tabs stay put. Same in first-run and adding views. */
	showRestore?: boolean;
	/** Show the "Join a device" tab. */
	showJoin?: boolean;
}

export function ModeTabs({ mode, onChange, disabled, showRestore, showJoin }: ModeTabsProps) {
	return (
		<Segmented className="justify-center-safe px-5">
			<Tab active={mode === "create"} disabled={disabled} onClick={() => onChange("create")}>
				<Trans>Create new vault</Trans>
			</Tab>
			{showJoin && (
				<Tab active={mode === "join"} disabled={disabled} onClick={() => onChange("join")}>
					<Trans>Join a device</Trans>
				</Tab>
			)}
			{showRestore && (
				<Tab active={mode === "restore"} disabled={disabled} onClick={() => onChange("restore")}>
					<Trans>Restore or import</Trans>
				</Tab>
			)}
		</Segmented>
	);
}
