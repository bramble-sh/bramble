import { useLingui } from "@lingui/react/macro";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useCan } from "../../../context/PlatformContext";
import { ScrollEdgeFades, useScrollEdges } from "../../components/ui/scroll-edges";
import { cn } from "../../components/ui/utils";
import { AboutSection } from "./components/AboutSection";
import { AliasSection } from "./components/AliasSection";
import { AppearanceSection } from "./components/AppearanceSection";
import { AttachmentsSection } from "./components/AttachmentsSection";
import { BackupSection } from "./components/BackupSection";
import { BackupTwoFactorSection } from "./components/BackupTwoFactorSection";
import { DataSection } from "./components/DataSection";
import { DeleteVaultSection } from "./components/DeleteVaultSection";
import { GeneralSection } from "./components/GeneralSection";
import { MiscSection } from "./components/MiscSection";
import { RotateSecretSection } from "./components/RotateSecretSection";
import { SecuritySection } from "./components/SecuritySection";
import { SshAgentSection } from "./components/SshAgentSection";
import { SupportSection } from "./components/SupportSection";
import { UpdatesSection } from "./components/UpdatesSection";
import type { SettingsTab } from "./settings-search";
import { SyncOverview } from "./sync/SyncOverview";
import { SyncPageView } from "./sync/SyncPageView";
import { useSyncPages } from "./sync/sync-pages";

export function Settings() {
	const { t } = useLingui();
	const canCloudBackup = useCan("cloudBackup");
	const { tab, page: requestedPage, highlight } = useSearch({ from: "/_app/settings" });
	const syncPages = useSyncPages();
	// A Sync page this platform doesn't have (a link from another one) shows the list instead.
	const page =
		tab === "sync" && requestedPage && syncPages.has(requestedPage) ? requestedPage : undefined;
	const navigate = useNavigate();
	// replace: switching tabs shouldn't stack history entries.
	const setTab = (id: SettingsTab) =>
		navigate({
			to: "/settings",
			search: (prev) => ({ ...prev, tab: id, page: undefined }),
			replace: true,
		});

	// Reveal hidden tabs with wheel scrolling and clickable edge hints.
	const tabStrip = useScrollEdges<HTMLElement>();

	const tabs: { id: SettingsTab; label: string }[] = [
		{ id: "general", label: t`General` },
		{ id: "security", label: t`Security` },
		{ id: "backups", label: t`Backups` },
		{ id: "aliases", label: t`Aliases` },
		{ id: "sync", label: t`Sync` },
		{ id: "about", label: t`About` },
	];

	return (
		<main
			className={cn("max-w-5xl mx-auto px-4 pt-1 pb-8", page && "flex min-h-full flex-col pb-4")}
		>
			{/* A Sync page is a step in: the header names it, and back returns to the list. */}
			<div className={cn("relative", page && "hidden")}>
				<nav
					ref={tabStrip.ref}
					// overflow-y-hidden + touch-pan-x: horizontal only, so a vertical drag scrolls the page (iOS).
					className="flex gap-5 overflow-x-auto overflow-y-hidden touch-pan-x border-b border-border [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
					aria-label={t`Settings sections`}
				>
					{tabs.map(({ id, label }) => (
						<button
							key={id}
							type="button"
							aria-current={tab === id}
							onClick={() => setTab(id)}
							className={cn(
								"relative shrink-0 pt-1 pb-2 text-sm font-medium whitespace-nowrap transition-colors focus-visible:-outline-offset-2",
								"after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:rounded-full",
								tab === id
									? "text-foreground [text-shadow:0_0_0.6px_currentColor] after:bg-foreground"
									: "text-muted-foreground hover:text-foreground",
							)}
						>
							{label}
						</button>
					))}
				</nav>
				<ScrollEdgeFades strip={tabStrip} />
			</div>

			{/* A Sync page can be one message, centred in the room there is. */}
			<div className={cn(page && "flex flex-1 flex-col")}>
				{tab === "general" && (
					<>
						<GeneralSection />
						{/* Renders itself away off the desktop. */}
						<SshAgentSection />
						<AppearanceSection />
						<DeleteVaultSection />
					</>
				)}
				{tab === "security" && (
					<>
						<SecuritySection />
						{/* Both render themselves away where they would be empty. */}
						<AttachmentsSection />
						<MiscSection />
						{/* Last, like Delete vault in General: destructive, occasionally necessary. */}
						<RotateSecretSection />
					</>
				)}
				{tab === "backups" && (
					<>
						{/* Renders itself away until it's released. */}
						<BackupTwoFactorSection />
						<DataSection />
						{canCloudBackup && <BackupSection />}
					</>
				)}
				{tab === "aliases" && <AliasSection />}
				{tab === "sync" &&
					(page ? (
						<SyncPageView page={page} showLog={highlight === "sync-log"} />
					) : (
						<SyncOverview />
					))}
				{tab === "about" && (
					<>
						<AboutSection />
						{/* Renders itself away on the extension. */}
						<UpdatesSection />
						<SupportSection />
					</>
				)}
			</div>
		</main>
	);
}
