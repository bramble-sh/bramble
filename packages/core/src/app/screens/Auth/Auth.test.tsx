/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { DesktopPickSession } from "../../../adapters/desktop-link";
import { SecurityKeyError, type SecurityKeyPinAdapter } from "../../../adapters/security-key";
import { type Platform, PlatformProvider } from "../../../context/PlatformContext";
import { clearOverrides, setOverride } from "../../../dev-flags";
import {
	type SecondFactor,
	SecondFactorError,
	type SecondFactors,
} from "../../../vault/two-factor";
import { Auth } from "./Auth";

// The unlock screen with a security key plugged in, where Bramble asks for its PIN itself.

const h = vi.hoisted(() => ({
	show: vi.fn(),
	lock: vi.fn(async () => {}),
	unlock: vi.fn(async (_password: string, _vaultId?: string, _factor?: SecondFactor) => {}),
	unlockWithWebauthnKey: vi.fn(async (_opts?: { pin?: string }) => {}),
	unlockWithRecoveryCode: vi.fn(async (_code: string) => {}),
}));
const vault = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));
const popup = vi.hoisted(() => ({ canPopOut: false, mustHandOff: false, openWindow: vi.fn() }));
const keys = vi.hoisted(() => ({ reachable: true }));
const prefs = vi.hoisted(() => ({ biometricAutoPrompt: false }));
const handedOver = vi.hoisted(() => ({ draft: undefined as unknown }));
const picked = vi.hoisted(() => ({ id: "v1" }));

vi.mock("../../../hooks/useVault", () => ({
	useVaultActions: () => ({ lock: h.lock }),
	useVault: () => ({
		hasVault: true,
		lockedByUser: false,
		hasPasswordSlot: true,
		hasWebauthnSlot: true,
		webauthnKeys: [],
		hasRecoveryCode: false,
		biometricEnabled: false,
		biometricAvailable: false,
		biometryType: "biometric",
		biometryEnrolled: false,
		biometricSessionOnly: false,
		rearmBiometric: async () => {},
		refreshBiometric: async () => {},
		vaultError: null,
		olderVaultFile: null,
		secondFactors: null,
		...h,
		...vault.state,
	}),
}));
vi.mock("../../components/ui/toast", () => ({ useToast: () => ({ show: h.show }) }));
vi.mock("../../../hooks/usePrefs", () => ({ usePrefs: () => ({ prefs }) }));
vi.mock("../../../hooks/useVaultRegistry", () => ({
	useVaultRegistry: () => ({
		vaults: [{ id: "v1", label: "Personal", number: 1 }],
		activeId: picked.id,
		clearSelection: () => {},
	}),
}));
vi.mock("../../../hooks/useSshAgentRequests", () => ({
	useSshAgentRequests: () => ({ current: null }),
}));
vi.mock("../../components/SshAgentRequests", () => ({
	SshAgentRequestLine: ({ unlocking }: { unlocking: boolean }) => (unlocking ? "unlocking" : null),
}));
vi.mock("../../hooks/usePopOut", () => ({
	usePopOut: () => ({
		canPopOut: popup.canPopOut,
		takeInitialDraft: () => {
			const { draft } = handedOver;
			handedOver.draft = undefined;
			return draft;
		},
	}),
}));
vi.mock("../../hooks/useWebauthnHandoff", async (importOriginal) => {
	const real = await importOriginal<typeof import("../../hooks/useWebauthnHandoff")>();
	return {
		useWebauthnHandoff: (...args: Parameters<typeof real.useWebauthnHandoff>) => ({
			...real.useWebauthnHandoff(...args),
			...popup,
		}),
	};
});
vi.mock("../../hooks/useWebauthnUnlock", () => ({ useWebauthnUnlock: () => keys.reachable }));

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
});
afterEach(() => {
	cleanup();
	clearOverrides();
	h.show.mockClear();
	h.lock.mockClear();
	h.unlock.mockReset();
	h.unlockWithWebauthnKey.mockReset();
	h.unlockWithRecoveryCode.mockReset();
	vault.state = {};
	popup.canPopOut = false;
	popup.mustHandOff = false;
	popup.openWindow.mockReset();
	keys.reachable = true;
	prefs.biometricAutoPrompt = false;
	handedOver.draft = undefined;
	picked.id = "v1";
});

