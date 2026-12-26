import { useLingui } from "@lingui/react/macro";
import { Plus } from "lucide-react";
import { usePlatform } from "../../context/PlatformContext";
import { useVaultActions } from "../../hooks/useVault";
import { useVaultRegistry } from "../../hooks/useVaultRegistry";
import { displayLabel } from "../../vault/vault-registry";
import { leaveVault } from "../entry-save";
import { DropdownMenu, DropdownMenuItem } from "./ui/dropdown-menu";
import { useToast } from "./ui/toast";
import { avatarClass, initials, useVaultSyncLines } from "./VaultChoiceList";

/** The open vault's name in the header, as a menu of every vault. See docs/multiple-vaults.md. */
export function VaultSwitcher({ className }: { className?: string }) {
	const { activeId, vaults } = useVaultRegistry();
	const { switchVault } = useVaultActions();
	const { shell } = usePlatform();
	const toast = useToast();
	const syncLine = useVaultSyncLines();
	const { t } = useLingui();
	const activeIndex = vaults.findIndex((v) => v.id === activeId);
	if (activeIndex < 0) return null;
	const label = displayLabel(vaults[activeIndex]!, activeIndex);

	return (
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
			{vaults.map((v, i) => (
				<DropdownMenuItem
					key={v.id}
					current={v.id === activeId}
					className="py-1.5"
					icon={
						<span
							aria-hidden
							className={`icon-sized flex-none w-[30px] h-[30px] rounded-full text-[0.62rem] font-semibold flex items-center justify-center ${avatarClass(v.color)}`}
						>
							{initials(displayLabel(v, i))}
						</span>
					}
					onSelect={() => {
						if (v.id === activeId) return;
						leaveVault(() => switchVault(v.id)).catch(() =>
							toast.show({ message: t`Couldn't switch vaults.`, variant: "error" }),
						);
					}}
				>
					<span className="min-w-0 flex-1">
						<span className="block font-semibold leading-tight truncate">{displayLabel(v, i)}</span>
						<span className="block text-xs leading-tight text-muted-foreground truncate">
							{syncLine(v.id)}
						</span>
					</span>
				</DropdownMenuItem>
			))}
			<div aria-hidden className="mx-2 my-1 h-px bg-border" />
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
	);
}
