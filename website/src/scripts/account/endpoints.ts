// Where the account page sends its calls. PUBLIC_BILLING_URL and PUBLIC_MAILBOX_URL point a local
// run at Workers under `wrangler dev`. Otherwise `astro dev`, however it was started, and a build
// with `--mode sandbox` use the sandbox Workers, so nothing run locally can open, charge or refund
// a real account; the deployed site uses the real ones. A module of its own, not consts.ts, which
// every page's script imports.

import { HOSTED_MAILBOX_URL, SANDBOX_MAILBOX_URL } from "@vault/core/src/sync/mailbox/protocol.ts";

const sandbox = import.meta.env.DEV || import.meta.env.MODE === "sandbox";

export const BILLING_URL =
	import.meta.env.PUBLIC_BILLING_URL ||
	(sandbox ? "https://billing-sandbox.bramble.sh" : "https://billing.bramble.sh");
export const MAILBOX_URL =
	import.meta.env.PUBLIC_MAILBOX_URL || (sandbox ? SANDBOX_MAILBOX_URL : HOSTED_MAILBOX_URL);
