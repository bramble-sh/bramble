import { useLingui } from "@lingui/react/macro";
import { Outlet, useMatches, useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import { Dices, ExternalLink, Lock, Settings as SettingsIcon } from "lucide-react";
import { usePlatform } from "../../context/PlatformContext";
import { useVault } from "../../hooks/useVault";
import { useVaultRegistry } from "../../hooks/useVaultRegistry";
import { parseVaultColor } from "../../vault/vault-colors";
import { BrambleGlyph } from "../components/BrambleGlyph";
import { PasskeySavedToast } from "../components/PasskeySavedToast";
import { BackButton } from "../components/ui/back-button";
import { Button } from "../components/ui/button";
import { VaultSwitcher } from "../components/VaultSwitcher";
import { useCaptionChrome } from "../components/WindowTitleBar";
import { CardSlotProvider } from "../hooks/useCardSlot";
import { useOldFormBackupCreds } from "../hooks/useOldFormBackupCreds";
import { usePopOut } from "../hooks/usePopOut";
import { useRouteBack } from "../hooks/useRouteBack";
import { useTwoPane } from "../hooks/useTwoPane";
import { useVaultIdentitySync } from "../hooks/useVaultName";
import type { SyncPage } from "../screens/Settings/settings-search";
import { useSyncPages, useSyncPageTitles } from "../screens/Settings/sync/sync-pages";

/**
 * The app's header: the vault's ring and name (its switcher), or a screen's own title beside the
 * ring (Settings), then pop-out, generator, lock and settings. `withBack` off where a back button
 * would lead nowhere new: over the list in two-pane mode.
 */
export function AppHeader({ withBack = true }: { withBack?: boolean }) {
	const navigate = useNavigate();
	const { lock } = useVault();
	const { popOut, canPopOut } = usePopOut();
	const { shell } = usePlatform();
	const { t } = useLingui();
	const chrome = useCaptionChrome();
	const integrated = !withBack && chrome !== "none";

	// The open vault's colour on the ring; its name, beside it, is the vault switcher.
	const { activeId, vaults } = useVaultRegistry();
	const active = vaults.find((v) => v.id === activeId);
	const hasVault = active !== undefined;
	const vaultColor = parseVaultColor(active?.color);

	const routeBack = useRouteBack();
	const router = useRouter();
	const path = useMatches().at(-1)?.fullPath;
	// A page of the Sync tab is named in the header, and back returns to the tab's list: through
	// history when the list opened it, else straight there (a pop-out window booted onto the page).
	const { page } = useSearch({ strict: false }) as { page?: SyncPage };
	const syncPages = useSyncPages();
	const pageTitles = useSyncPageTitles();
	const syncPage = path === "/settings" && page && syncPages.has(page) ? page : undefined;
	const title = path === "/settings" ? (syncPage ? pageTitles[syncPage] : t`Settings`) : null;
	const onBack = syncPage
		? () => {
				if (router.history.canGoBack()) router.history.back();
				else void navigate({ to: "/settings", search: { tab: "sync" }, replace: true });
			}
		: routeBack;

	const brand = (
		<div className="flex flex-1 items-center gap-1 min-w-[min(100%,9rem)]">
			{withBack && onBack && <BackButton onClick={onBack} />}
			<Button
				variant="link"
				size="none"
				onClick={() => navigate({ to: "/vault" })}
				className="flex shrink-0 items-center -my-1 rounded-full active:scale-[0.96]"
				aria-label={t`Go to vault`}
				data-vault-color={vaultColor}
			>
				{/* The ring as tall as the vault's name beside it (the image pads it by a fifth), in
				    the vault's tint. */}
				<BrambleGlyph className="size-[40px] shrink-0 text-tint-ink" />
			</Button>
			{/* A screen with a name of its own (Settings) shows it beside the ring, which still
			    says whose it is; the vault list shows the vault's name, as its switcher. */}
			{title ? (
				<h1 className="font-heading text-xl min-w-0 truncate">{title}</h1>
			) : (
				<>
					<h1 className={hasVault ? "sr-only" : "font-heading text-xl"}>{shell.appName}</h1>
					{hasVault && <VaultSwitcher />}
				</>
			)}
		</div>
	);

	const actions = (
		<div className="ms-auto flex items-center gap-0.5 shrink-0">
			{canPopOut && (
				<Button
					variant="ghost"
					size="none"
					className="p-[7px] pointer-coarse:p-2.5"
					onClick={popOut}
					aria-label={t`Open in window`}
					title={t`Open in window`}
				>
					<ExternalLink className="w-4 h-4" />
				</Button>
			)}
			<Button
				variant="ghost"
				size="none"
				className="p-[7px] pointer-coarse:p-2.5"
				onClick={() => navigate({ to: "/generator" })}
				aria-label={t`Generator`}
				title={t`Generator`}
			>
				<Dices className="w-4 h-4" />
			</Button>
			<Button
				variant="ghost"
				size="none"
				className="p-[7px] pointer-coarse:p-2.5"
				onClick={() => {
					void lock();
				}}
				aria-label={t`Lock vault`}
				title={t`Lock vault`}
			>
				<Lock className="w-4 h-4" />
			</Button>
			<Button
				variant="ghost"
				size="none"
				className="p-[7px] pointer-coarse:p-2.5"
				onClick={() => navigate({ to: "/settings" })}
				aria-label={t`Settings`}
				title={t`Settings`}
			>
				<SettingsIcon className="w-4 h-4" />
			</Button>
		</div>
	);

	if (integrated && chrome === "macos") {
		return (
			<header className="shrink-0 bg-background z-40">
				<div className="flex h-[38px] items-center gap-0.5 pl-[78px] pr-3" data-tauri-drag-region>
					<div className="h-full min-w-0 flex-1" data-tauri-drag-region />
					{actions}
				</div>
				<div className="px-3 pt-0.5 pb-1">{brand}</div>
			</header>
		);
	}

	const dragRegion = integrated ? true : undefined;
	return (
		<header className="shrink-0 bg-background z-40" data-tauri-drag-region={dragRegion}>
			<div className="max-w-5xl mx-auto px-3 pt-2.5 pb-1" data-tauri-drag-region={dragRegion}>
				{/* The vault's name keeps 9rem, which grows with the text: with less, the buttons
				    take a row of their own. */}
				<div
					className="flex flex-wrap items-center justify-between gap-x-2 gap-y-2"
					data-tauri-drag-region={dragRegion}
				>
					{brand}
					{actions}
				</div>
			</div>
		</header>
	);
}

/** App chrome (the header) wrapping the routed Outlet. */
export function AppLayout() {
	useVaultIdentitySync();
	useOldFormBackupCreds();
	const twoPane = useTwoPane();
	const path = useMatches().at(-1)?.fullPath ?? "";
	// An entry's screens draw their own header: back, its tile and name and Edit when viewing;
	// Cancel, the title and Save when editing or creating. In two panes the vault's screens have
	// the header over the list instead (VaultLayout).
	const ownHeader =
		path === "/vault/$entryId" || path === "/vault/$entryId/edit" || path === "/vault/new/$type";
	const showHeader = twoPane ? !path.startsWith("/vault") : !ownHeader;

	return (
		<div className="h-screen flex flex-col bg-background">
			{showHeader && <AppHeader />}
			<CardSlotProvider>
				<Outlet />
			</CardSlotProvider>
			<PasskeySavedToast />
		</div>
	);
}
