import { useLingui } from "@lingui/react/macro";
import { Check, Plus } from "lucide-react";
import { useState } from "react";
import { usePlatform } from "../../context/PlatformContext";
import { useVaultActions } from "../../hooks/useVault";
import { useVaultRegistry } from "../../hooks/useVaultRegistry";
import { displayLabel } from "../../vault/vault-registry";
import { leaveVault } from "../entry-save";
import { DesktopActions, useDesktopSession } from "./CommonPassword";
import { DesktopVaults } from "./DesktopVaults";
import { DropdownMenu, DropdownMenuItem } from "./ui/dropdown-menu";
import { Modal } from "./ui/modal";
import { useToast } from "./ui/toast";
import { cn } from "./ui/utils";
import {
	avatarClass,
	initials,
	LOCK_ROOM,
	LockVaultButton,
	useOpenVaults,
	useVaultSyncLines,
} from "./VaultChoiceList";

/** The open vault's name in the header, as a menu of every vault. See docs/multiple-vaults.md. */
export function VaultSwitcher({ className }: { className?: string }) {
	const { activeId, vaults } = useVaultRegistry();
	const { switchVault } = useVaultActions();
	const { shell, desktopLink } = usePlatform();
	const toast = useToast();
	const session = useDesktopSession();
	const [view, setView] = useState<string>();
	const syncLine = useVaultSyncLines();
	const open = useOpenVaults();
	const { t } = useLingui();
	const activeIndex = vaults.findIndex((v) => v.id === activeId);
	if (activeIndex < 0) return null;
	const label = displayLabel(vaults[activeIndex]!, activeIndex);

	return (
		<>
			<DropdownMenu
				variant="ghost"
				size="none"
				align="left"
				ariaLabel={t`${label}, switch vault`}
				className={`min-w-0 max-w-full gap-1 px-1.5 py-0.5 rounded-lg font-heading text-xl text-foreground hover:bg-muted ${className ?? ""}`}
				// At the default size the header gives up the vault's name before its buttons, and the menu
				// shows it in full. Above it the name wraps, with a row to itself if need be (AppLayout).
				rootClassName="min-w-0"
				panelClassName="min-w-56"
				label={
					<span
						data-testid="active-vault-label"
						className="min-w-0 truncate text-large:whitespace-normal"
					>
						{label}
					</span>
				}
			>
				{vaults.map((v, i) => {
					const current = v.id === activeId;
					// With one open, the header's Lock is this button.
					const locks = open.size > 1 && open.has(v.id);
					return (
						<div key={v.id} className="relative rounded-lg transition-colors hover:bg-muted">
							<DropdownMenuItem
								current={current}
								className={cn("py-1.5 hover:bg-transparent", locks && LOCK_ROOM)}
								icon={
									<span
										aria-hidden
										className={`icon-sized flex-none w-[30px] h-[30px] rounded-full text-[0.62rem] font-semibold flex items-center justify-center ${current ? "text-success" : avatarClass(v.color)}`}
									>
										{current ? (
											<Check className="w-5 h-5" strokeWidth={3.5} />
										) : (
											initials(displayLabel(v, i))
										)}
									</span>
								}
								onSelect={() => {
									if (current) return;
									leaveVault(() => switchVault(v.id)).catch(() =>
										toast.show({ message: t`Couldn't switch vaults.`, variant: "error" }),
									);
								}}
							>
								<span className="min-w-0 flex-1">
									<span className="block font-semibold leading-tight truncate">
										{displayLabel(v, i)}
									</span>
									<span className="block text-xs leading-tight text-muted-foreground truncate">
										{syncLine(v.id)}
									</span>
								</span>
							</DropdownMenuItem>
							{locks && <LockVaultButton id={v.id} label={displayLabel(v, i)} role="menuitem" />}
						</div>
					);
				})}
				<div aria-hidden className="mx-2 my-1 h-px bg-border" />
				{session.grant && (
					<DropdownMenuItem
						onSelect={() => setView(session.grant)}
					>{t`All vaults`}</DropdownMenuItem>
				)}
				{desktopLink?.pickLogin && <DesktopActions session={session} menu />}
				<DropdownMenuItem
					icon={
						<span className="flex-none w-[30px] flex items-center justify-center">
							<Plus className="w-4 h-4 text-muted-foreground" />
						</span>
					}
					onSelect={() => void shell.openSetup()}
				>
					{t`Add a vault`}
				</DropdownMenuItem>
			</DropdownMenu>
			{session.grant && view === session.grant && (
				<Modal open onClose={() => setView(undefined)} className="h-[90vh] overflow-hidden">
					<DesktopVaults
						key={view}
						session={session}
						localOpen
						onLocal={() => setView(undefined)}
					/>
				</Modal>
			)}
		</>
	);
}
