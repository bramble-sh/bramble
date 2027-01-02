import { Trans } from "@lingui/react/macro";
import { ChevronRight, DownloadIcon, type LucideIcon, MonitorSmartphone, Plus } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "../../../components/ui/button";
import type { VaultSetupMode } from "../types";

function Choice({
	icon: Icon,
	title,
	line,
	onClick,
}: {
	icon: LucideIcon;
	title: ReactNode;
	line: ReactNode;
	onClick: () => void;
}) {
	return (
		<Button
			variant="link"
			size="none"
			fullWidth
			onClick={onClick}
			className="flex gap-3 rounded-none border-b border-border px-2 py-3.5 text-start text-foreground hover:text-foreground hover:bg-muted"
		>
			<span className="icon-sized flex-none w-[38px] h-[38px] rounded-full bg-muted flex items-center justify-center">
				<Icon className="w-4.5 h-4.5" />
			</span>
			<span className="min-w-0 flex-1">
				<span className="block text-base font-medium leading-snug">{title}</span>
				<span className="block text-sm leading-snug text-muted-foreground">{line}</span>
			</span>
			<ChevronRight className="flex-none w-4 h-4 text-muted-foreground" />
		</Button>
	);
}

/** The first screen of Add a vault, the same in every app: where the vault comes from. */
export function SetupChoices({
	onChoose,
	showJoin,
	showRestore,
}: {
	onChoose: (mode: VaultSetupMode) => void;
	showJoin: boolean;
	showRestore: boolean;
}) {
	return (
		<div className="px-5">
			<Choice
				icon={Plus}
				title={<Trans>Create a new vault</Trans>}
				line={<Trans>Starts empty</Trans>}
				onClick={() => onChoose("create")}
			/>
			{showJoin && (
				<Choice
					icon={MonitorSmartphone}
					title={<Trans>Join a device</Trans>}
					line={<Trans>Sync a vault from your other device</Trans>}
					onClick={() => onChoose("join")}
				/>
			)}
			{showRestore && (
				<Choice
					icon={DownloadIcon}
					title={<Trans>Restore or import</Trans>}
					line={<Trans>From a backup or another app</Trans>}
					onClick={() => onChoose("restore")}
				/>
			)}
		</div>
	);
}
