/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { KeyRound } from "lucide-react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../../context/PlatformContext";
import type { Entry } from "../../../hooks/useVault";
import { VaultHome, type VaultListItem } from "./VaultHome";
import { DEFAULT_SEARCH } from "./vault-search";

// Bulk-action dialogs reach the vault themselves (that's what removed the prop-drilling),
// so the delete path is exercised against a stub rather than a mounted VaultProvider.
const { deleteEntries } = vi.hoisted(() => ({
	deleteEntries: vi.fn(async (_ids: string[]) => {}),
}));
vi.mock("../../../hooks/useVault", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../hooks/useVault")>()),
	useVault: () => ({ deleteEntries }),
}));

afterEach(() => {
	cleanup();
	deleteEntries.mockClear();
});

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});

// shell/crypto are read by the registry's isAvailable predicates; empty means the export
// action is unavailable here, so these tests see delete only.
const platform = {
	target: "chromium",
	clipboard: { copy: vi.fn() },
	shell: {},
	crypto: {},
} as unknown as Platform;

const item = (id: string, overrides: Partial<VaultListItem> = {}): VaultListItem => ({
	id,
	type: "login",
	name: id,
	icon: KeyRound,
	secondary: "user",
	copyItems: [],
	searchText: id,
	archived: false,
	...overrides,
});

const entry = (id: string): Entry => ({
	id,
	type: "login",
	name: id,
	urls: [],
	username: "user",
	password: "pw",
});

// The virtualizer renders no rows in a zero-height jsdom container, which is fine here:
// every assertion is about the toolbar, and "Select all" acts on the filtered list rather
// than on the mounted rows.
function setup() {
	const ids = ["a", "b", "c"];
	render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={platform}>
				<VaultHome
					items={ids.map((id) => item(id))}
					entries={ids.map(entry)}
					search={DEFAULT_SEARCH}
					onSearchChange={() => {}}
					onCreate={() => {}}
					onSelectEntry={() => {}}
					onEditEntry={() => {}}
					onDeleteEntry={async () => {}}
					onUseEntry={() => {}}
					tags={[]}
				/>
			</PlatformProvider>
		</I18nProvider>,
	);
	return { deleteEntries };
}

const enterSelectMode = () => fireEvent.click(screen.getByLabelText("Select items"));
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));

describe("VaultHome selection mode", () => {
	it("starts out of selection mode, behind the header button", () => {
		setup();
		expect(screen.getByLabelText("Select items")).toBeTruthy();
		expect(screen.queryByText("0 selected")).toBeNull();
	});

	it("enters selection mode from the header button", () => {
		setup();
		enterSelectMode();
		expect(screen.getByText("0 selected")).toBeTruthy();
		expect(screen.queryByLabelText("Select items")).toBeNull();
	});

	it("selects and deselects every filtered entry", () => {
		setup();
		enterSelectMode();
		click("Select all");
		expect(screen.getByText("3 selected")).toBeTruthy();
		click("Deselect all");
		expect(screen.getByText("0 selected")).toBeTruthy();
	});

	// Emptying the selection is a normal mid-edit step. Deriving the mode from the
	// selection size dumped the user back to the plain list on every "Deselect all".
	it("stays in selection mode after deselecting everything", () => {
		setup();
		enterSelectMode();
		click("Select all");
		click("Deselect all");
		expect(screen.queryByLabelText("Select items")).toBeNull();
		expect(screen.getByText("0 selected")).toBeTruthy();
	});

	it("leaves selection mode only through the exit button", () => {
		setup();
		enterSelectMode();
		click("Done selecting");
		expect(screen.getByLabelText("Select items")).toBeTruthy();
	});
});

