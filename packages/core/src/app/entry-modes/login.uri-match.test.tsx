/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { type FieldValues, FormProvider, useForm } from "react-hook-form";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../context/PlatformContext";
import type { LoginEntry, LoginEntryData } from "../../hooks/useVault";
import { loginMode } from "./login";

vi.mock("../../hooks/usePrefs", () => ({ usePrefs: () => ({ prefs: {} }) }));
vi.mock("../../hooks/useAliasProvider", () => ({ useAliasProvider: () => ({ enabled: false }) }));

afterEach(cleanup);

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});

const baseEntry: LoginEntryData = {
	type: "login",
	name: "Example",
	urls: ["https://example.com"],
	username: "alice",
	password: "secret",
};

function FormHost({
	entry,
	onSubmit,
}: {
	entry?: LoginEntryData;
	onSubmit: (values: FieldValues) => void;
}) {
	const methods = useForm<FieldValues>({
		defaultValues: entry ? loginMode.toForm(entry) : loginMode.emptyForm({}),
	});
	const Fields = loginMode.Fields;
	return (
		<FormProvider {...methods}>
			<form onSubmit={methods.handleSubmit(onSubmit)}>
				<Fields />
				<button type="submit">Save</button>
			</form>
		</FormProvider>
	);
}

function mountForm(entry?: LoginEntryData) {
	const onSubmit = vi.fn();
	const platform = {
		shell: { getCurrentTabOrigin: vi.fn(async () => null) },
	} as unknown as Platform;
	render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={platform}>
				<FormHost entry={entry} onSubmit={onSubmit} />
			</PlatformProvider>
		</I18nProvider>,
	);
	return { onSubmit };
}

function selectMatchMode(optionLabel: string) {
	fireEvent.click(screen.getByLabelText("Match detection"));
	fireEvent.click(screen.getByRole("option", { name: optionLabel }));
}

describe("login URI match UI", () => {
	it("shows the native-app warning for exact, startsWith, and regex only", () => {
		mountForm(baseEntry);
		const urlInput = screen.getByLabelText("Website URL") as HTMLInputElement;
		const warning = () =>
			screen.queryByText(
				"Only matches in the browser extension. Native apps will not suggest this URL.",
			);

		expect(warning()).toBeNull();
		expect(urlInput.type).toBe("url");

		for (const label of ["Base domain", "Host", "Never"]) {
			selectMatchMode(label);
			expect(warning()).toBeNull();
			expect(urlInput.type).toBe("url");
		}

		selectMatchMode("Exact");
		expect(warning()).not.toBeNull();
		expect(urlInput.type).toBe("url");

		selectMatchMode("Starts with");
		expect(warning()).not.toBeNull();
		expect(urlInput.type).toBe("text");

		selectMatchMode("Regular expression");
		expect(warning()).not.toBeNull();
		expect(urlInput.type).toBe("text");

		fireEvent.click(screen.getByLabelText("Match detection"));
		expect(
			screen.getByRole("option", { name: "Regular expression" }).getAttribute("aria-selected"),
		).toBe("true");
		fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
		expect(screen.queryByRole("listbox")).toBeNull();
	});

	it("blocks submit on invalid regex and clears error when switching away", async () => {
		const { onSubmit } = mountForm(baseEntry);
		const urlInput = screen.getByLabelText("Website URL");

		fireEvent.change(urlInput, { target: { value: "[unclosed" } });
		selectMatchMode("Regular expression");
		await waitFor(() => {
			expect(screen.getByText("Invalid regular expression.")).toBeTruthy();
		});

		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(onSubmit).not.toHaveBeenCalled());

		selectMatchMode("Host");
		await waitFor(() => {
			expect(screen.queryByText("Invalid regular expression.")).toBeNull();
		});

		fireEvent.change(urlInput, { target: { value: "https://example.com" } });
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
	});

	it("shows legacy Subdomain match select only when entry already has subdomainMatch", () => {
		mountForm(baseEntry);
		fireEvent.click(screen.getByRole("button", { name: /Advanced/i }));
		expect(screen.queryByLabelText("Subdomain match")).toBeNull();

		cleanup();
		mountForm({ ...baseEntry, subdomainMatch: "exact" });
		fireEvent.click(screen.getByRole("button", { name: /Advanced/i }));
		expect(screen.getByLabelText("Subdomain match")).toBeTruthy();
	});

	it("shows match badges in LoginDetail and ignores prototype keys", () => {
		const Detail = loginMode.Detail;
		const entry: LoginEntry = {
			...baseEntry,
			id: "e1",
			urls: ["https://default.example", "https://pinned.example", "toString"],
			urlMatches: { "https://pinned.example": "exact" },
		};
		const platform = {
			shell: { openExternal: vi.fn() },
		} as unknown as Platform;
		render(
			<I18nProvider i18n={i18n}>
				<PlatformProvider platform={platform}>
					<Detail entry={entry} copied={null} copy={vi.fn()} />
				</PlatformProvider>
			</I18nProvider>,
		);
		expect(screen.getByText("Exact")).toBeTruthy();
		expect(screen.getByText("toString")).toBeTruthy();
	});
});
