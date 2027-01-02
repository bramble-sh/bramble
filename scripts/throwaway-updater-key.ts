import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileEnv } from "./build-tree.ts";

/**
 * An updater key for one build. The bundler refuses to emit updater artifacts unsigned, so it gets
 * this one, which no installed app trusts; the real key signs afterwards (updater-sign.ts). Written
 * to a 0700 scratch dir and read straight back, because the generator has no stdout mode.
 */
export function throwawayUpdaterKey(root: string): string {
	const tmp = mkdtempSync(join(tmpdir(), "bramble-throwaway-key-"));
	try {
		const path = join(tmp, "throwaway.key");
		execFileSync(
			"pnpm",
			[
				"--filter",
				"@vault/platform-desktop",
				"exec",
				"tauri",
				"signer",
				"generate",
				"-w",
				path,
				"-p",
				"",
			],
			{ cwd: root, stdio: "ignore", env: compileEnv(root, process.env) },
		);
		return readFileSync(path, "utf8");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}
