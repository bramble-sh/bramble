// node --test scripts/message-syntax.test.ts

import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { cutShort, messageError } from "./i18n/message-syntax.mjs";
import { placeholders } from "./i18n/ollama.mjs";

describe("messageError", () => {
	it("passes a message Lingui compiles and names what's wrong with one it can't", () => {
		assert.equal(messageError("{n, plural, one {# entry} other {# entries}}"), null);
		assert.ok(messageError("{n, plural, one {{#} entry} other {# entries}}"));
	});

	// release.ts loads it through the translation code, in release jobs that install nothing: on
	// 2026-12-20 a load that needed node_modules stopped the first CLI release in its bump job.
	it("loads where no packages are installed, and says so only when a message is checked", async () => {
		const dir = mkdtempSync(join(tmpdir(), "message-syntax-test-"));
		try {
			const copy = join(dir, "scripts/i18n/message-syntax.mjs");
			mkdirSync(join(dir, "scripts/i18n"), { recursive: true });
			copyFileSync(new URL("./i18n/message-syntax.mjs", import.meta.url), copy);
			const loaded = await import(pathToFileURL(copy).href);
			assert.throws(() => loaded.messageError("x"), /node_modules/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

it("takes a plural's one-word branch as text, not as a placeholder", () => {
	const src = "{count, plural, one {Delete it} other {Delete them}}";
	assert.equal(
		placeholders("{count, plural, one {Supprimer} other {Supprimer}}"),
		placeholders(src),
	);
	assert.equal(placeholders("{count, plural, =1{Uno} other{Altri}}"), "");
	assert.equal(placeholders("Remove {label} from { app }"), "{ app },{label}");
	assert.equal(placeholders("{n, plural, one {of {name}} other {of {name}}}"), "{name}");
	assert.equal(
		placeholders("<1>open</1><2/> <0>{0}</0>"),
		placeholders("<0>{0}</0>, <1>a</1><2/>"),
	);
	assert.notEqual(placeholders("{0} items"), placeholders("<0>{0}</0> items"));
});

describe("cutShort", () => {
	it("names a translation that stops at a quotation mark it opened", () => {
		const src = 'Pick one under "Your storage".';
		for (const cut of [
			'Elija uno en \\"',
			'Choisissez dans "',
			"Wählen Sie unter „",
			"Выберите в «",
			"在“",
		])
			assert.equal(cutShort(src, cut), true, cut);
	});

	it("passes one that quotes whole words, or ends in a closing mark", () => {
		const src = 'Pick one under "Your storage".';
		for (const whole of [
			"Elija uno en «Su almacenamiento».",
			'Scelga in "Il suo spazio".',
			"Wählen Sie unter „Eigener Speicher“",
			"Choisissez dans « Votre stockage »",
			"在“您的存储”中选择",
		])
			assert.equal(cutShort(src, whole), false, whole);
		// A quotation mark that isn't one: inches here, an abbreviation in Hebrew.
		assert.equal(cutShort('A 5" screen', 'Una pantalla de 5"'), false);
		assert.equal(cutShort("Email alias", 'כינוי דוא"ל'), false);
	});
});
