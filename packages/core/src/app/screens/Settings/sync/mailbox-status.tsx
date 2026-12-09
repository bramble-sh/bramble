import { Trans } from "@lingui/react/macro";
import type { MailboxStatusRecord } from "../../../../sync/mailbox";
import { formatAgo } from "../../../../util/format-date";

/** What the mailbox's last round on this device says, in a line: the Sync list's row and the
 * Mailbox page share it. */
export function MailboxStatusText({ record }: { record: MailboxStatusRecord }) {
	switch (record.status) {
		case "synced":
			return <Trans>Synced {formatAgo(record.at)}</Trans>;
		case "waiting":
			return <Trans>Waiting for another device to add this one</Trans>;
		case "retry":
			return <Trans>Can't reach the mailbox; trying again soon</Trans>;
		case "collect_only":
			return <Trans>The mailbox only delivers right now</Trans>;
		case "quota_exceeded":
			return <Trans>The mailbox is full</Trans>;
		case "account_required":
			return <Trans>Add an account number to start the mailbox</Trans>;
		case "account_unknown":
			return <Trans>The mailbox doesn't recognize this account number</Trans>;
		case "token_required":
			return <Trans>The server didn't accept the access token</Trans>;
		case "https_required":
			return <Trans>This device needs an https:// address for the mailbox</Trans>;
		case "untrusted_certificate":
			return <Trans>This device doesn't trust the mailbox's certificate</Trans>;
		case "other_vault":
			return (
				<Trans>
					This device uses the mailbox for another vault. Turn it off there to use it here.
				</Trans>
			);
		case "off":
			return <Trans>Off on this device</Trans>;
	}
}
