// Setup's "Restore or import" in the iOS app, in a simulator: the shared screen
// e2e/extension/setup-import.spec.ts drives, here over the app's native storage, crypto and vault
// registry. A Proton Pass export with six vaults sets up a vault for each one kept, under one master
// password and one emergency code, and that code opens another of them. It makes three vaults; on an
// app with others it leaves them be.
//
// Same setup as sync-on-simulator.mjs: a Debug build, signed (DEVELOPMENT_TEAM=BHGR3PP64J
// CODE_SIGN_IDENTITY=-), launched on a booted simulator, with the proxy serving its pages.
//
//   IOS_INSPECT_PORT=9322 node e2e/ios/setup-import-on-simulator.mjs

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connectApp } from "./simulator.mjs";

const PW = "Zx9-mQ2-vLp7-wK4-tR8";
const dir = path.dirname(fileURLToPath(import.meta.url));
const EXPORT = readFileSync(
	path.join(dir, "../../clients/extension/src/fixtures/imports/protonpass-vaults.zip"),
).toString("base64");
const log = (m) => console.log(`[ios setup-import] ${m}`);
const fail = (m) => {
	throw new Error(m);
};

const app = await connectApp();
const { call, until, clickWhenThere, evaluate } = app;
const text = () => call("text");
const shows = (re) => async () => re.test(await text());

try {
	// First run offers it on the welcome screen; with a vault, it is a tab of adding one.
	await until("a first screen", async () =>
		(await call("has", "^Restore or import$")) ||
		(await call("has", "^Lock vault$")) ||
		(await call("has", "Choose a different vault|Create (new|another) vault")),
	);
	if (!(await call("has", "^Restore or import$"))) {
		if (await call("has", "^Lock vault$")) await call("click", "^Lock vault$");
		await until("the vault picker", async () => call("has", "Choose a different vault|Create (new|another) vault"));
		if (await call("has", "Choose a different vault")) await call("click", "Choose a different vault");
		await clickWhenThere("^Create (new|another) vault");
	}
	await clickWhenThere("^Restore or import$");

	// The list of apps loads with the import screen, a moment after the tab.
	const proton = `[...document.querySelectorAll("label")].find((l) => l.querySelector("p")?.textContent === "Proton Pass")`;
	await until("the Proton Pass card", () => evaluate(`Boolean(${proton})`));
	// The card's input opens the system picker, so the file is set on it as a pick sets it.
	const picked = await evaluate(`(() => {
		const card = ${proton};
		if (!card) return false;
		const input = card.querySelector('input[type="file"]');
		const bytes = Uint8Array.from(atob(${JSON.stringify(EXPORT)}), (c) => c.charCodeAt(0));
		const data = new DataTransfer();
		data.items.add(new File([bytes], "Proton Pass_export.zip"));
		input.files = data.files;
		input.dispatchEvent(new Event("change", { bubbles: true }));
		return true;
	})()`);
	if (!picked) fail("no Proton Pass card");
	await until("the export's vaults", shows(/This export has 4 vaults/), 30_000);
	const listed = await evaluate(
		`[...document.querySelectorAll("fieldset label")].map((l) => l.textContent).join(", ")`,
	);
	if (listed !== "Personal1 item, Work1 item, 家族1 item, Personal2 items") fail(`listed: ${listed}`);
	log(`listed ${listed}`);

	await evaluate(
		`[...document.querySelectorAll("fieldset label")].find((l) => l.textContent.startsWith("Work")).click()`,
	);
	await until("one vault left out", shows(/All 3 vaults get the master password/));
	await evaluate(`(() => {
		const set = (re, v) => {
			const label = [...document.querySelectorAll("label")].find((l) => re.test(l.textContent.trim()));
			const input = label.control || label.querySelector("input");
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, v);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		};
		set(/^Master password/, ${JSON.stringify(PW)});
		set(/^Confirm master password/, ${JSON.stringify(PW)});
	})()`);
	await clickWhenThere("^Create vault$");
	await until("the emergency code", shows(/This code opens all 3 vaults you just made\./), 60_000);
	const code = (await evaluate(`document.querySelector("code")?.textContent.trim() ?? ""`)) || fail("no code");
	await clickWhenThere("I've saved it");
	await until("the finish", shows(/Vaults ready/));
	const made = await evaluate(`[...document.querySelectorAll("li")].map((li) => li.textContent).join(" | ")`);
	if (made !== "Personal: 1 item | 家族: 1 item | Personal: 2 items") fail(`made: ${made}`);
	log(`made ${made}`);
	await clickWhenThere("^Done$");

	// The last one made is open: the second Personal, its own sample.pdf on Forum.
	await until("the second Personal", shows(/Library/));
	if (/\bTest\b/.test(await text())) fail("the first Personal's entry is in the second");
	await evaluate(
		`[...document.querySelectorAll("button, [role=button]")].find((b) => /Forum/.test(b.textContent) && b.offsetParent).click()`,
	);
	await until("Forum's file", shows(/sample\.pdf/));
	log("Forum holds sample.pdf");

	// 家族 opens with the one code. A repeated run's is the newest, last on the picker.
	await clickWhenThere("^Go back$");
	await clickWhenThere("^Lock vault$");
	await until("the picker", async () => call("has", "Choose a different vault|家族"));
	if (await call("has", "Choose a different vault")) await call("click", "Choose a different vault");
	await until("家族 on the picker", shows(/家族/));
	if (await evaluate(`[...document.querySelectorAll("button")].some((b) => /^\\S{1,2}\\s*Work/.test(b.textContent.trim()))`))
		fail("Work was made");
	await evaluate(
		`[...document.querySelectorAll("button")].filter((b) => /家族/.test(b.textContent) && b.offsetParent).pop().click()`,
	);
	await clickWhenThere("^Unlock with emergency code$");
	await call("fill", "^Emergency code", code);
	await evaluate(`(() => {
		const label = [...document.querySelectorAll("label")].find((l) => /^Emergency code/.test(l.textContent.trim()));
		const input = label.control || label.querySelector("input");
		[...input.closest("form").querySelectorAll("button")].find((b) => /^Unlock$/.test(b.textContent.trim())).click();
	})()`);
	await clickWhenThere("^Go to vault$", 60_000);
	await until("家族's entry", shows(/Kenji's school portal/));
	log("家族 opened with the code");
	log("PASS");
} finally {
	app.close();
}
