import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { linguiMacroPlugin } from "../../scripts/vite-lingui.mjs";
import { cspPlugin } from "./scripts/vite-csp.mjs";

// Single-page app that mounts @core's App with the mobile (Capacitor) adapters.
// webDir for Capacitor is the build output (dist).
export default defineConfig({
	plugins: [linguiMacroPlugin(), react(), tailwindcss(), cspPlugin()],
	resolve: {
		alias: {
			"@core": resolve(import.meta.dirname, "../../packages/core/src"),
		},
	},
	build: {
		outDir: "dist",
		emptyOutDir: true,
	},
});
