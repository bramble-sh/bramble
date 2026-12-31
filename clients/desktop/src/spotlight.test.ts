/** @vitest-environment happy-dom */
import { readFileSync } from "node:fs";
import { beforeAll, expect, it, vi } from "vitest";
import shell from "../src-tauri/src/spotlight.rs?raw";

const h = vi.hoisted(() => ({ invoked: [] as string[], fills: [] as unknown[] }));
vi.mock("@tauri-apps/api/core", () => ({
	invoke: async (cmd: string, args?: { pick?: string }) => {
		h.invoked.push(cmd);
		if (cmd === "spotlight_request_fill") h.fills.push(args);
		if (cmd === "spotlight_search" && args?.pick)
			return {
				matches: ["Personal", "Family"].map((name) => ({
					id: "login",
					vaultId: name,
					name,
					secondary: "",
					hasTotp: false,
				})),
			};
		return cmd === "spotlight_search" ? { matches: [] } : null;
	},
}));

beforeAll(async () => {
	document.body.innerHTML = '<div id="root"></div>';
	const agent = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (X11; Linux)");
	await import("./spotlight");
	agent.mockRestore();
	await vi.waitFor(() => {
		const el = document.querySelector("input");
		// The panel empties its field once it's mounted; typing before that would be lost.
		if (!el || !h.invoked.includes("spotlight_active_tab")) throw new Error("not ready yet");
	});
});

it("keeps the Linux window transparent outside the rounded panel", () => {
	const styles = readFileSync(`${__dirname}/styles/spotlight.css`, "utf8");
	const css = document.createElement("style");
	css.textContent = styles;
	document.head.append(css);
	try {
		for (const layer of document.querySelectorAll("html, body, #root")) {
			expect(getComputedStyle(layer).backgroundColor).toBe("transparent");
		}
		const panel = document.querySelector("#root > div")!;
		expect(panel.classList.contains("rounded-2xl")).toBe(true);
		expect(panel.classList.contains("bg-popover")).toBe(true);
	} finally {
		css.remove();
	}
});

// The panel is shown and hidden, never rebuilt, and holds no permission to listen to Tauri's
// events, so the shell runs a line of script in it each time it opens.
it("starts over when the shell says it opened", async () => {
	const script = /ANNOUNCE_SHOWN: &str = r#"(.+)"#;/.exec(shell)?.[1] ?? "";
	const input = document.querySelector("input")!;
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

it("names the site and waits for a click before filling the chosen vault's login", async () => {
	window.dispatchEvent(
		new CustomEvent("bramble:panel-shown", { detail: { token: "request", host: "example.com" } }),
	);
	await vi.waitFor(() => expect(document.querySelectorAll("button")).toHaveLength(2));
	expect(document.querySelector("input")?.placeholder).toContain("example.com");
	const family = document.querySelectorAll("button")[1]!;
	family.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
	expect(h.fills).toEqual([]);
	family.click();
	await vi.waitFor(() =>
		expect(h.fills).toEqual([{ vaultId: "Family", id: "login", pick: "request" }]),
	);
	expect(h.invoked).not.toContain("spotlight_copy_password");
	expect(h.invoked).toContain("spotlight_hide");
});
