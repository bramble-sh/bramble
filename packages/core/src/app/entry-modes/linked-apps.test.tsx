/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { type FieldValues, FormProvider, useForm } from "react-hook-form";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { InstalledApp, ShellAdapter } from "../../adapters/shell";
import { type Platform, PlatformProvider } from "../../context/PlatformContext";
import type { Entry } from "../../hooks/useVault";
import { loginMode } from "./login";

// #438: the apps a login is linked to are listed as apps, not websites. On Android an installed
// one shows its icon and name, and opens.

vi.mock("../../hooks/usePrefs", () => ({ usePrefs: () => ({ prefs: {} }) }));
vi.mock("../../hooks/useAliasProvider", () => ({ useAliasProvider: () => ({ enabled: false }) }));

afterEach(cleanup);

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});

const BLUESKY = "androidapp://xyz.blueskyweb.app";
const ICON = "data:image/png;base64,AAAA";

const login = (urls: string[]) =>
	({ id: "l1", type: "login", name: "Bluesky", urls, username: "", password: "" }) as Entry;

/** Android's side of the shell, with these apps installed. */
function android(installed: Record<string, InstalledApp>) {
	return {
		installedApp: vi.fn(async (name: string) => installed[name] ?? null),
		openApp: vi.fn(async () => {}),
	};
}

async function show(urls: string[], shell: Partial<ShellAdapter> = {}) {
	const copy = vi.fn();
	const Detail = loginMode.Detail;
	await act(async () => {
		render(
			<I18nProvider i18n={i18n}>
				<PlatformProvider platform={{ target: "android", shell } as unknown as Platform}>
					<Detail entry={login(urls)} copied={null} copy={copy} />
				</PlatformProvider>
			</I18nProvider>,
		);
	});
	return copy;
}

describe("a login's linked apps", () => {
	it("are listed apart from its websites", async () => {
		await show(["https://bsky.app", BLUESKY]);
		expect(screen.getByText("Website")).toBeTruthy();
		expect(screen.getByText("Linked app")).toBeTruthy();
		expect(screen.getAllByRole("button", { name: "Copy website" })).toHaveLength(1);
		expect(screen.getAllByRole("button", { name: "Copy linked app" })).toHaveLength(1);
	});

	it("leave no website label when there are only apps", async () => {
		await show([BLUESKY, "iosapp://xyz.blueskyweb.app"]);
		expect(screen.queryByText(/^Websites?$/)).toBeNull();
		expect(screen.getByText("Linked apps")).toBeTruthy();
	});

	it("show an installed app's icon and name, and open it", async () => {
		const shell = android({ "xyz.blueskyweb.app": { name: "Bluesky", icon: ICON } });
		await show([BLUESKY], shell);
		const open = screen.getByRole("button", { name: "Open Bluesky" });
		expect(open.textContent).toBe("Bluesky");
		expect(open.querySelector("img")?.getAttribute("src")).toBe(ICON);
		fireEvent.click(open);
		expect(shell.openApp).toHaveBeenCalledWith("xyz.blueskyweb.app");
	});

	it("open an app without copying it", async () => {
		const shell = android({ "xyz.blueskyweb.app": { name: "Bluesky", icon: ICON } });
		const copy = await show([BLUESKY], shell);
		fireEvent.click(screen.getByText("Bluesky"));
		expect(copy).not.toHaveBeenCalled();
	});

	it("show the package name of one that isn't installed, and copy the saved address", async () => {
		const copy = await show([BLUESKY], android({}));
		expect(screen.queryByRole("button", { name: /^Open/ })).toBeNull();
		fireEvent.click(screen.getByText("xyz.blueskyweb.app"));
		expect(copy).toHaveBeenCalledWith("linked-app", BLUESKY);
	});

	it("show the package name where apps can't be opened", async () => {
		await show([BLUESKY]);
		expect(screen.getByText("xyz.blueskyweb.app")).toBeTruthy();
		expect(screen.queryByRole("button", { name: /^Open/ })).toBeNull();
	});

	it("never look up another platform's app", async () => {
		const shell = android({ "xyz.blueskyweb.app": { name: "Bluesky", icon: ICON } });
		await show(["iosapp://xyz.blueskyweb.app"], shell);
		expect(shell.installedApp).not.toHaveBeenCalled();
		expect(screen.getByText("xyz.blueskyweb.app")).toBeTruthy();
	});

	it("go back to the package name when the app is gone by the time it's opened", async () => {
		const shell = android({ "xyz.blueskyweb.app": { name: "Bluesky", icon: ICON } });
		shell.openApp.mockRejectedValue(new Error("not installed"));
		await show([BLUESKY], shell);
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Open Bluesky" }));
		});
		expect(screen.getByText("xyz.blueskyweb.app")).toBeTruthy();
		expect(screen.queryByRole("button", { name: /^Open/ })).toBeNull();
	});
});

describe("a login's subtitle", () => {
	it("is its first website, never an app", () => {
		expect(loginMode.detailSubtitle?.(login([BLUESKY, "https://bsky.app"]))).toBe(
			"https://bsky.app",
		);
		expect(loginMode.detailSubtitle?.(login([BLUESKY]))).toBeUndefined();
	});
});

describe("the login editor", () => {
	function Host({ urls }: { urls: string[] }) {
		const methods = useForm<FieldValues>({
			defaultValues: { ...loginMode.emptyForm({}), urls: urls.map((value) => ({ value })) },
		});
		const Fields = loginMode.Fields;
		return (
			<FormProvider {...methods}>
				<Fields />
			</FormProvider>
		);
	}

	const show = async (urls: string[]) => {
		const shell = { getCurrentTabOrigin: async () => null };
		await act(async () => {
			render(
				<I18nProvider i18n={i18n}>
					<PlatformProvider platform={{ shell } as unknown as Platform}>
						<Host urls={urls} />
					</PlatformProvider>
				</I18nProvider>,
			);
		});
	};

	it("labels a linked app as one", async () => {
		await show(["https://bsky.app", BLUESKY]);
		expect((screen.getByLabelText("Website URL") as HTMLInputElement).value).toBe(
			"https://bsky.app",
		);
		expect((screen.getByLabelText("Linked app") as HTMLInputElement).value).toBe(BLUESKY);
	});

	it("names the app when a certificate comes first in its address", async () => {
		await show(["android://AAbb==@xyz.blueskyweb.app"]);
		expect(
			(screen.getByLabelText("Linked app: xyz.blueskyweb.app") as HTMLInputElement).value,
		).toBe("android://AAbb==@xyz.blueskyweb.app");
	});
});
