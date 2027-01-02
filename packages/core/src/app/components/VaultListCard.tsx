import type { SlotChange } from "../../vault/two-factor";
import type { AppUpdateNotice } from "../hooks/useAppUpdate";
import { useCardSlot } from "../hooks/useCardSlot";
import type { MailboxExpiry } from "../hooks/useMailboxExpiry";
import type { ReviewNudge } from "../hooks/useReviewNudge";
import type { SupportAsk } from "../hooks/useSupportAsk";
import type { WhatsNewNotice } from "../hooks/useWhatsNew";
import { DefaultManagerCard } from "./DefaultManagerCard";
import { MailboxExpiryCard } from "./MailboxExpiryCard";
import { ReviewNudgeCard } from "./ReviewNudgeCard";
import { SupportCard } from "./SupportCard";
import { UpdateCard } from "./UpdateCard";
import { OlderFileCard, RestoredCopyCard, SlotChangesCard } from "./VaultFileCards";
import { WaitingDeviceCard, type WaitingDeviceNotice } from "./WaitingDeviceCard";
import { WhatsNewCard } from "./WhatsNewCard";

export interface VaultListCards {
	/** The open vault's file is older than the last one saved here, so saves are refused. */
	olderFile?: { onLock(): void } | null;
	/** A damaged vault file was replaced by the copy saved before it. */
	restoredCopy?: { onClose(): void } | null;
	/** Unlock methods an unlock changed on its own. */
	slotChanges?: { changes: SlotChange[]; onClose(): void } | null;
	appUpdate: AppUpdateNotice | null;
	whatsNew: WhatsNewNotice | null | undefined;
	mailboxExpiry: MailboxExpiry | null;
	supportAsk: SupportAsk | null;
	reviewNudge: ReviewNudge | null;
	defaultManager: { onAccept(): void; onDismiss(): void } | null;
	/** A device waiting to sync with this one: opens Settings, where it is let in or removed. */
	waitingDevice: WaitingDeviceNotice | null;
}

/**
 * The card under the vault list: the first that applies, and none for the rest of an open once
 * one is closed or acted on. The update comes first, as it may carry a security fix, then a device
 * waiting to sync with this one, and the
 * notes on this version wait for the next. The mailbox's paid time running out comes next: once
 * it has ended that card can't be closed, so it holds back the rest until it is acted on. The
 * donation card (docs/support-ask.md) comes once every 90 days, so it goes ahead of the cards that
 * wait to be acted on, which could otherwise hold it back for good. See docs/whats-new.md.
 *
 * Ahead of them all, the vault's own file: one older than the last saved here shows even after a
 * card was closed, as nothing is saved until it is dealt with; then a damaged one that was replaced, then its unlock methods.
 */
export function VaultListCard({ cards }: { cards: VaultListCards }) {
	const slot = useCardSlot();
	if (cards.olderFile) return <OlderFileCard onLock={cards.olderFile.onLock} />;
	if (slot.closed) return null;
	const closing =
		<A extends unknown[]>(fn: (...args: A) => void) =>
		(...args: A) => {
			fn(...args);
			slot.close();
		};
	const { appUpdate, whatsNew, mailboxExpiry, supportAsk, reviewNudge, defaultManager } = cards;
	const { waitingDevice, restoredCopy, slotChanges } = cards;
	if (restoredCopy) return <RestoredCopyCard onClose={closing(restoredCopy.onClose)} />;
	if (slotChanges)
		return <SlotChangesCard changes={slotChanges.changes} onClose={closing(slotChanges.onClose)} />;
	if (appUpdate)
		return <UpdateCard update={{ ...appUpdate, onDismiss: closing(appUpdate.onDismiss) }} />;
	// Ahead of the rest: a device is held back from syncing until this one can check it.
	if (waitingDevice)
		return (
			<WaitingDeviceCard
				notice={{
					...waitingDevice,
					onOpen: closing(waitingDevice.onOpen),
					onClose: closing(waitingDevice.onClose),
				}}
			/>
		);
	if (whatsNew)
		return <WhatsNewCard notice={{ ...whatsNew, onClose: closing(whatsNew.onClose) }} />;
	if (mailboxExpiry)
		return (
			<MailboxExpiryCard
				expiry={{
					...mailboxExpiry,
					onClose: mailboxExpiry.onClose && closing(mailboxExpiry.onClose),
					onStop: async () => {
						await mailboxExpiry.onStop();
						slot.close();
					},
				}}
				onBuy={slot.close}
			/>
		);
	if (supportAsk)
		return (
			<SupportCard
				ask={{
					...supportAsk,
					onDonate: closing(supportAsk.onDonate),
					onDismiss: closing(supportAsk.onDismiss),
				}}
			/>
		);
	if (reviewNudge)
		return (
			<ReviewNudgeCard
				nudge={{
					...reviewNudge,
					onRated: closing(reviewNudge.onRated),
					onDismiss: closing(reviewNudge.onDismiss),
				}}
			/>
		);
	if (defaultManager)
		return (
			<DefaultManagerCard
				onAccept={closing(defaultManager.onAccept)}
				onDismiss={closing(defaultManager.onDismiss)}
			/>
		);
	return null;
}
