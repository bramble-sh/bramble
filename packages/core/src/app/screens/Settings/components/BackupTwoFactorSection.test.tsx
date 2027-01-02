/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { BackupTwoFactorState } from "../../../../backup/two-factor-setup";
import { type Platform, PlatformProvider } from "../../../../context/PlatformContext";
import type { CapabilityKey } from "../../../../flags";
import { keyFileLine } from "../../../../vault/key-file";
import { ReauthFailedError } from "../../../../vault/reauth";
import { SecondFactorError } from "../../../../vault/two-factor";
import type { TwoFactorRecord } from "../../../../vault/two-factor-records";
import { BackupTwoFactorSection } from "./BackupTwoFactorSection";

const caps = vi.hoisted(() => ({ over: {} as Partial<Record<string, boolean>> }));
vi.mock("../../../../context/PlatformContext", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../../context/PlatformContext")>();
	return {
		...actual,
		useCan: (cap: CapabilityKey) => {
			const real = actual.useCan(cap);
			return caps.over[cap] ?? real;
		},
	};
});

const hook = vi.hoisted(() => ({
	state: null as unknown,
	canAddKey: true,
	canAddKeyFile: true,
	addKeyFile: vi.fn(async (_password: string, _code: string, _given: string) => {}),
	addSecurityKey: vi.fn(async (_password: string, _label: string, _opts: unknown) => {}),
	remove: vi.fn(async (_setting: string) => {}),
	turnOn: vi.fn(async (_password: string) => {}),
	turnOff: vi.fn(async (_auth: unknown) => {}),
}));
vi.mock("../../../../hooks/useBackupTwoFactor", () => ({ useBackupTwoFactor: () => hook }));
const vault = vi.hoisted(() => ({ hasPasswordSlot: true }));
vi.mock("../../../../hooks/useVault", () => ({
	useVault: () => ({
		hasPasswordSlot: vault.hasPasswordSlot,
		hasRecoveryCode: true,
		unlockedWithRecoveryCode: false,
	}),
}));
const window_ = vi.hoisted(() => ({
	mustHandOff: false,
	canPopOut: false,
	handOff: vi.fn((_intent: unknown) => {}),
	onResume: undefined as ((intent: unknown) => void) | undefined,
}));
vi.mock("../../../hooks/useWebauthnHandoff", () => ({
	useWebauthnHandoff: (onResume?: (intent: unknown) => void) => {
		if (onResume) window_.onResume = onResume;
		return { mustHandOff: window_.mustHandOff, handOff: window_.handOff, openWindow: () => {} };
	},
}));
vi.mock("../../../hooks/usePopOut", () => ({
	usePopOut: () => ({ canPopOut: window_.canPopOut }),
}));

const KEY = {
	setting: "two-factor.factor:1",
	record: { kind: "security-key", label: "Blue key" },
} as TwoFactorRecord;
const FILE = {
	setting: "two-factor.factor:2",
	record: { kind: "key-file", code: "K7QM-0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV", label: "" },
} as TwoFactorRecord;
const OFF: BackupTwoFactorState = { vaultHasIt: false, on: false, waiting: null, factors: [] };

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
beforeEach(() => {
	hook.state = OFF;
});
afterEach(() => {
	cleanup();
	vi.clearAllMocks();
	caps.over = {};
	hook.canAddKey = true;
	hook.canAddKeyFile = true;
	vault.hasPasswordSlot = true;
	Object.assign(window_, { mustHandOff: false, canPopOut: false, onResume: undefined });
});

const exportBytes = vi.fn(async (_name: string, _bytes: Uint8Array, _type: string) => true);
async function mount(over: Partial<Platform> = {}) {
	const platform = {
		target: "chromium",
		shell: { exportBytes, scanQrFromActiveTab: async () => null },
		...over,
	} as unknown as Platform;
	const tree = () => (
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={platform}>
				<BackupTwoFactorSection />
			</PlatformProvider>
		</I18nProvider>
	);
	const { container } = render(tree());
	await act(async () => {});
	return container;
}
const button = (name: string) => screen.getByRole("button", { name });
const press = async (name: string) => {
	await act(async () => void fireEvent.click(button(name)));
};
const type = (label: string, value: string) =>
	fireEvent.change(screen.getByLabelText(label), { target: { value } });
