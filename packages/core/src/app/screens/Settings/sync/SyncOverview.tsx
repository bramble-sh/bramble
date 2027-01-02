import { i18n } from "@lingui/core";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { ChevronRight, Mail, Monitor, MonitorSmartphone } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { usePlatform } from "../../../../context/PlatformContext";
import { usePrefs } from "../../../../hooks/usePrefs";
import { useVault } from "../../../../hooks/useVault";
import { useVaultRegistry } from "../../../../hooks/useVaultRegistry";
import { shownName } from "../../../../sync/admission-store";
import { formatAgo } from "../../../../util/format-date";
import { Puzzle } from "../../../components/icons/Puzzle";
import { cn } from "../../../components/ui/utils";
import { useAccountFor, useMailboxStatus } from "../../../hooks/useMailboxStatus";
import { useSyncSummary } from "../../../hooks/useSyncSummary";
import { useWaitingDevice } from "../../../hooks/useWaitingDevice";
import { EXPIRY_NOTICE_DAYS, paidDate } from "../../../mailbox-expiry";
import type { SyncPage } from "../settings-search";
import { MailboxStatusText } from "./mailbox-status";
import { useOpenSyncPage, useSyncPages, useSyncPageTitles } from "./sync-pages";

const DAY_MS = 86_400_000;

/** How a part is doing: fine (a green dot), off, or asking for something (in the warning colour). */
type Tone = "ok" | "off" | "attention";
interface Status {
	tone: Tone;
	text: ReactNode;
}

/**
 * The Sync tab: one row per way this vault syncs (its devices, the mailbox, the desktop app or the
 * browsers), each with a line saying how it is doing. Its settings are a page of their own, one
 * tap in, so nothing here has to be read before it is needed. See docs/private/design-refresh.md.
 */
export function SyncOverview() {
	const pages = useSyncPages();
	const titles = useSyncPageTitles();
	const open = useOpenSyncPage();
	const devices = useDevicesStatus();
	const mailbox = useMailboxRowStatus(pages.has("mailbox"));
	const desktop = useDesktopRowStatus();
	const browsers = useBrowsersRowStatus();
	const rows: { page: SyncPage; icon: ReactNode; status: Status | null }[] = [
		{ page: "devices", icon: <MonitorSmartphone className="w-4 h-4" />, status: devices },
		{ page: "mailbox", icon: <Mail className="w-4 h-4" />, status: mailbox },
		{ page: "desktop", icon: <Monitor className="w-4 h-4" />, status: desktop },
		{ page: "browsers", icon: <Puzzle className="w-4 h-4" />, status: browsers },
	];
	return (
		<ul className="mt-2">
			{rows
				.filter((row) => pages.has(row.page))
				.map((row) => (
					<li key={row.page} className="border-b border-border last:border-b-0">
						<button
							type="button"
							onClick={() => open(row.page)}
							className="flex w-full items-center gap-3 py-3 text-start rounded-lg focus-visible:-outline-offset-2"
						>
							<span
								aria-hidden
								className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-muted text-foreground"
							>
								{row.icon}
							</span>
							<span className="min-w-0 flex-1">
								<span className="block text-sm font-medium">{titles[row.page]}</span>
								{row.status && <StatusLine status={row.status} />}
							</span>
							<ChevronRight aria-hidden className="w-4 h-4 shrink-0 text-muted-foreground" />
						</button>
					</li>
				))}
		</ul>
	);
}

function StatusLine({ status }: { status: Status }) {
	return (
		<span
			className={cn(
				"flex items-center gap-1.5 text-xs",
				status.tone === "attention" ? "text-warning" : "text-muted-foreground",
			)}
		>
			{status.tone !== "off" && (
				<span
					aria-hidden
					className={cn(
						"size-1.5 shrink-0 rounded-full",
						status.tone === "ok" ? "bg-success" : "bg-warning",
					)}
				/>
			)}
			<span className="min-w-0">{status.text}</span>
		</span>
	);
}