describe("VaultHome bulk actions", () => {
	it("keeps the actions menu shut while nothing is selected", () => {
		setup();
		enterSelectMode();
		click("Actions");
		expect(screen.queryByRole("menuitem", { name: "Delete" })).toBeNull();
	});

	it("deletes the whole selection in one call", async () => {
		setup();
		enterSelectMode();
		click("Select all");
		click("Actions");
		fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));

		// Destructive and multi-entry, so it confirms first.
		expect(screen.getByText("Delete 3 entries?")).toBeTruthy();
		click("Delete");
		await vi.waitFor(() => expect(deleteEntries).toHaveBeenCalledTimes(1));
		expect(deleteEntries.mock.calls[0]?.[0]).toEqual(["a", "b", "c"]);
	});

	// Registered actions the platform can't perform are hidden, not shown broken: this
	// platform has no shell.exportBytes / crypto.saveKdbx.
	it("hides an action the platform can't perform", () => {
		setup();
		enterSelectMode();
		click("Select all");
		click("Actions");
		expect(screen.getByRole("menuitem", { name: "Delete" })).toBeTruthy();
		expect(screen.queryByRole("menuitem", { name: /KeePass/ })).toBeNull();
	});

	// A bulk delete is usually one step of a cleanup pass, so it empties the selection
	// and stays put rather than dropping the user back to the plain list.
	it("stays in selection mode after an action finishes", async () => {
		setup();
		enterSelectMode();
		click("Select all");
		click("Actions");
		fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
		click("Delete");
		await vi.waitFor(() => expect(screen.getByText("0 selected")).toBeTruthy());
		expect(screen.queryByLabelText("Select items")).toBeNull();
	});
});

// The status bar counts the logins at risk, and its count narrows the list to them.
describe("VaultHome at-risk count", () => {
	function bar(
		search: Partial<typeof DEFAULT_SEARCH> = {},
		items = [
			item("bank", { health: "breached" }),
			item("mail", { health: "strong" }),
			item("wifi", { type: "note" }),
		],
	) {
		const onSearchChange = vi.fn();
		render(
			<I18nProvider i18n={i18n}>
				<PlatformProvider platform={platform}>
					<VaultHome
						items={items}
						entries={[]}
						search={{ ...DEFAULT_SEARCH, ...search }}
						onSearchChange={onSearchChange}
						onCreate={() => {}}
						onSelectEntry={() => {}}
						onEditEntry={() => {}}
						onDeleteEntry={async () => {}}
						onUseEntry={() => {}}
						tags={[]}
					/>
				</PlatformProvider>
			</I18nProvider>,
		);
		return onSearchChange;
	}
	const atRisk = () => screen.queryByRole("button", { name: /at risk/ });

	const showAll = () => screen.queryByRole("button", { name: "Show all items" });

	it("narrows the list to the logins at risk, and back to everything", () => {
		const onSearchChange = bar();
		fireEvent.click(atRisk() as HTMLElement);
		expect(onSearchChange).toHaveBeenLastCalledWith({ health: "atRisk", samePassword: undefined });
		cleanup();
		// Narrowed, the count says what is listed and the button says how to go back.
		const again = bar({ health: "atRisk" });
		expect(screen.getByText("1 at risk")).toBeTruthy();
		expect(atRisk()).toBeNull();
		fireEvent.click(showAll() as HTMLElement);
		expect(again).toHaveBeenLastCalledWith({ health: "all", samePassword: undefined });
	});

	it("counts the items listed", () => {
		bar();
		expect(screen.getByText("3 items")).toBeTruthy();
	});

	it("stays out of a vault with nothing at risk, unless the list is narrowed to it", () => {
		bar({}, [item("mail", { health: "strong" })]);
		expect(atRisk()).toBeNull();
		cleanup();
		bar({ health: "atRisk" }, [item("mail", { health: "strong" })]);
		expect(showAll()).toBeTruthy();
		expect(screen.getByText("No logins at risk.")).toBeTruthy();
	});

	it("counts reused passwords as at risk (#210)", () => {
		bar({}, [item("forum", { health: "reused" }), item("mail")]);
		expect(atRisk()?.textContent).toContain("1 at risk");
	});

	// #294: weak passwords are at risk too.
	it("counts weak passwords as at risk", () => {
		bar({}, [
			item("game", { health: "weak" }),
			item("mail", { health: "strong" }),
			item("unscored"),
		]);
		expect(atRisk()?.textContent).toContain("1 at risk");
	});

	// The Overview's Strong card is gone, so a filter kept from it would hide items with no way back.
	it("ignores a Strong filter kept from the old Overview", () => {
		bar({ health: "strong" }, [item("game", { health: "weak" })]);
		expect(screen.queryByText("No items found matching your search.")).toBeNull();
	});
});

