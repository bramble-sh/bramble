/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../context/PlatformContext";
import type { Target } from "../../flags";
import { VaultLayout } from "./VaultLayout";

vi.mock("./AppLayout", () => ({ AppHeader: () => null }));
vi.mock("../routes/VaultHomeRoute", () => ({ VaultHomeRoute: () => <p>The list</p> }));

const ONE_PANE = 500;
const TWO_PANES = 1000;

// happy-dom lays nothing out, so the page's width and its observers are the test's own.
let width = TWO_PANES;
const observers = new Set<() => void>();

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
	vi.stubGlobal(
		"ResizeObserver",
		class {
			constructor(private readonly onResize: () => void) {}
			observe() {
				observers.add(this.onResize);
			}
			disconnect() {
				observers.delete(this.onResize);
			}
		},
	);
	Object.defineProperty(document.body, "clientWidth", { configurable: true, get: () => width });
});
afterEach(cleanup);
afterAll(() => {
	Reflect.deleteProperty(document.body, "clientWidth");
	vi.unstubAllGlobals();
});

function resize(to: number) {
	width = to;
	act(() => {
		for (const onResize of [...observers]) onResize();
	});
}

const Form = () => <input aria-label="Name" />;

async function open(path: string, at: number, target: Target = "desktop") {
	width = at;
	const root = createRootRoute();
	const app = createRoute({ getParentRoute: () => root, id: "_app" });
	const vault = createRoute({
		getParentRoute: () => app,
		path: "/vault",
		component: VaultLayout,
	});
	const screens = [
		createRoute({ getParentRoute: () => vault, path: "/", component: () => <p>Overview</p> }),
		createRoute({ getParentRoute: () => vault, path: "$entryId", component: () => <p>Entry</p> }),
		createRoute({ getParentRoute: () => vault, path: "$entryId/edit", component: Form }),
		createRoute({ getParentRoute: () => vault, path: "new/$type", component: Form }),
	];
	const router = createRouter({
		routeTree: root.addChildren([app.addChildren([vault.addChildren(screens)])]),
		history: createMemoryHistory({ initialEntries: [path] }),
	});
	await act(async () => {
		render(
			<I18nProvider i18n={i18n}>
				<PlatformProvider platform={{ target } as unknown as Platform}>
					<RouterProvider router={router as never} />
				</PlatformProvider>
			</I18nProvider>,
		);
	});
}

it("keeps what's typed in a form when the window crosses the two-pane width", async () => {
	await open("/vault/e1/edit", TWO_PANES);
	expect(screen.getByText("The list")).toBeTruthy();
	fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Half-typed" } });

	resize(ONE_PANE);
	expect(screen.queryByText("The list")).toBeNull();
	expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Half-typed");

	resize(TWO_PANES);
	expect(screen.getByText("The list")).toBeTruthy();
	expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Half-typed");
});

it("shows the list, or what is open, in one pane", async () => {
	await open("/vault", ONE_PANE);
	expect(screen.getByText("The list")).toBeTruthy();
	expect(screen.queryByText("Overview")).toBeNull();
	cleanup();

	await open("/vault/e1", ONE_PANE);
	expect(screen.queryByText("The list")).toBeNull();
	expect(screen.getByText("Entry")).toBeTruthy();
});

// The list, with its own bar, is stubbed: the only one here is the open pane's.
const bar = () => document.querySelector("footer")?.textContent;

describe("the keys in the window's bottom corner", () => {
	it.each([
		["/vault/e1/edit", ONE_PANE],
		["/vault/new/login", ONE_PANE],
		["/vault/e1/edit", TWO_PANES],
		["/vault/new/login", TWO_PANES],
	])("%s at %i: Save and Lock", async (path, at) => {
		await open(path, at);
		expect(bar()).toBe("Ctrl+SSaveCtrl+LLock");
	});

	it.each(["/vault", "/vault/e1"])(
		"%s: Lock alone beside the list, no bar without it",
		async (path) => {
			await open(path, TWO_PANES);
			expect(bar()).toBe("Ctrl+LLock");

			resize(ONE_PANE);
			expect(bar()).toBeUndefined();
		},
	);

	it("shows no bar where the app hasn't got these keys", async () => {
		await open("/vault/e1/edit", TWO_PANES, "ios");
		expect(bar()).toBeUndefined();

		resize(ONE_PANE);
		expect(bar()).toBeUndefined();
	});
});
