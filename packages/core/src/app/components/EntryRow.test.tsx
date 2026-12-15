/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { KeyRound } from "lucide-react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../context/PlatformContext";
import { clearOverrides, setOverride } from "../../dev-flags";
import type { Target } from "../../flags";
import { TEXT_SIZE_KEY } from "../display";
import { DisplayProvider } from "../hooks/useDisplay";
import { EntryRow } from "./EntryRow";

afterEach(cleanup);

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});

const platformFor = (target: Target) =>
	({ target, clipboard: { copy: vi.fn(async () => {}) } }) as unknown as Platform;

type RowOverrides = Partial<React.ComponentProps<typeof EntryRow>> & { target?: Target };

function renderRow({ target = "chromium", ...props }: RowOverrides = {}) {
	render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={platformFor(target)}>
				<EntryRow
					id="e1"
					name="GitHub"
					secondary="octocat"
					icon={KeyRound}
					copyItems={[]}
					onSelect={() => {}}
					onEdit={() => {}}
					onDelete={async () => {}}
					{...props}
				/>
			</PlatformProvider>
		</I18nProvider>,
	);
}

function row(passkeys?: number) {
	renderRow({ passkeys });
}

/** The row-wide tap target. Unnamed in selection mode, so it's reached structurally. */
function rowButton(): HTMLElement {
	const el = document.querySelector<HTMLElement>("[data-entry-row] > button");
	if (!el) throw new Error("row button not found");
	return el;
}

// Deleting a login deletes its passkeys with it, and the detail view was the only place that
// said which copy held one. Cleaning up duplicates from the list was blind without this.
describe("EntryRow passkey marker", () => {
	it("marks a login that holds one", () => {
		row(1);
		expect(screen.getByLabelText("Holds a passkey")).toBeTruthy();
	});

	it("counts them when there are several", () => {
		row(3);
		expect(screen.getByLabelText("Holds 3 passkeys")).toBeTruthy();
	});

	it("shows nothing for an entry without any", () => {
		row(0);
		expect(screen.queryByLabelText(/Holds/)).toBeNull();
	});

	it("shows nothing for a type that never has them", () => {
		row(undefined);
		expect(screen.queryByLabelText(/Holds/)).toBeNull();
	});
});

// Touch surfaces have no hover, so the row's controls were only reachable by the
// tap-then-hope behaviour WebKit synthesizes. The copy button was effectively
// invisible on mobile.
describe("EntryRow risk badge", () => {
	it("says Reused for a shared password (#210)", () => {
		renderRow({ risk: "reused" });
		expect(screen.getByText("Reused")).toBeTruthy();
	});

	it("says Breached for a breached password", () => {
		renderRow({ risk: "breached" });
		expect(screen.getByText("Breached")).toBeTruthy();
	});

	it("says Weak for an easily guessed password (#294)", () => {
		renderRow({ risk: "weak" });
		expect(screen.getByTitle("Easy to guess").textContent).toBe("Weak");
	});

	it("shows nothing for a password with no risk", () => {
		renderRow({});
		expect(screen.queryByText(/Breached|Reused|Weak/)).toBeNull();
	});

	it.each(["ios", "chromium"] as const)(
		"sits under the name on %s, leaving the name the row's width (#266)",
		(target) => {
			renderRow({ risk: "reused", target, at: Date.now() });
			expect(rowButton().contains(screen.getByText("Reused"))).toBe(true);
		},
	);
});

// The badge can't find the other login, and search doesn't match passwords.
// WebKit and Blink break at <wbr> even inside nowrap: a long email beside a badge ran onto three
// lines over the next row instead of ending in "…".
describe("EntryRow address line", () => {
	const wbrs = () => document.querySelectorAll("[data-entry-row] p wbr").length;
	const mountAt = (textSize?: string) => {
		if (textSize) localStorage.setItem(TEXT_SIZE_KEY, textSize);
		const platform = { ...platformFor("ios"), shell: {} } as unknown as Platform;
		render(
			<I18nProvider i18n={i18n}>
				<PlatformProvider platform={platform}>
					<DisplayProvider>
						<EntryRow
							id="e1"
							name="Netflix"
							secondary="someone.long@example.com"
							risk="reused"
							icon={KeyRound}
							copyItems={[]}
							onSelect={() => {}}
							onEdit={() => {}}
							onDelete={async () => {}}
						/>
					</DisplayProvider>
				</PlatformProvider>
			</I18nProvider>,
		);
	};
	afterEach(() => localStorage.clear());

	it("stays one line at the default size, with no break points", () => {
		mountAt();
		expect(screen.getByText("someone.long@example.com")).toBeTruthy();
		expect(wbrs()).toBe(0);
	});

	it("breaks where an address reads naturally once larger text lets it wrap", () => {
		mountAt("1.5");
		expect(wbrs()).toBeGreaterThan(0);
	});
});