const SWITCH = "Two-factor for backups";
const isOn = () => button(SWITCH).getAttribute("aria-pressed") === "true";

describe("where there is nothing to turn on", () => {
	it("isn't there with the feature off, or without a master password", async () => {
		hook.state = null;
		expect((await mount()).innerHTML).toBe("");
		cleanup();
		hook.state = OFF;
		vault.hasPasswordSlot = false;
		expect((await mount()).innerHTML).toBe("");
	});

	it("says the vault's own two-factor covers its backups", async () => {
		hook.state = { ...OFF, vaultHasIt: true, on: true };
		await mount();
		expect(screen.getByText("On for this vault, so its backups need it too")).toBeTruthy();
		expect(screen.queryByRole("button")).toBeNull();
	});
});

describe("turning it on with a key file", () => {
	const toCheck = async () => {
		await press(SWITCH);
		expect(isOn()).toBe(false);
		await press("Key file A file you save, or a code you write down");
		await waitFor(() => expect(screen.getByText("Save your key file")).toBeTruthy());
		await press("Save file");
		const [name, bytes] = exportBytes.mock.calls[0]!;
		const text = new TextDecoder().decode(bytes);
		await press("Continue");
		expect(screen.getByText("Check your key file")).toBeTruthy();
		return { name, text };
	};
	const give = async (text: string) => {
		type("Master password", "pw");
		await act(async () => {
			fireEvent.change(screen.getByTestId("key-file-input"), {
				target: { files: [new File([text], "key.txt")] },
			});
		});
	};

	it("saves it, then takes it back with the master password", async () => {
		await mount();
		const { name, text } = await toCheck();
		const code = /bramble-key-1 (\S+)/.exec(text)![1]!;
		expect(name).toBe(`bramble-key-${code.slice(0, 4)}.txt`);
		await give(text);
		await press("Continue");
		expect(hook.addKeyFile).toHaveBeenCalledWith("pw", code, text);
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("shows the same code after going back", async () => {
		await mount();
		const { text } = await toCheck();
		await press("Back");
		const shown = screen.getByRole("dialog").querySelector("code")!.textContent;
		expect(text).toContain(keyFileLine(shown!));
	});

	it("says which half was wrong, and stays", async () => {
		await mount();
		const { text } = await toCheck();
		await give(text);
		hook.addKeyFile.mockRejectedValueOnce(new SecondFactorError("other-key-file"));
		await press("Continue");
		expect(screen.getByText("That isn't the key file you just saved.")).toBeTruthy();
		hook.addKeyFile.mockRejectedValueOnce(new ReauthFailedError("Incorrect master password"));
		await press("Continue");
		expect(screen.getByText("Incorrect master password")).toBeTruthy();
		expect(screen.getByRole("dialog")).toBeTruthy();
	});

	it("takes the code from its QR code, where there's a camera", async () => {
		caps.over = { cameraScan: true };
		const code = "K7QM-0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV";
		const scan = vi.fn(async () => keyFileLine(code));
		await mount({ shell: { exportBytes, scanQrFromActiveTab: scan } as never });
		await toCheck();
		type("Master password", "pw");
		await press("Scan its code");
		await press("Continue");
		expect(hook.addKeyFile.mock.calls[0]?.[2]).toBe(keyFileLine(code));
	});

	it("asks for the file before anything else happens", async () => {
		await mount();
		await toCheck();
		type("Master password", "pw");
		await press("Continue");
		expect(screen.getByText("Choose your key file.")).toBeTruthy();
		expect(hook.addKeyFile).not.toHaveBeenCalled();
	});

	it("says so when the file can't be saved", async () => {
		exportBytes.mockRejectedValueOnce(new Error("disk full"));
		await mount();
		await press(SWITCH);
		await press("Key file A file you save, or a code you write down");
		await waitFor(() => expect(screen.getByText("Save your key file")).toBeTruthy());
		await press("Save file");
		expect(screen.getByText("Couldn't write the file.")).toBeTruthy();
	});
});

describe("turning it on with a security key", () => {
	it("adds it for the backups, not to the vault", async () => {
		await mount();
		await press(SWITCH);
		await press("Security key");
		expect(screen.getByText("A security key needs two taps.")).toBeTruthy();
		type("Key name (optional)", "Blue key");
		type("Master password", "pw");
		await press("Add key");
		expect(hook.addSecurityKey).toHaveBeenCalledWith("pw", "Blue key", {
			signal: expect.any(AbortSignal),
		});
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("goes on in a window where the popup would close, and picks up there", async () => {
		window_.mustHandOff = true;
		await mount();
		await press(SWITCH);
		await press("Security key");
		expect(window_.handOff).toHaveBeenCalledWith({
			webauthn: "backup-factor",
			factor: "security-key",
		});
		expect(screen.queryByRole("dialog")).toBeNull();
		act(() => window_.onResume?.({ webauthn: "backup-factor", factor: "security-key" }));
		expect(screen.getByText("Add a security key")).toBeTruthy();
	});

	it("does the same for a key file where a file picker closes the popup", async () => {
		window_.canPopOut = true;
		await mount();
		await press(SWITCH);
		await press("Key file A file you save, or a code you write down");
		expect(window_.handOff).toHaveBeenCalledWith({ webauthn: "backup-factor", factor: "key-file" });
	});
});

describe("while it's on", () => {
	beforeEach(() => {
		hook.state = { ...OFF, on: true, factors: [KEY, FILE] };
		hook.canAddKeyFile = false;
	});

	it("lists what opens a backup, and removes one", async () => {
		await mount();
		expect(isOn()).toBe(true);
		expect(screen.getByText("Blue key")).toBeTruthy();
		expect(screen.getByText("K7QM")).toBeTruthy();
		await press("Remove Blue key");
		await press("Remove");
		expect(hook.remove).toHaveBeenCalledWith(KEY.setting);
	});

	it("keeps the last one until it's turned off", async () => {
		hook.state = { ...OFF, on: true, factors: [KEY] };
		await mount();
		expect(screen.queryByRole("button", { name: "Remove Blue key" })).toBeNull();
		await press(SWITCH);
		expect(hook.turnOff).not.toHaveBeenCalled();
		type("Master password", "pw");
		await press("Turn off");
		expect(hook.turnOff).toHaveBeenCalledWith({ password: "pw" });
	});

	it("shows a wrong password under the switch, and Cancel backs out", async () => {
		await mount();
		await press(SWITCH);
		type("Master password", "no");
		hook.turnOff.mockRejectedValueOnce(new ReauthFailedError("Incorrect master password"));
		await press("Turn off");
		expect(screen.getByText("Incorrect master password")).toBeTruthy();
		await press("Cancel");
		expect(screen.queryByLabelText("Master password")).toBeNull();
	});

	it("offers only what can still be added", async () => {
		await mount();
		await press("Add another");
		expect(screen.getByRole("button", { name: "Security key" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: /^Key file/ })).toBeNull();
	});

	it.each([
		["password", "Waiting: unlock once with your master password"],
		["factor", "Waiting for a second factor"],
		["no-password", "Waiting: this vault has no master password"],
	] as const)("says what a backup waits for (%s)", async (waiting, words) => {
		hook.state = { ...OFF, on: true, waiting, factors: waiting === "factor" ? [] : [KEY] };
		vault.hasPasswordSlot = waiting !== "no-password";
		await mount();
		expect(screen.getByText(words)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Add a second factor" }) !== null).toBe(
			waiting === "factor",
		);
	});
});

it("comes back on with the second factors it had", async () => {
	hook.state = { ...OFF, factors: [KEY] };
	await mount();
	expect(screen.queryByText("Blue key")).toBeNull();
	await press(SWITCH);
	expect(screen.getByText("Blue key")).toBeTruthy();
	type("Master password", "pw");
	await press("Turn on");
	expect(hook.turnOn).toHaveBeenCalledWith("pw");
});