async function mount(
	keyPin: Partial<SecurityKeyPinAdapter> | null = {},
	desktopLink?: ReturnType<typeof linked> & { entries?: () => Promise<unknown> },
) {
	const securityKeyPin: SecurityKeyPinAdapter | null = keyPin && {
		onStatus: () => () => {},
		keyPresent: async () => true,
		cancel: async () => {},
		...keyPin,
	};
	const platform = {
		target: "desktop",
		shell: { appName: "Bramble" },
		desktopLink,
		securityKeyPin,
	} as unknown as Platform;
	const tree = () => (
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={platform}>
				<Auth />
			</PlatformProvider>
		</I18nProvider>
	);
	let rerender!: ReturnType<typeof render>["rerender"];
	await act(async () => {
		rerender = render(tree()).rerender;
	});
	return () => act(async () => rerender(tree()));
}

function linked() {
	setOverride("severalVaults", true);
	const pickSession = vi.fn(async (): Promise<DesktopPickSession> => "open");
	return {
		pickSession,
		status: vi.fn(async () => ({ paired: true, permitted: true })),
		pickLogin: vi.fn(async () => true),
		unlockGroup: vi.fn(async () => true),
		lockGroup: vi.fn(async () => {
			pickSession.mockResolvedValue("approved");
			return true;
		}),
	};
}