describe("EntryRow same-password menu item", () => {
	it("lists the logins sharing the password", () => {
		const onShowReused = vi.fn();
		renderRow({ risk: "reused", onShowReused });
		fireEvent.click(screen.getByLabelText("More options"));
		fireEvent.click(screen.getByText("Show same password"));
		expect(onShowReused).toHaveBeenCalledWith("e1");
	});

	it("is not offered where no other login shares it", () => {
		renderRow({});
		fireEvent.click(screen.getByLabelText("More options"));
		expect(screen.queryByText("Show same password")).toBeNull();
	});
});

// Discussion #304: archiving one entry meant opening it, or selecting it for a bulk action.
describe("EntryRow archive menu item", () => {
	it("archives a live entry", () => {
		const onSetArchived = vi.fn();
		renderRow({ onSetArchived });
		fireEvent.click(screen.getByLabelText("More options"));
		fireEvent.click(screen.getByText("Archive"));
		expect(onSetArchived).toHaveBeenCalledWith("e1", true);
	});

	it("restores an archived one", () => {
		const onSetArchived = vi.fn();
		renderRow({ archived: true, onSetArchived });
		fireEvent.click(screen.getByLabelText("More options"));
		expect(screen.queryByText("Archive")).toBeNull();
		fireEvent.click(screen.getByText("Restore"));
		expect(onSetArchived).toHaveBeenCalledWith("e1", false);
	});

	it("is not offered without a handler", () => {
		renderRow({});
		fireEvent.click(screen.getByLabelText("More options"));
		expect(screen.queryByText("Archive")).toBeNull();
	});
});

describe("EntryRow action controls", () => {
	const copyItems = [{ label: "password", value: "s3cret" }];

	it("does not hide them behind hover on mobile", () => {
		renderRow({ target: "ios", copyItems });
		const copy = screen.getByLabelText("Copy");
		expect(copy.closest("div")?.parentElement?.className).not.toContain("opacity-0");
	});

	it("still reveals them on hover on the extension", () => {
		renderRow({ target: "chromium", copyItems });
		const copy = screen.getByLabelText("Copy");
		expect(copy.closest("div")?.parentElement?.className).toContain("opacity-0");
	});

	// Copy and delete are per-entry, so leaving them up during a bulk selection makes
	// every tap ambiguous.
	it("drops them in selection mode", () => {
		renderRow({ copyItems, selectMode: true, onToggleSelect: () => {} });
		expect(screen.queryByLabelText("Copy")).toBeNull();
		expect(screen.queryByLabelText("More options")).toBeNull();
	});
});

describe("EntryRow selection", () => {
	it("offers no checkbox when the list isn't selectable", () => {
		renderRow();
		expect(screen.queryByLabelText("Select GitHub")).toBeNull();
	});

	// Selection mode is entered deliberately, so a row at rest shows no checkbox even
	// on a pointer surface where one could be revealed on hover.
	it("shows no checkbox until selection mode is on", () => {
		renderRow({ onToggleSelect: () => {} });
		expect(screen.queryByRole("checkbox")).toBeNull();
		cleanup();
		renderRow({ onToggleSelect: () => {}, selectMode: true });
		expect(screen.getByRole("checkbox", { name: "Select GitHub" })).toBeTruthy();
	});

	it("toggles from the checkbox", () => {
		const onToggleSelect = vi.fn();
		renderRow({ selectMode: true, onToggleSelect });
		fireEvent.click(screen.getByRole("checkbox", { name: "Select GitHub" }));
		expect(onToggleSelect).toHaveBeenCalledExactlyOnceWith("e1", false);
	});

	it("toggles instead of opening when the row itself is tapped", () => {
		const onSelect = vi.fn();
		const onToggleSelect = vi.fn();
		renderRow({ selectMode: true, onSelect, onToggleSelect });
		fireEvent.click(rowButton());
		expect(onToggleSelect).toHaveBeenCalledExactlyOnceWith("e1", false);
		expect(onSelect).not.toHaveBeenCalled();
	});

	it("asks for a range on a shift-click, on the row or its checkbox (#220)", () => {
		const onToggleSelect = vi.fn();
		renderRow({ selectMode: true, onToggleSelect });
		fireEvent.click(rowButton(), { shiftKey: true });
		fireEvent.click(screen.getByRole("checkbox", { name: "Select GitHub" }), { shiftKey: true });
		expect(onToggleSelect.mock.calls).toEqual([
			["e1", true],
			["e1", true],
		]);
	});

	// The row-wide tap target duplicates the checkbox, so it must not read as a
	// second control to a screen reader.
	it("keeps the row's tap target out of the a11y tree while selecting", () => {
		renderRow({ selectMode: true, onToggleSelect: () => {} });
		expect(rowButton().getAttribute("aria-hidden")).toBe("true");
		expect(rowButton().getAttribute("tabindex")).toBe("-1");
	});

	// WCAG 2.5.3: a name that leaves out visible text ("Open GitHub" over "GitHub octocat") fails
	// voice control users, who say what they see.
	it("is named by everything it shows", () => {
		renderRow({ risk: "weak" });
		expect(rowButton().getAttribute("aria-label")).toBeNull();
		expect(rowButton().textContent).toBe("GitHubWeakoctocat");
	});

	it("opens the entry on a plain tap when nothing is selected", () => {
		const onSelect = vi.fn();
		renderRow({ onSelect, onToggleSelect: () => {} });
		fireEvent.click(screen.getByRole("button", { name: /^GitHub/ }));
		expect(onSelect).toHaveBeenCalledExactlyOnceWith("e1");
	});
});

