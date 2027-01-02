// bramble.sh runs only its own scripts: each built page carries a policy (Astro's `security.csp`)
// that names the scripts its templates put there, so one that arrives in a page's text, a blog post
// or a help article, does nothing. Both halves of the site use this from their astro.config.mjs.
//
// In the page rather than a header, as the hashes come from the build. What a page can't set for
// itself (framing) stays in the headers. Astro leaves the policy out of `astro dev`.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Astro's `security.csp`. Styles stay open: highlighted code is coloured by style attributes. */
export const SCRIPT_POLICY = {
	directives: ["base-uri 'none'", "object-src 'none'"] as ["base-uri 'none'", "object-src 'none'"],
	scriptDirective: { resources: ["'self'"] },
	styleDirective: { resources: ["'self'", "'unsafe-inline'"] },
};

const decode = (s: string) => s.replace(/&#0?39;|&apos;/g, "'").replace(/&quot;|&#34;/g, '"');
const attr = (tag: string, name: string) =>
	tag
		.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"))
		?.slice(1)
		.find((v) => v !== undefined);

function allowsFile(src: string, sources: string[]): boolean {
	const own = "https://bramble.sh";
	const url = new URL(src, own);
	if (url.origin === own) return sources.includes("'self'");
	return sources.some((s) =>
		s.startsWith("https://*.")
			? url.protocol === "https:" && url.hostname.endsWith(s.slice("https://*".length))
			: s === url.origin,
	);
}

/** The scripts in a built page that its own policy stops, each as its tag. */
export function refusedScripts(html: string): string[] {
	const meta = html.match(/<meta\s[^>]*http-equiv="content-security-policy"[^>]*>/i);
	const policy = decode(attr(meta?.[0] ?? "", "content") ?? "");
	const sources = policy
		.match(/(?:^|;)\s*script-src ([^;]*)/)?.[1]
		?.trim()
		.split(/\s+/);
	if (!meta || !sources || sources.includes("'unsafe-inline'")) return ["no script policy"];

	const refused: string[] = [];
	// A policy covers what comes after it.
	const covered = html.slice((meta.index ?? 0) + meta[0].length);
	// Each script with its code, or any other tag. A browser ends a script at "</script" and a space,
	// a slash or ">", whatever follows up to the ">".
	const tags =
		/(<script\b(?:"[^"]*"|'[^']*'|[^>"'])*>)([\s\S]*?)<\/script(?:[\s/][^>]*)?>|<[a-z](?:"[^"]*"|'[^']*'|[^>"'])*>/gi;
	for (const [whole, tag, code = ""] of covered.matchAll(tags)) {
		if (tag === undefined) {
			if (attr(whole, "on[a-z]+") !== undefined) refused.push(whole);
			continue;
		}
		const type = attr(tag, "type") ?? "module";
		const src = attr(tag, "src");
		const runs = /^(?:module|text\/javascript|importmap|speculationrules|)$/i.test(type);
		const allowed =
			src === undefined
				? sources.includes(`'sha256-${createHash("sha256").update(code).digest("base64")}'`)
				: allowsFile(decode(src), sources);
		if (runs && !allowed) refused.push(whole);
	}
	return refused;
}

/** Fails a build with a script its page's policy would stop, which `astro dev` doesn't show. */
export const checkScripts = {
	name: "check-scripts",
	hooks: {
		"astro:build:done": ({ dir }: { dir: URL }) => {
			const root = fileURLToPath(dir);
			const problems = readdirSync(root, { recursive: true, encoding: "utf8" })
				.filter((file) => file.endsWith(".html"))
				.flatMap((file) =>
					refusedScripts(readFileSync(join(root, file), "utf8")).map(
						(script) => `${file}: ${script.slice(0, 200)}`,
					),
				);
			if (problems.length)
				throw new Error(
					`The site's script policy (packages/site/src/script-policy.ts) stops:\n${problems.join("\n")}`,
				);
		},
	},
};
