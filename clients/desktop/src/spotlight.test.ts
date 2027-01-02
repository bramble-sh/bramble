/** @vitest-environment happy-dom */
import { expect, it, vi } from "vitest";
import shell from "../src-tauri/src/spotlight.rs?raw";

const h = vi.hoisted(() => ({ invoked: [] as string[] }));
vi.mock("@tauri-apps/api/core", () => ({
	invoke: async (cmd: string) => {
		h.invoked.push(cmd);
		return cmd === "spotlight_search" ? { matches: [] } : null;
	},
}));

// The panel is shown and hidden, never rebuilt, and holds no permission to listen to Tauri's
// events, so the shell runs a line of script in it each time it opens.
it("starts over when the shell says it opened", async () => {
	const script = /ANNOUNCE_SHOWN: &str = r#"(.+)"#;/.exec(shell)?.[1] ?? "";
	document.body.innerHTML = '<div id="root"></div>';
	await import("./spotlight");
	const input = await vi.waitFor(() => {
		const el = document.querySelector("input");
		// The panel empties its field once it's mounted; typing before that would be lost.
		if (!el || !h.invoked.includes("spotlight_active_tab")) throw new Error("not ready yet");
		return el;
	});
	Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "git");
	input.dispatchEvent(new Event("input", { bubbles: true }));
	await vi.waitFor(() => expect(document.body.textContent).toContain("No matches"));
	const asked = () => h.invoked.filter((cmd) => cmd === "spotlight_active_tab").length;
	const before = asked();

	new Function(script)();
	await vi.waitFor(() => expect(document.body.textContent).not.toContain("No matches"));
	expect(input.value).toBe("");
	expect(asked()).toBe(before + 1);
});