describe("EntryRow long press", () => {
	const press = (el: Element, x = 0, y = 0) =>
		fireEvent.touchStart(el, { touches: [{ clientX: x, clientY: y }] });

	function setup(target: Target = "ios") {
		vi.useFakeTimers();
		const onLongPress = vi.fn();
		const onSelect = vi.fn();
		renderRow({ target, onLongPress, onSelect, onToggleSelect: () => {} });
		return { onLongPress, onSelect, button: screen.getByRole("button", { name: /^GitHub/ }) };
	}

	afterEach(() => vi.useRealTimers());

	it("fires after holding still, and swallows the click that follows", () => {
		const { onLongPress, onSelect, button } = setup();
		press(button);
		vi.advanceTimersByTime(600);
		fireEvent.touchEnd(button);
		fireEvent.click(button);
		expect(onLongPress).toHaveBeenCalledExactlyOnceWith("e1");
		expect(onSelect).not.toHaveBeenCalled();
	});

	// Otherwise every flick-scroll through the list drops into selection mode.
	it("is cancelled by a scroll", () => {
		const { onLongPress, button } = setup();
		press(button);
		fireEvent.touchMove(button, { touches: [{ clientX: 0, clientY: 40 }] });
		vi.advanceTimersByTime(600);
		expect(onLongPress).not.toHaveBeenCalled();
	});

	it("leaves a short tap alone", () => {
		const { onLongPress, onSelect, button } = setup();
		press(button);
		vi.advanceTimersByTime(100);
		fireEvent.touchEnd(button);
		fireEvent.click(button);
		expect(onLongPress).not.toHaveBeenCalled();
		expect(onSelect).toHaveBeenCalledExactlyOnceWith("e1");
	});

	it("never fires on a pointer surface", () => {
		const { onLongPress, button } = setup("chromium");
		press(button);
		vi.advanceTimersByTime(600);
		expect(onLongPress).not.toHaveBeenCalled();
	});
});