/** Devices: a device waiting to be let in comes first, then how many sync and when they last did. */
function useDevicesStatus(): Status | null {
	const { t } = useLingui();
	const { hasPasswordSlot } = useVault();
	const summary = useSyncSummary();
	const waiting = useWaitingDevice();
	// As the vault list's card: this device unproven only matters where there is a password to prove it.
	if (waiting && !("self" in waiting)) {
		const label = shownName(waiting.device) || t`A device`;
		return { tone: "attention", text: t`${label} wants to sync` };
	}
	if (waiting && hasPasswordSlot) {
		return { tone: "attention", text: <Trans>Needs your master password</Trans> };
	}
	if (!summary) return null;
	if (summary.kind === "local") return { tone: "off", text: <Trans>Only this device</Trans> };
	// The mailbox may keep the vault in sync all the same; it has a row of its own.
	if (summary.kind === "stopped" || summary.directStopped) {
		return { tone: "attention", text: <Trans>Not syncing</Trans> };
	}
	const count = summary.devices;
	const ago = summary.at !== undefined ? formatAgo(summary.at) : null;
	return {
		tone: "ok",
		text: (
			<>
				{count !== undefined && <Plural value={count} one="# device" other="# devices" />}
				{count !== undefined && ago && " · "}
				{ago && <Trans>synced {ago}</Trans>}
				{count === undefined && !ago && <Trans>On</Trans>}
			</>
		),
	};
}

/** The mailbox: off, a problem it has, or on with the hosted account's paid time. */
function useMailboxRowStatus(shown: boolean): Status | null {
	const { prefs } = usePrefs();
	const { activeId } = useVaultRegistry();
	const record = useMailboxStatus(shown ? activeId : null);
	const account = useAccountFor(record?.account, prefs.mailboxAccount);
	if (!shown) return null;
	const config = prefs.mailbox;
	if (!config) return { tone: "off", text: <Trans>Off</Trans> };
	if (prefs.mailboxOff) return { tone: "off", text: <Trans>Off on this device</Trans> };
	if (record && record.status !== "synced" && record.status !== "waiting") {
		return { tone: "attention", text: <MailboxStatusText record={record} /> };
	}
	if (config.kind === "hosted" && account && !("unknown" in account)) {
		const locale = i18n.locale || "en";
		const left = account.paidThrough - Date.now();
		if (account.frozen) {
			return { tone: "attention", text: <Trans>Posting is paused for this account</Trans> };
		}
		if (account.paidThrough === 0) {
			return { tone: "attention", text: <Trans>Not active yet</Trans> };
		}
		if (left <= 0) {
			const date = paidDate(account.paidThrough, locale);
			return { tone: "attention", text: <Trans>Ended {date}</Trans> };
		}
		if (left <= EXPIRY_NOTICE_DAYS * DAY_MS) {
			const days = Math.max(1, Math.ceil(left / DAY_MS));
			return {
				tone: "attention",
				text: <Plural value={days} one="Ends in # day" other="Ends in # days" />,
			};
		}
		const date = paidDate(account.paidThrough, locale);
		return { tone: "ok", text: <Trans>On · until {date}</Trans> };
	}
	return { tone: "ok", text: <Trans>On</Trans> };
}

/** The desktop app (the extension's link to it): linked, not, or linked without the permission. */
function useDesktopRowStatus(): Status | null {
	const { desktopLink } = usePlatform();
	const [state, setState] = useState<"linked" | "unlinked" | "permission" | null>(null);
	useEffect(() => {
		if (!desktopLink) return;
		let live = true;
		void desktopLink
			.status()
			.then((s) => {
				if (live)
					setState(!s.paired ? "unlinked" : s.permitted === false ? "permission" : "linked");
			})
			.catch(() => live && setState("unlinked"));
		return () => {
			live = false;
		};
	}, [desktopLink]);
	if (!desktopLink || state === null) return null;
	if (state === "permission") return { tone: "attention", text: <Trans>Permission needed</Trans> };
	if (state === "linked") return { tone: "ok", text: <Trans>Linked</Trans> };
	return { tone: "off", text: <Trans>Not linked</Trans> };
}

/** The browsers (the desktop app's links to the extension): how many are connected. */
function useBrowsersRowStatus(): Status | null {
	const { pairing } = usePlatform();
	const [count, setCount] = useState<number | null>(null);
	useEffect(() => {
		if (!pairing) return;
		let live = true;
		void pairing
			.list()
			.then((list) => live && setCount(list.length))
			.catch(() => live && setCount(null));
		return () => {
			live = false;
		};
	}, [pairing]);
	if (!pairing || count === null) return null;
	if (count === 0) return { tone: "off", text: <Trans>Not connected</Trans> };
	return { tone: "ok", text: <Plural value={count} one="# browser" other="# browsers" /> };
}
