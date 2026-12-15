import { desk, expect, test } from "./fixtures";

// The vault window shows the app and nothing else (src-tauri/src/navigation.rs, and
// ignoreStrayDrops in window-chrome.ts): a page loaded in its place would look like Bramble's own
// window and could ask for the master password.

test("the vault window loads nothing but the app", async ({ desktop }) => {
	void desktop;
	const app = await desk<string>("return location.origin;");
	// A page that answers: the test relay, on another port.
	const away = `http://localhost:${process.env.BRAMBLE_E2E_RELAY_PORT ?? "7400"}/`;
	await desk(`location.href = ${JSON.stringify(away)}; return true;`);
	await new Promise((r) => setTimeout(r, 1500));
	// The bridge lives in the app's page, so only a window that kept it answers.
	expect(await desk<string>("return location.origin;")).toBe(app);
});

test("a link dropped outside a text field is refused, and lands in one", async ({ desktop }) => {
	void desktop;
	const refused = await desk<{ page: boolean; field: boolean }>(`
		const drop = (el) => {
			const data = new DataTransfer();
			data.setData("text/uri-list", "https://example.com/");
			const event = new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: data });
			el.dispatchEvent(event);
			return event.defaultPrevented;
		};
		const field = document.createElement("textarea");
		document.body.append(field);
		try {
			return { page: drop(document.body), field: drop(field) };
		} finally {
			field.remove();
		}
	`);
	expect(refused).toEqual({ page: true, field: false });
});
