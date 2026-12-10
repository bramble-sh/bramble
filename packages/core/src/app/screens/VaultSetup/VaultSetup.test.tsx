/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../../context/PlatformContext";
import type { VaultColor } from "../../../vault/vault-colors";
import { VaultSetup } from "./VaultSetup";

const STRONG = "Zx9-mQ2-vLp7-wK4-tR8";

function mount({ adding = false, newColor }: { adding?: boolean; newColor?: VaultColor } = {}) {
	const onCreate = vi.fn(async (_pw: string, _label: string, _color: VaultColor | undefined) => {});
	const onBack = vi.fn();
	render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={{} as unknown as Platform}>
				<VaultSetup
					mode="create"
					onModeChange={() => {}}
					onCreate={onCreate}
					adding={adding}
					vaultCount={adding ? 2 : undefined}
					newColor={newColor}
					onBack={adding ? onBack : undefined}
				/>
			</PlatformProvider>
		</I18nProvider>,
	);
	return { onCreate, onBack };
}

function fillPasswords() {
	fireEvent.change(screen.getByLabelText("Master password"), { target: { value: STRONG } });
	fireEvent.change(screen.getByLabelText("Confirm master password"), { target: { value: STRONG } });
}

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
afterEach(cleanup);

it("adds a vault in a colour no other vault has, unless another is picked", async () => {
	const { onCreate } = mount({ adding: true, newColor: "leaf" });
	expect(screen.getByRole("radio", { name: "Leaf" }).getAttribute("aria-checked")).toBe("true");
	fireEvent.change(screen.getByLabelText(/Vault name/), { target: { value: "Work" } });
	fillPasswords();
	fireEvent.click(screen.getByRole("button", { name: "Create vault" }));
	await waitFor(() => expect(onCreate).toHaveBeenCalledWith(STRONG, "Work", "leaf"));
});

it("adds a vault in the colour picked", async () => {
	const { onCreate } = mount({ adding: true, newColor: "leaf" });
	fireEvent.click(screen.getByRole("radio", { name: "Honey" }));
	fillPasswords();
	fireEvent.click(screen.getByRole("button", { name: "Create vault" }));
	await waitFor(() => expect(onCreate).toHaveBeenCalledWith(STRONG, "", "honey"));
});

it("asks no name or colour of the first vault, whose colour the welcome screen picked", async () => {
	const { onCreate } = mount();
	expect(screen.queryByRole("radiogroup")).toBeNull();
	expect(screen.queryByLabelText(/Vault name/)).toBeNull();
	fillPasswords();
	fireEvent.click(screen.getByRole("button", { name: "Create vault" }));
	await waitFor(() => expect(onCreate).toHaveBeenCalledWith(STRONG, "", undefined));
});

it("cancels with Cancel or Escape, but leaves Escape to a dialog that is open", () => {
	const { onBack } = mount({ adding: true, newColor: "leaf" });
	fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
	expect(onBack).toHaveBeenCalledTimes(1);
	fireEvent.keyDown(window, { key: "Escape" });
	expect(onBack).toHaveBeenCalledTimes(2);

	const dialog = document.createElement("div");
	dialog.setAttribute("aria-modal", "true");
	document.body.append(dialog);
	fireEvent.keyDown(window, { key: "Escape" });
	expect(onBack).toHaveBeenCalledTimes(2);
	dialog.remove();
});

it("refuses a master password under 8 characters, and holds a weak one until the user says so", async () => {
	const { onCreate } = mount();
	const enter = (pw: string) => {
		fireEvent.change(screen.getByLabelText("Master password"), { target: { value: pw } });
		fireEvent.change(screen.getByLabelText("Confirm master password"), { target: { value: pw } });
	};
	const create = screen.getByRole("button", { name: "Create vault" }) as HTMLButtonElement;
	enter("seven77");
	fireEvent.click(create);
	expect(await screen.findByText("Use at least 8 characters.")).toBeTruthy();

	enter("password1");
	expect(
		await screen.findByText(
			"This password is weak. Anyone who gets your vault file could crack it offline.",
		),
	).toBeTruthy();
	expect(create.disabled).toBe(true);
	fireEvent.click(screen.getByText("Use this password anyway"));
	await waitFor(() => expect(create.disabled).toBe(false));
	fireEvent.click(create);
	await waitFor(() => expect(onCreate).toHaveBeenCalledWith("password1", "", undefined));
});
