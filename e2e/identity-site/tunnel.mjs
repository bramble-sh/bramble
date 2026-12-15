#!/usr/bin/env node
// Serves test pages to a phone over HTTPS, which AutoFill needs: serve.mjs on this Mac, then a
// Cloudflare quick tunnel to it (`brew install cloudflared`, no account). Prints the link to open.
//
//   pnpm run:example-site [folder]
//
// The folder defaults to the iOS AutoFill pages in e2e/ios/maestro/site. Anyone with the link can
// open the pages while this runs; Ctrl-C closes both. The link changes every time, and a new one can
// take a minute or two to resolve.

import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const folder = resolve(process.argv[2] ?? join(here, "../ios/maestro/site"));

const children = [];
const stop = (code = 0) => {
	for (const child of children) child.kill();
	process.exit(code);
};
process.on("SIGINT", () => stop());
process.on("SIGTERM", () => stop());

/** Runs `cmd` and resolves with the match of `pattern` in its output once `ready` has shown too. */
function startAndFind(cmd, args, pattern, ready = pattern) {
	return new Promise((done, fail) => {
		const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
		children.push(child);
		let found = false;
		let output = "";
		const read = (chunk) => {
			if (found) return;
			output += chunk;
			const match = output.match(pattern);
			if (match && ready.test(output)) {
				found = true;
				done(match);
			}
		};
		child.stdout.on("data", read);
		child.stderr.on("data", read);
		child.on("error", (e) => fail(e.code === "ENOENT" ? new Error(`${cmd} isn't installed`) : e));
		child.on("exit", (code) => {
			if (found) stop(code ?? 1);
			else fail(new Error(`${cmd} stopped (${code}) before it was ready`));
		});
	});
}

try {
	const [, port] = await startAndFind(
		process.execPath,
		[join(here, "serve.mjs"), "8771", folder],
		/at http:\/\/localhost:(\d+)\//,
	);
	const [url] = await startAndFind(
		"cloudflared",
		["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${port}`],
		/https:\/\/[a-z0-9-]+\.trycloudflare\.com/,
		// The link is printed before the tunnel is up; this follows it.
		/Registered tunnel connection/,
	);
	console.log(`\nServing ${folder}\nOpen on the phone: ${url}/\n(A new link can take a minute or two to work.) Ctrl-C to stop.\n`);
} catch (e) {
	console.error(e.message);
	stop(1);
}
