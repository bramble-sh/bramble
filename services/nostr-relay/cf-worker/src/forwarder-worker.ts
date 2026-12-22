// The forwarder's entry (wrangler.forwarder.jsonc). The relay's Durable Object classes stay
// exported, unbound, so the switch deletes nothing and switching back is a deploy.
import { type ForwarderEnv, forwarded } from "./forwarder";

export { IceGuard } from "./ice-guard";
export { Relay } from "./index";

export default {
	fetch(request: Request, env: ForwarderEnv): Promise<Response> {
		return fetch(forwarded(request, env));
	},
};
