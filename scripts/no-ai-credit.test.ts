import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const SCRIPT = join(import.meta.dirname, "no-ai-credit.sh");
const dir = mkdtempSync(join(tmpdir(), "no-ai-credit-"));
after(() => rmSync(dir, { recursive: true }));

const message = (text: string) => {
	const file = join(dir, "message");
	writeFileSync(file, text);
	return spawnSync("sh", [SCRIPT, "--message", file], { encoding: "utf8" }).status;
};

test("a message that credits Claude is refused", () => {
	assert.equal(message("fix: a\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\n"), 1);
	assert.equal(message("fix: a\n\nco-authored-by: someone <noreply@anthropic.com>\n"), 1);
	assert.equal(message("fix: a\n\nGenerated with [Claude Code](https://claude.com)\n"), 1);
});

test("people keep their credit, and Claude can be named", () => {
	assert.equal(message("fix: a\n\nCo-authored-by: Ama Owusu <ama@example.com>\n"), 0);
	assert.equal(message("docs: import from a Claude export\n"), 0);
});

test("commits are checked by range, each named", () => {
	const git = (...args: string[]) =>
		execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@example.com", ...args], {
			cwd: dir,
			encoding: "utf8",
		}).trim();
	const commit = (text: string) => {
		git("commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", text);
		return git("rev-parse", "HEAD");
	};
	const check = (...range: string[]) =>
		spawnSync("sh", [SCRIPT, "--commits", ...range], { cwd: dir, encoding: "utf8" });
	git("init", "-q");
	const bad = commit("one\n\nCo-Authored-By: Claude <noreply@anthropic.com>");
	const good = commit("two");
	const refused = check(good);
	assert.equal(refused.status, 1);
	assert.match(refused.stderr, new RegExp(bad.slice(0, 7)));
	assert.equal(check(good, "--not", bad).status, 0);
	assert.equal(check("no-such-commit").status, 1);
});
