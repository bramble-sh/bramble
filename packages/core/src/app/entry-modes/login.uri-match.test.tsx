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
			<form onSubmit={methods.handleSubmit(onSubmit)} noValidate>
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

function openSettings() {
	const button = screen.getByRole("button", { name: "Match detection" });
	if (button.getAttribute("aria-expanded") !== "true") {
		fireEvent.click(button);
	}
}

function openMoreOptions() {
	openSettings();
	const toggle = screen.getByRole("button", { name: /More options/i });
	if (toggle.getAttribute("aria-expanded") !== "true") {
		fireEvent.click(toggle);
	}
}

function selectRadio(name: RegExp) {
	fireEvent.click(screen.getByRole("radio", { name }));
}

describe("login URI match UI", () => {
	it("shows merged default/baseDomain unless entry has legacy subdomainMatch, and toggles rule tags", () => {
		mountForm(baseEntry);
		const urlInput = screen.getByLabelText("Website URL") as HTMLInputElement;
		expect(urlInput.type).toBe("url");

		openSettings();
		expect(screen.getAllByRole("radio", { name: /Anywhere on the site/i })).toHaveLength(1);
		expect(screen.queryByRole("radio", { name: /^Default/i })).toBeNull();

		selectRadio(/On this host only/i);
		expect(screen.getByText("Host")).toBeTruthy();

		selectRadio(/This domain and its subdomains/i);
		expect(screen.getByText("Subdomains")).toBeTruthy();
		expect(urlInput.type).toBe("url");
		expect(
			screen.getByRole("button", { name: /More options/i }).getAttribute("aria-expanded"),
		).toBe("false");

		openMoreOptions();
		selectRadio(/On this exact address/i);
		expect(screen.getByText("Exact")).toBeTruthy();
		expect(urlInput.type).toBe("url");

		selectRadio(/On addresses that start with this/i);
		expect(screen.getByText("Starts with")).toBeTruthy();
		expect(urlInput.type).toBe("text");

		selectRadio(/On addresses matching a pattern/i);
		expect(screen.getAllByText("Regular expression").length).toBeGreaterThanOrEqual(1);
		expect(urlInput.type).toBe("text");

		cleanup();
		mountForm({ ...baseEntry, subdomainMatch: "exact" });
		openSettings();
		expect(screen.getByRole("radio", { name: /^Default/i })).toBeTruthy();
		expect(screen.getByRole("radio", { name: /Anywhere on the site/i })).toBeTruthy();
	});

	it("blocks submit on invalid regex and clears error when switching away", async () => {
		const { onSubmit } = mountForm(baseEntry);
		const urlInput = screen.getByLabelText("Website URL");

		fireEvent.change(urlInput, { target: { value: "[unclosed" } });
		openMoreOptions();
		selectRadio(/On addresses matching a pattern/i);
		await waitFor(() => {
			expect(screen.getByText("Invalid regular expression.")).toBeTruthy();
		});

		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(onSubmit).not.toHaveBeenCalled());

		selectRadio(/On this host only/i);
		await waitFor(() => {
			expect(screen.queryByText("Invalid regular expression.")).toBeNull();
		});

		fireEvent.change(urlInput, { target: { value: "https://example.com" } });
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
	});

	it("saves a website typed without https://", async () => {
		const { onSubmit } = mountForm(baseEntry);
		const urlInput = screen.getByLabelText("Website URL");
		fireEvent.change(urlInput, { target: { value: "amctheatres.com" } });
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
		expect(onSubmit.mock.calls[0]![0].urls[0].value).toBe("amctheatres.com");
	});

	it("says why a website can't be saved, until it can", async () => {
		const { onSubmit } = mountForm(baseEntry);
		const urlInput = screen.getByLabelText("Website URL");
		fireEvent.change(urlInput, { target: { value: "not a website" } });
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		const error = await screen.findByText("Enter a website, like example.com");
		expect(onSubmit).not.toHaveBeenCalled();
		expect(document.activeElement).toBe(urlInput);
		expect(urlInput.getAttribute("aria-describedby")).toBe(error.id);

		fireEvent.change(urlInput, { target: { value: "example.com" } });
		await waitFor(() => expect(screen.queryByText("Enter a website, like example.com")).toBeNull());
		fireEvent.change(urlInput, { target: { value: "" } });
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

	it("shows match badges, skips open button for regex, and ignores prototype keys in LoginDetail", () => {
		const Detail = loginMode.Detail;
		const entry: LoginEntry = {
			...baseEntry,
			id: "e1",
			urls: [
				"https://default.example",
				"https://pinned.example",
				"^https://regex\\.example/",
				"toString",
			],
			urlMatches: {
				"https://pinned.example": "exact",
				"^https://regex\\.example/": "regex",
			},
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
		expect(screen.getByText("Regular expression")).toBeTruthy();
		expect(screen.getByText("toString")).toBeTruthy();
		const links = screen.queryAllByRole("link");
		expect(links.some((a) => (a.getAttribute("href") ?? "").includes("regex"))).toBe(false);
	});
});
