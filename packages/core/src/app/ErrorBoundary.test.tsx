/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	Outlet,
	RouterProvider,
} from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { RouteError } from "./ErrorBoundary";
import { createAppRouter } from "./router";

// A screen that throws while rendering takes only its own place. Without a route error screen the
// router's root boundary replaced the whole app, header and all, with no way off that screen.

beforeAll(() => {
	i18n.loadAndActivate({ locale: "en", messages: {} });
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

describe("a screen that crashes", () => {
	it("gets the error screen in every route of the app's router", () => {
		expect(createAppRouter().options.defaultErrorComponent).toBe(RouteError);
	});

	it("leaves the rest of the app in place, and Try again brings it back", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		let broken = true;
		const root = createRootRoute({
			component: () => (
				<>
					<p>Header</p>
					<Outlet />
				</>
			),
		});
		const section = createRoute({
			getParentRoute: () => root,
			path: "/",
			component: () => {
				if (broken) throw new RangeError("Invalid time value");
				return <p>Security</p>;
			},
		});
		const router = createRouter({
			routeTree: root.addChildren([section]),
			history: createMemoryHistory({ initialEntries: ["/"] }),
			defaultErrorComponent: RouteError,
		});
		render(<RouterProvider router={router} />);

		expect(await screen.findByText("Something went wrong")).toBeTruthy();
		expect(screen.getByText("Header")).toBeTruthy();
		expect(screen.getByText("Invalid time value")).toBeTruthy();

		broken = false;
		fireEvent.click(screen.getByRole("button", { name: "Try again" }));
		expect(await screen.findByText("Security")).toBeTruthy();
		expect(screen.queryByText("Something went wrong")).toBeNull();
	});
});