describe("Autofill with the desktop session", () => {
	it.each([
		["quickSelected", "selected"],
		["quickAll", "all"],
	] as const)("leaves %s authentication in the desktop app", async (state, scope) => {
		const link = linked();
		link.pickSession.mockResolvedValue(state);
		await mount(null, link);
		const request = screen.getByRole("button", { name: `Unlock ${scope} vaults on desktop` });
		expect(screen.getByText("Choose how to unlock in the desktop app.")).toBeTruthy();
		expect(link.unlockGroup).not.toHaveBeenCalled();
		await act(async () => {
			fireEvent.click(request);
		});
		expect(link.unlockGroup).toHaveBeenCalledOnce();
		expect(link.pickLogin).not.toHaveBeenCalled();
		expect(h.unlock).not.toHaveBeenCalled();
		expect(screen.getByText("Locked")).toBeTruthy();
	});

	it.each([
		["unlockAll", "all"],
		["unlockSelected", "selected"],
	] as const)(
		"asks the desktop to unlock %s without filling or opening the browser copy",
		async (state, scope) => {
			const link = linked();
			link.pickSession.mockResolvedValue(state);
			await mount(null, link);
			const name = `Unlock ${scope} vaults with common password`;
			const button = screen.getByRole("button", { name });
			expect(document.getElementById(button.getAttribute("aria-describedby")!)?.textContent).toBe(
				"Enter the common password in the desktop app.",
			);
			expect(link.unlockGroup).not.toHaveBeenCalled();
			await act(async () => {
				fireEvent.click(button);
			});
			expect(link.unlockGroup).toHaveBeenCalledOnce();
			expect(link.pickLogin).not.toHaveBeenCalled();
			expect(h.unlock).not.toHaveBeenCalled();
			expect(screen.getByText("Locked")).toBeTruthy();
			link.pickSession.mockResolvedValue("open");
			fireEvent.focus(window);
			await screen.findByText("Unlocked on this computer");
			expect(screen.queryByRole("button", { name })).toBeNull();
		},
	);

	it("waits for approval even when the desktop vaults are open", async () => {
		const link = linked();
		link.pickSession.mockResolvedValue("confirm");
		const entries = vi.fn();
		await mount(null, { ...link, entries });
		fireEvent.click(screen.getByRole("button", { name: "Unlock browser vaults" }));
		await screen.findByText("Approve access in the desktop app.");
		expect(screen.getByText("Locked")).toBeTruthy();
		expect(link.unlockGroup).toHaveBeenCalledOnce();
		expect(entries).not.toHaveBeenCalled();
		expect(link.pickLogin).not.toHaveBeenCalled();
		expect(h.unlock).not.toHaveBeenCalled();
	});

	it("keeps the browser locked when the desktop declines the request", async () => {
		const link = linked();
		link.pickSession.mockResolvedValue("unlockAll");
		link.unlockGroup.mockRejectedValueOnce(new Error("offline"));
		await mount(null, link);
		await act(async () => {
			fireEvent.click(
				screen.getByRole("button", { name: "Unlock all vaults with common password" }),
			);
		});
		expect(h.show).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
		expect(screen.getByText("Locked")).toBeTruthy();
		expect(link.pickLogin).not.toHaveBeenCalled();
	});

	it("discards a late desktop list after the approved group locks", async () => {
		const link = linked();
		link.pickSession.mockResolvedValue("manage:one");
		let finish!: (value: unknown) => void;
		const entries = vi.fn(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		);
		await mount(null, { ...link, entries });
		await screen.findByText("All vaults");
		expect(entries).toHaveBeenCalledWith("manage:one", { kind: "list" });
		link.pickSession.mockResolvedValue("approved");
		fireEvent.focus(window);
		await screen.findByText("Locked");
		await act(async () =>
			finish({ kind: "list", vaults: [{ id: "v1", name: "Hidden family", rows: [] }] }),
		);
		expect(screen.queryByText("Hidden family")).toBeNull();
		expect(screen.queryByText("All vaults")).toBeNull();
	});

	it("can fill from an authorized session without opening the browser copy", async () => {
		const link = linked();
		link.pickSession.mockResolvedValueOnce("approved");
		await mount(null, link);
		expect(screen.getByText("Locked")).toBeTruthy();
		fireEvent.focus(window);
		await screen.findByText("Unlocked on this computer");
		expect(document.querySelector('input[type="password"]')).toBeNull();
		expect(link.pickLogin).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: "Fill from desktop" }));
		expect(link.pickLogin).toHaveBeenCalledOnce();
		link.pickSession.mockResolvedValue("approved");
		fireEvent.focus(window);
		await screen.findByText("Locked");
		expect(document.querySelector('input[type="password"]')).toBeTruthy();
		expect(h.unlock).not.toHaveBeenCalled();
	});

	it("ends the browser grant, locks the local copy and ignores a late open reply", async () => {
		const link = linked();
		await mount(null, link);
		let resolve!: (value: DesktopPickSession) => void;
		link.pickSession.mockReturnValueOnce(
			new Promise((done) => {
				resolve = done;
			}),
		);
		fireEvent.focus(window);
		fireEvent.click(screen.getByRole("button", { name: "Lock browser vaults" }));
		await screen.findByText("Locked");
		await act(async () => resolve("open"));
		expect(link.lockGroup).toHaveBeenCalledOnce();
		expect(h.lock).toHaveBeenCalledOnce();
		expect(screen.queryByText("Unlocked on this computer")).toBeNull();
	});

	it("reports a local lock failure even when the desktop revoked access", async () => {
		const link = linked();
		await mount(null, link);
		h.lock.mockRejectedValueOnce(new Error("locked storage"));
		fireEvent.click(screen.getByRole("button", { name: "Lock browser vaults" }));
		await screen.findByText("Locked");
		expect(link.lockGroup).toHaveBeenCalledOnce();
		expect(h.show).toHaveBeenCalledWith({
			message: "Could not lock the browser vaults. Try again.",
			variant: "error",
		});
	});

	it.each([true, false])(
		"retries a late desktop connection only while paired (%s)",
		async (paired) => {
			vi.useFakeTimers();
			try {
				const link = linked();
				link.status.mockResolvedValue({ paired, permitted: true });
				link.pickSession.mockResolvedValueOnce("unavailable");
				await mount(null, link);
				expect(screen.getByText("Locked")).toBeTruthy();
				await act(async () => {
					await vi.advanceTimersByTimeAsync(4100);
				});
				expect(link.pickSession).toHaveBeenCalledTimes(paired ? 2 : 1);
				expect(Boolean(screen.queryByText("Unlocked on this computer"))).toBe(paired);
				expect(link.pickLogin).not.toHaveBeenCalled();
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it("keeps the original unlock methods available", async () => {
		await mount(null, linked());
		fireEvent.click(screen.getByRole("button", { name: "Unlock browser vault separately" }));
		expect(screen.getByText("Locked")).toBeTruthy();
		expect(document.querySelector('input[type="password"]')).toBeTruthy();
	});

	it("hides desktop actions when access ends or the link goes away", async () => {
		const link = linked();
		await mount(null, link);
		link.pickSession.mockRejectedValue(new Error("offline"));
		fireEvent.focus(window);
		await screen.findByText("Locked");
		expect(screen.queryByText("Fill from desktop")).toBeNull();
	});

	it("never asks for a session with severalVaults off", async () => {
		const link = linked();
		setOverride("severalVaults", false);
		await mount(null, link);
		expect(link.pickSession).not.toHaveBeenCalled();
		expect(screen.queryByText("Fill from desktop")).toBeNull();
	});
});

const pressUnlock = () =>
	act(async () => {
		fireEvent.submit(screen.getByLabelText("Security key PIN").closest("form")!);
	});

describe("Auth with a security key plugged in", () => {
	it("unlocks a key that reads a fingerprint with the PIN left empty", async () => {
		await mount({ pinOptional: true });
		await pressUnlock();
		expect(h.unlockWithWebauthnKey).toHaveBeenCalledTimes(1);
		expect(h.unlockWithWebauthnKey.mock.calls[0]?.[0]?.pin).toBeFalsy();
	});

	it("asks for the PIN when the key turns out to need it", async () => {
		h.unlockWithWebauthnKey.mockRejectedValueOnce(new SecurityKeyError("required", "PIN"));
		await mount({ pinOptional: true });
		await pressUnlock();
		expect(screen.getByText("Enter your security key's PIN.")).toBeTruthy();
	});

	it("asks for the PIN first where the key can't be asked without one", async () => {
		await mount();
		await pressUnlock();
		expect(screen.getByText("Enter your security key's PIN.")).toBeTruthy();
		expect(h.unlockWithWebauthnKey).not.toHaveBeenCalled();
	});

	it("tells the line of a waiting ssh request while an unlock runs", async () => {
		let end = () => {};
		h.unlockWithWebauthnKey.mockImplementation(() => new Promise<void>((r) => (end = r)));
		await mount({ pinOptional: true });
		expect(screen.queryByText("unlocking")).toBeNull();
		await pressUnlock();
		expect(screen.getByText("unlocking")).toBeTruthy();
		await act(async () => end());
		expect(screen.queryByText("unlocking")).toBeNull();
	});

	it("never takes an empty master password", async () => {
		await mount({ pinOptional: true, keyPresent: async () => false });
		await act(async () => {
			fireEvent.submit(screen.getByLabelText("Master password").closest("form")!);
		});
		expect(screen.getByText("Please enter your master password")).toBeTruthy();
		expect(h.unlock).not.toHaveBeenCalled();
	});
});

describe("Auth for a vault with a second factor", () => {
	const type = (label: string, value: string) =>
		fireEvent.change(screen.getByLabelText(label), { target: { value } });
	const submit = () =>
		act(async () => {
			fireEvent.submit(screen.getByLabelText("Master password").closest("form")!);
		});
	const pick = (text: string, name = "bramble.key") =>
		act(async () => {
			fireEvent.change(screen.getByTestId("key-file-input"), {
				target: { files: [new File([text], name)] },
			});
		});
	const with2fa = (secondFactors: SecondFactors, more = {}) => {
		vault.state = { hasWebauthnSlot: false, secondFactors, ...more };
	};
	const KEY_FILE = { keyFile: true, securityKey: false };
	const BOTH = { keyFile: true, securityKey: true };

	it("gives the password and the picked key file together", async () => {
		with2fa(KEY_FILE);
		await mount(null);
		type("Master password", "pw");
		await pick("the file");
		expect(screen.getByText("bramble.key")).toBeTruthy();
		await submit();
		expect(h.unlock.mock.calls).toEqual([
			["pw", undefined, { kind: "key-file", text: "the file" }],
		]);
	});

	it("takes the key file's code typed in", async () => {
		with2fa(KEY_FILE);
		await mount(null);
		type("Master password", "pw");
		fireEvent.click(screen.getByText("Type its code instead"));
		type("Key file code", " 7K2M-ABCD ");
		await submit();
		expect(h.unlock.mock.calls[0]?.[2]).toEqual({ kind: "key-file", text: "7K2M-ABCD" });
	});

	it("never reads a file too long to be a key file", async () => {
		with2fa(KEY_FILE);
		await mount(null);
		type("Master password", "pw");
		await pick("x".repeat(4097), "film.mov");
		await submit();
		expect(h.unlock.mock.calls[0]?.[2]).toEqual({ kind: "key-file", text: "" });
	});

	it("asks for the second factor before trying the password", async () => {
		with2fa(KEY_FILE);
		await mount(null);
		type("Master password", "pw");
		await submit();
		expect(screen.getByText("Choose your key file.")).toBeTruthy();
		expect(h.unlock).not.toHaveBeenCalled();
	});

	it("says which half was wrong, where that is known", async () => {
		with2fa(KEY_FILE);
		await mount(null);
		type("Master password", "pw");
		await pick("the file");
		h.unlock.mockRejectedValueOnce(new SecondFactorError("other-key-file", "Not this file."));
		await submit();
		expect(screen.getByRole("alert").textContent).toBe("Not this file.");
		h.unlock.mockRejectedValueOnce(new Error("Incorrect master password"));
		await submit();
		expect(screen.queryByText("Not this file.")).toBeNull();
		expect(screen.getByText("Incorrect master password")).toBeTruthy();
	});

	it.each([
		["nobody needs one", null],
		["not everyone needs one", { ...KEY_FILE, notForAll: true }],
	])("says what is wrong with the password alone where %s", async (_, secondFactors) => {
		vault.state = { hasWebauthnSlot: false, secondFactors };
		await mount(null);
		type("Master password", "pw");
		h.unlock.mockRejectedValueOnce(new SecondFactorError("out-of-date", "Out of date."));
		await submit();
		expect(screen.getByText("Out of date.")).toBeTruthy();
	});

	it("asks for the key's PIN beside the password, and either factor will do", async () => {
		with2fa(BOTH);
		await mount();
		type("Master password", "pw");
		type("Security key PIN", "1234");
		await submit();
		expect(h.unlock.mock.calls[0]?.[2]).toEqual({ kind: "security-key", pin: "1234" });
		fireEvent.click(screen.getByText("Use key file instead"));
		await pick("the file");
		await submit();
		expect(h.unlock.mock.calls[1]?.[2]).toEqual({ kind: "key-file", text: "the file" });
	});

	it("takes an empty PIN only from a key that can go without one", async () => {
		with2fa(BOTH);
		await mount();
		type("Master password", "pw");
		await submit();
		expect(screen.getByText("Enter your security key's PIN.")).toBeTruthy();
		expect(h.unlock).not.toHaveBeenCalled();
		cleanup();

		await mount({ pinOptional: true });
		type("Master password", "pw");
		await submit();
		expect(h.unlock).toHaveBeenCalledWith("pw", undefined, { kind: "security-key" });
	});

	it("asks for the key file alone where no security key can be reached", async () => {
		with2fa(BOTH);
		keys.reachable = false;
		await mount(null);
		expect(screen.getByText("Choose key file")).toBeTruthy();
		expect(screen.queryByText("Use security key instead")).toBeNull();
	});

	it("shows a wrong PIN on the PIN, and empties it", async () => {
		with2fa(BOTH);
		await mount();
		type("Master password", "pw");
		type("Security key PIN", "1111");
		h.unlock.mockRejectedValueOnce(new SecurityKeyError("wrong", "PIN", 3));
		await submit();
		expect(screen.getByText("Wrong PIN. 3 tries left.")).toBeTruthy();
		expect((screen.getByLabelText("Security key PIN") as HTMLInputElement).value).toBe("");
		expect((screen.getByLabelText("Master password") as HTMLInputElement).value).toBe("pw");
	});

	it.each([
		["Cancel", () => fireEvent.click(screen.getByText("Cancel"))],
		["Escape", () => fireEvent.keyDown(window, { key: "Escape" })],
	])(
		"gives up on a key that is waited for with %s, without calling it an error",
		async (_, stop) => {
			with2fa(BOTH);
			let fail = (_e: unknown) => {};
			h.unlock.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
			const cancel = vi.fn(async () =>
				fail(new SecondFactorError("no-key-answered", "No answer.")),
			);
			await mount({
				cancel,
				onStatus: (cb) => {
					cb({ state: "touch" });
					return () => {};
				},
			});
			type("Master password", "pw");
			type("Security key PIN", "1234");
			await submit();
			await act(async () => {
				stop();
			});
			expect(cancel).toHaveBeenCalledOnce();
			expect(screen.queryByText("No answer.")).toBeNull();
		},
	);

	it("unlocks in a window where a prompt or a picker would close the popup", async () => {
		with2fa(BOTH);
		popup.canPopOut = true;
		popup.mustHandOff = true;
		await mount(null);
		expect(screen.queryByLabelText("Master password")).toBeNull();
		fireEvent.click(screen.getByText("Unlock in a window"));
		expect(popup.openWindow).toHaveBeenCalledOnce();
		cleanup();

		with2fa(KEY_FILE);
		popup.mustHandOff = false;
		await mount(null);
		expect(screen.getByText("Unlock in a window")).toBeTruthy();
		cleanup();

		// The key works right here, and only its file needs the window.
		with2fa(BOTH);
		popup.openWindow.mockReset();
		await mount(null);
		fireEvent.click(screen.getByText("Use key file instead"));
		fireEvent.click(screen.getByText("Choose key file"));
		expect(popup.openWindow).toHaveBeenCalledOnce();
	});

	describe("that not everyone who opens it needs", () => {
		const NOT_ALL: SecondFactors = { ...KEY_FILE, notForAll: true };
		const refuse = () =>
			h.unlock.mockRejectedValueOnce(
				new SecondFactorError("or-second-factor", "Or the other half."),
			);

		it("asks for it once the password alone didn't do", async () => {
			with2fa(NOT_ALL);
			await mount(null);
			expect(screen.queryByText("Choose key file")).toBeNull();
			type("Master password", "pw");
			refuse();
			await submit();
			expect(h.unlock).toHaveBeenLastCalledWith("pw", undefined, undefined);
			expect(screen.getByRole("alert").textContent).toBe("Or the other half.");
			await pick("the file");
			await submit();
			expect(h.unlock).toHaveBeenLastCalledWith("pw", undefined, {
				kind: "key-file",
				text: "the file",
			});
		});

		it("still takes a password alone after a typo", async () => {
			with2fa({ ...BOTH, notForAll: true });
			await mount();
			type("Master password", "wp");
			refuse();
			await submit();
			expect(screen.getByLabelText("Security key PIN")).toBeTruthy();
			type("Master password", "pw");
			await submit();
			expect(h.unlock).toHaveBeenLastCalledWith("pw", undefined, undefined);
		});

		it("keeps the password in the popup where the second factor needs a window", async () => {
			with2fa(NOT_ALL);
			popup.canPopOut = true;
			await mount(null);
			expect(screen.queryByText("Unlock in a window")).toBeNull();
			type("Master password", "wp");
			refuse();
			await submit();
			expect(screen.getByRole("alert").textContent).toBe("Or the other half.");
			expect(screen.queryByText("Choose key file")).toBeNull();
			type("Master password", "pw");
			await submit();
			expect(h.unlock).toHaveBeenLastCalledWith("pw", undefined, undefined);
			fireEvent.click(screen.getByText("Unlock in a window"));
			expect(popup.openWindow).toHaveBeenCalledOnce();
		});

		it("takes the password where this app can't ask for the rest", async () => {
			with2fa({ keyFile: false, securityKey: true, notForAll: true });
			keys.reachable = false;
			await mount(null);
			type("Master password", "pw");
			refuse();
			await submit();
			expect(screen.getByText("Or the other half.")).toBeTruthy();
			expect(screen.queryByText("This vault's second factor doesn't work in this app.")).toBeNull();
		});
	});

	it("goes straight to the emergency code when nothing else can be given here", async () => {
		with2fa({ keyFile: false, securityKey: false }, { hasRecoveryCode: true });
		await mount(null);
		expect(screen.getByText("This vault's second factor doesn't work in this app.")).toBeTruthy();
		expect(screen.queryByLabelText("Master password")).toBeNull();
		expect(screen.queryByText("Cancel")).toBeNull();
		type("Emergency code", "ABCDE");
		await act(async () => {
			fireEvent.submit(screen.getByLabelText("Emergency code").closest("form")!);
		});
		expect(h.unlockWithRecoveryCode).toHaveBeenCalledWith("ABCDE");
	});

	it("says when only a newer Bramble can read the vault's unlock methods", async () => {
		with2fa({ keyFile: false, securityKey: false }, { hasPasswordSlot: false });
		await mount(null);
		expect(screen.getByText("This vault needs a newer version of Bramble.")).toBeTruthy();
	});
});

describe("Auth that listens for a finger", () => {
	it("listens for the vault picked since, once the scan for the last one ends", async () => {
		const scans: { vault: string; end: () => void }[] = [];
		const scan = (vault: string) => () =>
			new Promise<void>((end) => {
				scans.push({ vault, end });
			});
		const gate = { biometricEnabled: true, biometricAvailable: true, biometricSessionOnly: true };
		vault.state = { ...gate, unlockWithBiometric: scan("v1") };
		const again = await mount(null);
		picked.id = "v2";
		vault.state = { ...gate, unlockWithBiometric: scan("v2") };
		await again();
		// fprintd refuses a second scan beside a running one.
		expect(scans.map((s) => s.vault)).toEqual(["v1"]);
		await act(async () => scans[0]?.end());
		expect(scans.map((s) => s.vault)).toEqual(["v1", "v2"]);
	});
});

describe("Auth with Unlock on open", () => {
	// The unasked prompt waits two frames; a third shows nothing else follows.
	const frames = () =>
		act(async () => {
			for (let i = 0; i < 3; i++) await new Promise((r) => requestAnimationFrame(r));
		});
	const withTouchId = () => {
		vault.state = { webauthnKeys: [{ kind: "platform" }] };
		prefs.biometricAutoPrompt = true;
	};

	it("asks for Touch ID as the screen opens", async () => {
		withTouchId();
		await mount(null);
		await frames();
		expect(h.unlockWithWebauthnKey).toHaveBeenCalledTimes(1);
	});

	it("asks once in the window that takes over the popup's Tap to unlock (#443)", async () => {
		withTouchId();
		handedOver.draft = { webauthn: "unlock" };
		await mount(null);
		await frames();
		expect(h.unlockWithWebauthnKey).toHaveBeenCalledTimes(1);
	});
});

describe("the welcome screen", () => {
	it("offers a colour for the first vault, draws the screen in it and keeps it for that vault", async () => {
		vault.state = { hasVault: false };
		await mount(null);
		expect(screen.getByText("Pick a color for your first vault")).toBeTruthy();
		expect(screen.getByRole("radio", { name: "Default" }).getAttribute("aria-checked")).toBe(
			"true",
		);
		fireEvent.click(screen.getByRole("radio", { name: "Teal" }));
		expect(document.documentElement.dataset.tint).toBe("teal");

		cleanup();
		await mount(null);
		expect(screen.getByRole("radio", { name: "Teal" }).getAttribute("aria-checked")).toBe("true");
		fireEvent.click(screen.getByRole("radio", { name: "Default" }));
		expect(localStorage.getItem("vault-first-color")).toBeNull();
	});
});
