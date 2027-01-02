// @ts-check
import mdx from "@astrojs/mdx";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "astro/config";
import { copyFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { checkScripts, SCRIPT_POLICY } from "../packages/site/src/script-policy.ts";

// The apps read their update manifests from updates/ on GitHub (updates/README.md). Installs from
// before that still ask bramble.sh, so the site serves copies at the old paths.
/** @type {import("astro").AstroIntegration} */
const updateManifests = {
	name: "update-manifests",
	hooks: {
		"astro:build:done": ({ dir }) => {
			for (const app of ["desktop", "android"]) {
				mkdirSync(fileURLToPath(new URL(`${app}/`, dir)), { recursive: true });
				copyFileSync(
					fileURLToPath(new URL(`../updates/${app}/latest.json`, import.meta.url)),
					fileURLToPath(new URL(`${app}/latest.json`, dir)),
				);
			}
		},
	},
};

// https://astro.build
export default defineConfig({
	site: "https://bramble.sh",
	// Emit flat files (/privacy.html, /support.html) rather than directories.
	// Cloudflare Pages serves these at the clean /privacy and /support paths (the
	// canonical URLs; see the page `path` props and Footer links) and redirects the
	// legacy .html URLs to them, so both keep working.
	// "_app", not "_astro": the router tells this half's files from the marketing half's by
	// folder (docs/website-split.md).
	build: { format: "file", assets: "_app" },
	// Astro 7's default ("jsx") drops the space where a line of text wraps onto a tag.
	compressHTML: true,
	integrations: [mdx(), updateManifests, checkScripts],
	security: { csp: SCRIPT_POLICY },
	markdown: {
		shikiConfig: { themes: { light: "github-light", dark: "github-dark" }, wrap: true },
	},
	vite: {
		plugins: [tailwindcss()],
	},
});
