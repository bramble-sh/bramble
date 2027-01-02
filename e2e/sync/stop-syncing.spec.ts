import { expect, expectPaired, PW, pairWithPhone, test } from "./fixtures";

// Stopping sync cuts this device off from the others, so in a group it takes the master password.

test("stopping sync takes the master password, and only then leaves the group", async ({
	ext,
	mobile,
}) => {
	await pairWithPhone(ext, mobile);
	await expectPaired(ext.page, 2);

	await ext.page.getByRole("button", { name: "Stop syncing this device" }).click();
	const password = ext.page.getByLabel(/Master password/i);
	await password.fill("not-the-password");
	await ext.page.getByRole("button", { name: "Stop syncing", exact: true }).click();
	await expect(ext.page.getByText("Incorrect master password")).toBeVisible();
	await expectPaired(ext.page, 2);

	await password.fill(PW);
	await ext.page.getByRole("button", { name: "Stop syncing", exact: true }).click();
	await expect(ext.page.getByRole("button", { name: /^Add a device$/i })).toBeVisible();
	await expect(ext.page.getByRole("button", { name: "Stop syncing this device" })).toHaveCount(0);
});