// Search doesn't match passwords, so this is how to find the login a Reused badge is about.
describe("VaultHome same-password list", () => {
	// A scroller with a height, so the virtualizer mounts the rows these tests open menus on.
	beforeEach(() => {
		vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
		vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(400);
	});
	afterEach(() => vi.restoreAllMocks());

	function list(
		search: Partial<typeof DEFAULT_SEARCH>,
		items: VaultListItem[],
		currentId?: string,
	) {
		const onSearchChange = vi.fn();
		render(
			<I18nProvider i18n={i18n}>
				<PlatformProvider platform={platform}>
					<VaultHome
						currentId={currentId}
						items={items}
						entries={[]}
						search={{ ...DEFAULT_SEARCH, ...search }}
						onSearchChange={onSearchChange}
						onCreate={() => {}}
						onSelectEntry={() => {}}
						onEditEntry={() => {}}
						onDeleteEntry={async () => {}}
						onUseEntry={() => {}}
						tags={[]}
					/>
				</PlatformProvider>
			</I18nProvider>,
		);
		return onSearchChange;
	}
	const shared = [
		item("forum", { health: "reused", reuseGroup: 0 }),
		item("game", { health: "breached", reuseGroup: 0 }),
		item("mail", { health: "strong" }),
	];

	it("opens from a row's menu with every other filter lifted", () => {
		const onSearchChange = list({ q: "for", health: "atRisk" }, shared);
		fireEvent.click(screen.getAllByLabelText("More options")[0]!);
		fireEvent.click(screen.getByText("Show same password"));
		expect(onSearchChange).toHaveBeenLastCalledWith({
			samePassword: "forum",
			q: "",
			type: "all",
			health: "all",
			attachments: false,
			archived: false,
		});
	});

	// The badge reads Breached when it is both, but the password is still shared.
	it("is offered on every login in a group, whatever its badge says", () => {
		list({ q: "game" }, shared);
		fireEvent.click(screen.getByLabelText("More options"));
		expect(screen.getByText("Show same password")).toBeTruthy();
	});

	// Two panes: the entry open on the right is marked in the list on the left.
	it("marks the row of the entry open beside it, and only that one", () => {
		list({}, shared, "game");
		const current = screen
			.getAllByRole("button")
			.filter((b) => b.getAttribute("aria-current") === "true");
		expect(current.map((b) => b.querySelector("h4")?.textContent)).toEqual(["game"]);
	});

	it("lists the group under its own heading, with a way back to everything", () => {
		const onSearchChange = list({ samePassword: "forum" }, shared);
		expect(screen.getByText("Same password (2)")).toBeTruthy();
		fireEvent.click(screen.getByLabelText("Show all items"));
		expect(onSearchChange).toHaveBeenLastCalledWith({ samePassword: undefined });
	});
});

describe("VaultHome with nothing in the vault", () => {
	function empty(props: { emptyVault?: React.ReactNode; archived?: boolean }) {
		render(
			<I18nProvider i18n={i18n}>
				<PlatformProvider platform={platform}>
					<VaultHome
						items={[]}
						entries={[]}
						search={{ ...DEFAULT_SEARCH, archived: props.archived ?? false }}
						onSearchChange={() => {}}
						onCreate={() => {}}
						onSelectEntry={() => {}}
						onEditEntry={() => {}}
						onDeleteEntry={async () => {}}
						onUseEntry={() => {}}
						tags={[]}
						emptyVault={props.emptyVault}
					/>
				</PlatformProvider>
			</I18nProvider>,
		);
	}

	it("shows the ways to fill it in the list's place", () => {
		empty({ emptyVault: <p>ways to fill it</p> });
		expect(screen.getByText("ways to fill it")).toBeTruthy();
		expect(screen.queryByText("Nothing here yet.")).toBeNull();
		// Nothing to sort or select.
		expect(screen.queryByLabelText("Select items")).toBeNull();
	});

	it("only says it's empty when they are beside the list (two panes)", () => {
		empty({});
		expect(screen.getByText("Nothing here yet.")).toBeTruthy();
	});

	it("keeps the archive's own message in the archive", () => {
		empty({ emptyVault: <p>ways to fill it</p>, archived: true });
		expect(screen.queryByText("ways to fill it")).toBeNull();
		expect(screen.getByText(/Nothing is archived/)).toBeTruthy();
		// The archive toggle stays, the way out of it.
		expect(screen.getByLabelText("Show archived items")).toBeTruthy();
	});
});
