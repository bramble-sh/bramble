/** Opens every GitHub release page. */
export const SUPPORT_BANNER = `Bramble is a free and open source project that puts your most sensitive data in your own hands. Please consider donating to this project to support the developer and fund security audits. ❤️

**[→ ko-fi.com/bramble_sh](https://ko-fi.com/bramble_sh)**

-----`;

/** The body without the banner, matched loosely so a hand-edited one still comes off. */
export function stripSupportBanner(body: string): string {
	const rule = /^\s*-{3,}\s*$/m.exec(body);
	if (!rule || !body.slice(0, rule.index).includes("ko-fi.com")) return body;
	return body.slice(rule.index + rule[0].length).replace(/^\s+/, "");
}
