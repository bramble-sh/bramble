// A self-hosted server's entitlement: every mailbox may post, its own bytes count against
// QUOTA_BYTES, and there are no accounts. The hosted one is in src/hosted/entitlement.ts.

import { eq } from "drizzle-orm";
import type { Db, Entitlement } from "./app.ts";
import { heldBytes } from "./quota.ts";
import { mailboxes } from "./schema.ts";

export function selfHostedEntitlement(db: Db, quotaBytes: number | null): Entitlement {
	return {
		canPost: async () => true,
		usage: async (mailboxId) => ({
			usedBytes: await heldBytes(db, eq(mailboxes.id, mailboxId)),
			quotaBytes,
		}),
		admit: async () => null,
	};
}
