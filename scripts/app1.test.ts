import assert from "node:assert/strict";
import { test } from "node:test";
import { putTarget } from "./app1.ts";

test("a file goes into its folder on app1, never to its own name", () => {
	assert.equal(putTarget("/tmp/public/keys.asc", "keys.asc"), "./");
	assert.equal(putTarget("/tmp/repodata/repomd.xml", "rpm/repodata/repomd.xml"), "rpm/repodata/");
	assert.equal(putTarget("/tmp/rpm/bramble.repo", "rpm/bramble.repo"), "rpm/");
});

test("a file that would change its name is refused", () => {
	assert.throws(() => putTarget("/tmp/public/keys.asc", "keyring.asc"), /must keep its name/);
});
