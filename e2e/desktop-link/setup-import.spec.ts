import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DESKTOP_PW, desk, expect, test } from "./fixtures";
import { desktopUseLocalRelay } from "./steps";

// Setup's "Restore or import" in the desktop app: the shared screen the extension's
// e2e/extension/setup-import.spec.ts drives, here over the desktop's own crypto, storage and
// attachment store. A Proton Pass export with six vaults sets up a vault for each one kept, under
// one master password and one emergency code, with each file on its entry.

const dir = path.dirname(fileURLToPath(import.meta.url));
const EXPORT = path.resolve(
	dir,
	"../../clients/extension/src/fixtures/imports/protonpass-vaults.zip",
);
// Three more vaults are not what link.spec.ts expects to find.
test.use({ ownApp: "setup-import" });

test("an export's vaults each become a vault in the desktop app, files included", async ({
	desktop: _,
}) => {
	test.skip(process.platform !== "darwin", "macOS only");
	const bytes = readFileSync(EXPORT).toString("base64");
	// From the vault picker, as adding a vault starts; the card's input opens the system panel, so
	// the file is set on it as a pick would set it.
	const listed = await desk<string>(`
		await front();
		await click(/^Lock (vault|all vaults)$/);
		const add = /^Add a vault$/;
		await waitFor(() => find(add) || find(/choose a different vault$/i));
		if (!find(add)) await click(/choose a different vault$/i);
		await click(add);
		await click(/^Restore or import/);
		const card = await waitFor(() =>
			[...document.querySelectorAll("label")].find((l) => l.querySelector("p")?.textContent === "Proton Pass"),
		).catch(missing("Proton Pass"));
		const input = card.querySelector('input[type="file"]');
		const picked = new DataTransfer();
		const bytes = Uint8Array.from(atob(${JSON.stringify(bytes)}), (c) => c.charCodeAt(0));
		picked.items.add(new File([bytes], "Proton Pass_export.zip"));
		input.files = picked.files;
		input.dispatchEvent(new Event("change", { bubbles: true }));
		const legend = await waitFor(() => [...document.querySelectorAll("legend")].find((l) => /This export has/.test(l.textContent)), 20000);
		return legend.textContent + " | " + [...legend.parentElement.querySelectorAll("label")].map((l) => l.textContent).join(", ");
	`);
	expect(listed).toBe(
		"This export has 4 vaults. Each one you keep becomes a vault of its own. | Personal1 item, Work1 item, 家族1 item, Personal2 items",
	);

	const code = await desk<string>(`
		const work = [...document.querySelectorAll("fieldset label")].find((l) => l.textContent.startsWith("Work"));
		work.click();
		await waitFor(() => /All 3 vaults get the master password/.test(text()));
		await fillPasswords(${JSON.stringify(DESKTOP_PW)});
		await click(/^Create vault$/);
		await waitFor(() => /This code opens all 3 vaults you just made\\./.test(text()), 30000);
		return document.querySelector("code").textContent.trim();
	`);
	expect(code).not.toBe("");

	const finished = await desk<string>(`
		await click(/I've saved it/);
		await waitFor(() => /Vaults ready/.test(text()));
		const lines = [...document.querySelectorAll("li")].map((li) => li.textContent).join(" | ");
		await click(/^Done$/);
		await waitFor(() => find(/^Add New$/));
		return lines;
	`);
	expect(finished).toBe("Personal: 1 item | 家族: 1 item | Personal: 2 items");
	await desktopUseLocalRelay();

	// The last one made is open: the second Personal, its own sample.pdf on Forum.
	const open = await desk<{ entries: boolean; test: boolean; file: boolean }>(`
		await front();
		await click(/^Go to vault$/);
		await waitFor(() => /Library/.test(text()));
		const entries = /Forum/.test(text()) && /Library/.test(text());
		const test = /\\bTest\\b/.test(text());
		// A row reads its initials first: "FO Forum".
		await click(/^(FO)?s*Forum/);
		const file = await waitFor(() => /sample\\.pdf/.test(text())).then(() => true, () => false);
		return { entries, test, file };
	`);
	expect(open).toEqual({ entries: true, test: false, file: true });

	// Work was never made; 家族 is on the picker by its own name.
	const picker = await desk<string[]>(`
		await click(/^Lock (vault|all vaults)$/);
		await waitFor(() => find(/choose a different vault$/i) || find(/Choose a vault/i, "h1,h2"));
		if (find(/choose a different vault$/i)) await click(/choose a different vault$/i);
		await waitFor(() => find(/家族/));
		return [...document.querySelectorAll("button")].map((b) => b.textContent.trim()).filter((t) => /Personal|Work|家族/.test(t));
	`);
	// Each reads its initials first, then its name and how it syncs. A repeated run adds its own
	// vaults beside the last run's, so these count at least, and Work never.
	const named = (name: string) =>
		picker.filter((t) => new RegExp(`^\\S{1,2}\\s*${name}`).test(t)).length;
	expect(named("Personal"), picker.join(" | ")).toBeGreaterThanOrEqual(2);
	expect(named("家族"), picker.join(" | ")).toBeGreaterThanOrEqual(1);
	expect(named("Work"), picker.join(" | ")).toBe(0);

	// 家族 opens with the one code, under the desktop's own crypto.
	const family = await desk<string>(`
		// This run's 家族 is the newest, last on the picker.
		[...document.querySelectorAll("button")].filter((b) => /家族/.test(b.textContent)).pop().click();
		await click(/^Unlock with emergency code$/);
		await fillLabel(/^Emergency code/, ${JSON.stringify(code)});
		// The master password's form has an Unlock too: this one is the code's own.
		const field = find(/^Emergency code/, "label").control;
		[...field.closest("form").querySelectorAll("button")].find((b) => /^Unlock$/.test(b.textContent.trim())).click();
		await click(/^Go to vault$/, "button");
		await waitFor(() => /Kenji's school portal/.test(text()), 20000);
		return "opened";
	`);
	expect(family).toBe("opened");
});