describe("EntryRow action arguments", () => {
	// The callbacks take the row's entry id; a mis-wired argument would pass every
	// call-count assertion elsewhere in this file.
	it("passes the row's id to edit and delete", async () => {
		const onEdit = vi.fn();
		const onDelete = vi.fn(async (_id: string) => {});
		renderRow({ onEdit, onDelete });

		fireEvent.click(screen.getByLabelText("More options"));
		fireEvent.click(screen.getByRole("button", { name: "Edit" }));
		expect(onEdit).toHaveBeenCalledExactlyOnceWith("e1");

		fireEvent.click(screen.getByLabelText("More options"));
		fireEvent.click(screen.getByRole("button", { name: "Delete" }));
		// Destructive is two-stage: the confirming click is the one that fires onDelete.
		fireEvent.click(screen.getByRole("button", { name: "Delete" }));
		await vi.waitFor(() => expect(onDelete).toHaveBeenCalledExactlyOnceWith("e1"));
	});

	it("passes the row's id to duplicate and attach, from the menu (#259, #260)", () => {
		const onDuplicate = vi.fn();
		const onAttach = vi.fn();
		renderRow({ onDuplicate, onAttach });

		fireEvent.click(screen.getByLabelText("More options"));
		fireEvent.click(screen.getByRole("button", { name: "Duplicate" }));
		expect(onDuplicate).toHaveBeenCalledExactlyOnceWith("e1");

		fireEvent.click(screen.getByLabelText("More options"));
		fireEvent.click(screen.getByRole("button", { name: "Attach a file" }));
		expect(onAttach).toHaveBeenCalledExactlyOnceWith("e1");
		// Each item closes the menu.
		expect(screen.queryByRole("button", { name: "Attach a file" })).toBeNull();
	});

	it("leaves Attach a file out where files can't be added", () => {
		renderRow({ onDuplicate: () => {} });
		fireEvent.click(screen.getByLabelText("More options"));
		expect(screen.getByRole("button", { name: "Duplicate" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Attach a file" })).toBeNull();
	});

	// onUse drives touchEntry, which orders "Recently used". A mis-wired id here would
	// silently promote the wrong entry, and nothing else in this file calls it.
	it("passes the row's id to use, on a copy", async () => {
		const onUse = vi.fn();
		renderRow({ onUse, copyItems: [{ label: "password", value: "hunter2" }] });

		fireEvent.click(screen.getByLabelText("Copy"));
		fireEvent.click(screen.getByRole("button", { name: "Copy password" }));

		await vi.waitFor(() => expect(onUse).toHaveBeenCalledExactlyOnceWith("e1"));
	});
});

// Sync keeps both versions when two devices change one entry; the list has to say which entries
// are waiting on a choice (docs/sync-conflicts.md).
describe("EntryRow conflict marker", () => {
	it("marks an entry with a conflict", () => {
		renderRow({ conflict: true });
		expect(screen.getByText("Conflict")).toBeTruthy();
	});

	it("leaves other entries unmarked", () => {
		renderRow();
		expect(screen.queryByText("Conflict")).toBeNull();
	});
});

// #141: getting to a login's site took Edit, copy the URL, paste it into the browser.
describe("EntryRow open website", () => {
	it("links the site in a new tab and counts it as a use", () => {
		const onUse = vi.fn();
		renderRow({ launchUrl: "https://github.com/", onUse });
		const link = screen.getByRole("link", { name: "Open website" });
		expect(link.getAttribute("href")).toBe("https://github.com/");
		expect(link.getAttribute("target")).toBe("_blank");
		expect(link.getAttribute("rel")).toContain("noopener");
		fireEvent.click(link);
		expect(onUse).toHaveBeenCalledExactlyOnceWith("e1");
	});

	it("shows nothing for an entry without a website", () => {
		renderRow();
		expect(screen.queryByRole("link", { name: "Open website" })).toBeNull();
	});

	it("drops out in selection mode with the other actions", () => {
		renderRow({ launchUrl: "https://github.com/", selectMode: true, onToggleSelect: () => {} });
		expect(screen.queryByRole("link", { name: "Open website" })).toBeNull();
	});
});

describe("EntryRow without an edit action", () => {
	it("leaves Edit out of the menu", () => {
		renderRow({ onEdit: undefined });
		fireEvent.click(screen.getByLabelText("More options"));
		expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
	});
});

// docs/entry-icons.md: a login for a site in the built-in pack shows that site's icon instead of
// the coloured tile; any other keeps the tile and its initials.
describe("EntryRow site icon", () => {
	const tile = () =>
		document.querySelector<HTMLElement>("[data-entry-row] [aria-hidden].icon-sized");
	beforeEach(() => setOverride("entryIcons", true));
	afterEach(clearOverrides);

	it("shows the pack's icon for a known site", () => {
		renderRow({ initials: "GI", site: "github.com" });
		expect(tile()?.classList.contains("site-icon")).toBe(true);
		expect(tile()?.textContent).toBe("");
		expect(tile()?.style.getPropertyValue("--si-img")).toMatch(/sprite/);
	});

	it("marks an icon that has a dark version", () => {
		renderRow({ initials: "GI", site: "github.com" });
		expect(tile()?.dataset.dark).toBe("true");
	});

	it("keeps the coloured tile for a site the pack doesn't have", () => {
		renderRow({ initials: "EX", site: "example.org" });
		expect(tile()?.classList.contains("entry-icon")).toBe(true);
		expect(tile()?.textContent).toBe("EX");
	});

	it("keeps the coloured tile for an entry with no site", () => {
		renderRow({ initials: "GI" });
		expect(tile()?.classList.contains("entry-icon")).toBe(true);
	});
});
