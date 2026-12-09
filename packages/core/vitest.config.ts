import { defineConfig } from "vitest/config";
import { linguiMacroPlugin } from "../../scripts/vite-lingui.mjs";

// Tests transitively import components that use Lingui macros; transform them the
// same way the platform builds do (shared helper).
export default defineConfig({
	plugins: [linguiMacroPlugin()],
	// Vitest blanks CSS imports. Bramble's tokens are read as text by the contrast and no-px-text
	// tests, so these files keep their content.
	test: { css: { include: [/src\/styles\/theme\.css/, /packages\/theme\/theme\.css/] } },
});
