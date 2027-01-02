import assert from "node:assert/strict";
import { test } from "node:test";
import { matchFullStop } from "./i18n/ollama.mjs";

test("a title with no full stop gets none in translation", () => {
	assert.equal(
		matchFullStop("This code has expired", "Dieser Code ist abgelaufen."),
		"Dieser Code ist abgelaufen",
	);
	assert.equal(matchFullStop("Press Link", "请点击“关联”。"), "请点击“关联”");
});

test("a sentence keeps its full stop, and an ellipsis stays", () => {
	assert.equal(matchFullStop("Try again.", "Erneut versuchen."), "Erneut versuchen.");
	assert.equal(matchFullStop("Opening", "Wird geöffnet..."), "Wird geöffnet...");
});
