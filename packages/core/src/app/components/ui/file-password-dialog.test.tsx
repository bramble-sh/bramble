/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ReauthFailedError } from "../../../vault/reauth";
import { FilePasswordDialog } from "./file-password-dialog";

// A file's password is its only defence once the file has left: held to the master password's
// rules, and once the file is written the user is asked to delete it when done.

const STRONG = "kX7#pQz!2vLm9wRt";

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
afterEach(cleanup);

function show({
	onDone,
	askMasterPassword,
}: {
	onDone?: () => void;
	askMasterPassword?: boolean;
} = {}) {
	const onSubmit = vi.fn(async (_password: string, _master: string) => {});
	const onClose = vi.fn();
	render(
		<I18nProvider i18n={i18n}>
			<FilePasswordDialog
				open
				onClose={onClose}
				onDone={onDone}
				title="Export"
				description="A file"
				submitLabel="Export"
				busyLabel="Exporting…"
				askMasterPassword={askMasterPassword}
				onSubmit={onSubmit}
			/>
		</I18nProvider>,
	);
	const enter = (password: string) => {
		for (const label of ["Password for the file", "Confirm password"]) {
			fireEvent.change(screen.getByLabelText(label), { target: { value: password } });
		}
	};
	const submit = () => screen.getByRole("button", { name: "Export" }) as HTMLButtonElement;
	return { onSubmit, onClose, enter, submit };
}

describe("the export file's password", () => {
	it("refuses one under 8 characters", async () => {
		const { onSubmit, enter, submit } = show();
		enter("seven77");
		fireEvent.click(submit());
		expect(await screen.findByText("Use at least 8 characters.")).toBeTruthy();
		expect(onSubmit).not.toHaveBeenCalled();
	});

	it("holds a weak one until the user says to use it anyway", async () => {
		const { onSubmit, enter, submit } = show();
		enter("password1");
		expect(
			await screen.findByText(
				"This password is weak. Anyone who gets this file could crack it offline.",
			),
		).toBeTruthy();
		expect(submit().disabled).toBe(true);
		fireEvent.submit(submit().closest("form") as HTMLFormElement);
		expect(onSubmit).not.toHaveBeenCalled();
		fireEvent.click(screen.getByText("Use this password anyway"));
		await waitFor(() => expect(submit().disabled).toBe(false));
		fireEvent.click(submit());
		await waitFor(() => expect(onSubmit).toHaveBeenCalledWith("password1", ""));
	});

	it("takes a strong one at once", async () => {
		const { onSubmit, enter, submit } = show();
		enter(STRONG);
		fireEvent.click(submit());
		await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(STRONG, ""));
		expect(screen.queryByText(/This password is weak/)).toBeNull();
	});
});

describe("once the file is written", () => {
	it("asks the user to delete it when done, and finishes only on Done", async () => {
		const onDone = vi.fn();
		const { onClose, enter, submit } = show({ onDone });
		enter(STRONG);
		fireEvent.click(submit());
		expect(
			await screen.findByText(
				"File saved. Delete it once you're done with it: anyone who gets a copy can keep guessing its password.",
			),
		).toBeTruthy();
		expect(onDone).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: "Done" }));
		expect(onDone).toHaveBeenCalledTimes(1);
		expect(onClose).not.toHaveBeenCalled();
	});

	it("opens again on the form, not the reminder", async () => {
		const ui = (open: boolean) => (
			<I18nProvider i18n={i18n}>
				<FilePasswordDialog
					open={open}
					onClose={() => {}}
					title="Export"
					description="A file"
					submitLabel="Export"
					busyLabel="Exporting…"
					onSubmit={async () => {}}
				/>
			</I18nProvider>
		);
		const view = render(ui(true));
		for (const label of ["Password for the file", "Confirm password"]) {
			fireEvent.change(screen.getByLabelText(label), { target: { value: STRONG } });
		}
		fireEvent.click(screen.getByRole("button", { name: "Export" }));
		fireEvent.click(await screen.findByRole("button", { name: "Done" }));
		view.rerender(ui(false));
		view.rerender(ui(true));
		expect(screen.getByLabelText("Password for the file")).toBeTruthy();
		expect(screen.queryByText(/^File saved/)).toBeNull();
	});

	it("closes on Done where nothing else is to happen", async () => {
		const { onClose, enter, submit } = show();
		enter(STRONG);
		fireEvent.click(submit());
		fireEvent.click(await screen.findByRole("button", { name: "Done" }));
		expect(onClose).toHaveBeenCalledTimes(1);
	});
});

it("says all of it in the user's language", async () => {
	const { messages } = await import("../../../locales/de/messages");
	i18n.load("de", messages);
	i18n.activate("de");
	try {
		render(
			<I18nProvider i18n={i18n}>
				<FilePasswordDialog
					open
					onClose={() => {}}
					title="Export"
					description="A file"
					submitLabel="Export"
					busyLabel="…"
					onSubmit={async () => {}}
				/>
			</I18nProvider>,
		);
		const [pw, again] = [
			...document.querySelectorAll<HTMLInputElement>('input[type="password"]'),
		] as [HTMLInputElement, HTMLInputElement];
		for (const field of [pw, again]) fireEvent.change(field, { target: { value: "password1" } });
		expect(await screen.findByText(/^Dieses Passwort ist schwach\./)).toBeTruthy();
		fireEvent.click(screen.getByRole("checkbox"));
		fireEvent.submit(pw.closest("form") as HTMLFormElement);
		expect(await screen.findByText(/^Datei gespeichert\. Löschen Sie sie/)).toBeTruthy();
	} finally {
		i18n.activate("en");
	}
});

describe("asking for the master password too", () => {
	const master = () => screen.getByLabelText("Master password");

	it("only asks when told to", () => {
		show();
		expect(screen.queryByLabelText("Master password")).toBeNull();
	});

	it("holds the export until it's typed, then hands it on with the file's own", async () => {
		const { onSubmit, enter, submit } = show({ askMasterPassword: true });
		enter(STRONG);
		expect(submit().disabled).toBe(true);
		fireEvent.submit(submit().closest("form") as HTMLFormElement);
		expect(onSubmit).not.toHaveBeenCalled();

		fireEvent.change(master(), { target: { value: "my-master" } });
		fireEvent.click(submit());
		await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(STRONG, "my-master"));
	});

	it("says a wrong one under its own field, not the file's", async () => {
		const { onSubmit, enter, submit } = show({ askMasterPassword: true });
		onSubmit.mockRejectedValueOnce(new ReauthFailedError("Incorrect master password"));
		fireEvent.change(master(), { target: { value: "guess" } });
		enter(STRONG);
		fireEvent.click(submit());
		expect(await screen.findByText("Incorrect master password")).toBeTruthy();
		expect(master().getAttribute("aria-invalid")).toBe("true");
		expect(screen.queryByText(/File saved/)).toBeNull();
	});
});
