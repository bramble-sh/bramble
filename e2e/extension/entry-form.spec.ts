import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
	createVault,
	enableIdentities,
	entryRow,
	openPopup,
	POPOUT_SIZE,
	savedToList,
} from "./helpers";
import { layoutProblems } from "./text-size-walk";

// The entry form in use: its menus open over its fields, only the fields scroll, and it keeps
// what's typed.

async function startCard(popup: Page, name: string) {
	await popup.getByRole("button", { name: /Add New/i }).click();
	await popup.getByRole("button", { name: /Credit or debit card/i }).click();
	await popup.getByLabel("Name", { exact: true }).fill(name);
}

test("the tag suggestions open over the custom fields below them", async ({
	context,
	extensionId,
}) => {
	await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	const tags = popup.getByRole("combobox", { name: "Add a tag" });

	// One card's tags are the next one's suggestions.
	await startCard(popup, "Everyday card");
	for (const tag of ["banking", "family", "travel"]) {
		await tags.fill(tag);
		await tags.press("Enter");
	}
	await popup.getByRole("button", { name: /^Save/ }).click();
	await savedToList(popup);
	await expect(entryRow(popup, "Everyday card")).toBeVisible();

	await startCard(popup, "Travel card");
	await popup.getByRole("button", { name: "Add field" }).click();
	await tags.click();
	// The last one lies over the new field's boxes, which took the click when they were on top.
	await popup.getByRole("menuitem", { name: "travel" }).click();
	await expect(popup.getByRole("button", { name: "Remove tag travel" })).toBeVisible();
});

test("a form longer than its window scrolls inside it, and the window has nothing to scroll", async ({
	context,
	extensionId,
}) => {
	await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	// Opened out, the page is free to scroll; the popup's is held still.
	await openPopup(popup, extensionId, { detached: true });
	await popup.setViewportSize({ width: 784, height: 572 });
	await popup.getByRole("button", { name: /Add New/i }).click();
	await popup.getByRole("button", { name: /Add a new login/i }).click();
	await expect(popup.getByRole("button", { name: "Cancel" })).toBeVisible();
	expect(await layoutProblems(popup, false)).toEqual([]);
});

test("a form keeps what's typed when the window goes from two panes to one", async ({
	context,
	extensionId,
}) => {
	await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId, { detached: true });
	await popup.setViewportSize({ width: 1000, height: 700 });
	await startCard(popup, "Half-typed card");
	const list = popup.getByRole("button", { name: /Add New/i });
	await expect(list).toBeVisible();

	await popup.setViewportSize(POPOUT_SIZE);
	await expect(list).toHaveCount(0);
	await expect(popup.getByLabel("Name", { exact: true })).toHaveValue("Half-typed card");

	await popup.setViewportSize({ width: 1000, height: 700 });
	await expect(list).toBeVisible();
	await expect(popup.getByLabel("Name", { exact: true })).toHaveValue("Half-typed card");
});

// The website box was a native url field: a site pasted without https:// stopped the save, and the
// popup showed nothing to say why.
test("a website saves without https://, and one that isn't a website says so", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await popup.getByRole("button", { name: /Add New/i }).click();
	await popup.getByRole("button", { name: /Add a new login/i }).click();
	await popup.getByLabel("Name", { exact: true }).fill("AMC");
	await popup.getByRole("button", { name: /Add URL/i }).click();
	const website = popup.getByLabel("Website URL", { exact: true });
	await website.fill("not a website");
	await popup.getByRole("button", { name: /Save Login/i }).click();
	await expect(popup.getByText("Enter a website, like example.com")).toBeVisible();
	await expect(website).toBeFocused();

	await website.fill("amctheatres.com");
	await expect(popup.getByText("Enter a website, like example.com")).toHaveCount(0);
	await popup.getByRole("button", { name: /Save Login/i }).click();
	await savedToList(popup);
	await expect(entryRow(popup, "AMC")).toBeVisible();
});

test("an identity says what is wrong with its email and birthday", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await enableIdentities(popup);
	await popup.getByRole("button", { name: /Add New/i }).click();
	await popup.getByRole("button", { name: /Name, address, phone and email/i }).click();
	await popup.getByLabel("Name", { exact: true }).fill("Ama");
	await popup.getByLabel("Email", { exact: true }).fill("ama");
	// Half a date: the browser holds it back and the field reads as empty.
	await popup.getByLabel("Birthday", { exact: true }).click();
	await popup.keyboard.type("12");
	await popup.getByRole("button", { name: /Save Identity/i }).click();
	await expect(popup.getByText("Enter an email, like name@example.com")).toBeVisible();
	await expect(popup.getByText("Enter the day, month and year")).toBeVisible();
	await popup.getByLabel("Email", { exact: true }).fill("ama@example.com");
	await popup.getByLabel("Birthday", { exact: true }).fill("1990-12-01");
	await popup.getByRole("button", { name: /Save Identity/i }).click();
	await savedToList(popup);
	await expect(entryRow(popup, "Ama")).toBeVisible();
});
