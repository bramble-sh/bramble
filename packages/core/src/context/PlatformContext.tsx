import { createContext, type ReactNode, useContext } from "react";
import type { AutofillAdapter } from "../adapters/autofill";
import type { BackupActivityAdapter } from "../adapters/backup-activity";
import type { BackupCredentialsAdapter } from "../adapters/backup-creds";
import type { BiometricUnlock } from "../adapters/biometric";
import type { ClipboardAdapter } from "../adapters/clipboard";
import type { CryptoAdapter } from "../adapters/crypto";
import type { DesktopLinkAdapter } from "../adapters/desktop-link";
import type { CredentialExchangeAdapter } from "../adapters/exchange";
import type { FileAdapter } from "../adapters/files";
import type { HttpTransport } from "../adapters/http";
import type { LocalUnlock } from "../adapters/local-unlock";
import type { PairingAdapter } from "../adapters/pairing";
import type { SecurityKeyPinAdapter } from "../adapters/security-key";
import type { ShellAdapter } from "../adapters/shell";
import type { SlotMarkAdapter } from "../adapters/slot-marks";
import type { SshAgentAdapter } from "../adapters/ssh-agent";
import type { StorageAdapter } from "../adapters/storage";
import { type CapabilityKey, can, type Surface, surfaceOf, type Target } from "../flags";

export interface Platform {
	/** Build-target identity; resolves platform capabilities (flags.ts `can`). */
	target: Target;
	storage: StorageAdapter;
	crypto: CryptoAdapter;
	autofill: AutofillAdapter;
	shell: ShellAdapter;
	clipboard: ClipboardAdapter;
	/** Device-local biometric unlock. Mobile only; undefined on the extension. */
	biometric?: BiometricUnlock;
	localUnlock?: LocalUnlock;
	/** A security key's PIN typed into Bramble itself, where the platform talks to the key
	 * directly (desktop on macOS and Linux). Undefined where the OS or browser asks for it. */
	securityKeyPin?: SecurityKeyPinAdapter;
	/** Where Windows asks for a security key's PIN in its own dialog, how many of them adding a key
	 * takes: 1 where that dialog also reads the key's secret (webauthn.dll API 8), else 2. Desktop
	 * on Windows only; the add form says what to expect. */
	securityKeyAddPrompts?: 1 | 2;
	/** OS-driven credential exchange (FIDO CXP). iOS 26+ only; undefined elsewhere. */
	exchange?: CredentialExchangeAdapter;
	/** Pairing with a browser extension over a local channel. Desktop only; undefined
	 * elsewhere, where the Settings section then does not render. */
	pairing?: PairingAdapter;
	/** The other end of `pairing`: linking this browser to the desktop app. Extension only. */
	desktopLink?: DesktopLinkAdapter;
	/** Backup credentials in the OS credential store, and the transport that uses them. Desktop
	 * only; elsewhere credentials stay VEK-wrapped and backups are unlock-gated. */
	backupCreds?: BackupCredentialsAdapter;
	/**
	 * How this platform reaches a third-party host. Undefined means it can simply `fetch`, which
	 * is the extension and the dev browser; the desktop and mobile supply one because their
	 * webviews cannot reach an arbitrary provider at all. See adapters/http.
	 */
	http?: HttpTransport;
	/** Backups running outside the settings screen, so it can show them. Mobile only; see
	 * adapters/backup-activity. */
	backupActivity?: BackupActivityAdapter;
	/** File attachments: the sealed-blob store and the platform's sealer. Absent where the
	 * platform has nowhere to put the bytes, and the UI then hides attachments entirely. */
	files?: FileAdapter;
	/** The SSH agent's settings and requests. Desktop only; where it is undefined the Settings
	 * section and the request cards do not render. See docs/ssh-agent.md. */
	sshAgent?: SshAgentAdapter;
	/** Where the mark of each vault's unlock methods is kept, outside its file (vault/slot-mark).
	 * Desktop and mobile; the extension has no store a process writing its vault couldn't write too. */
	slotMarks?: SlotMarkAdapter;
	/** A key per vault that tags the slots its two-factor backups are made with (backup/two-factor).
	 * Desktop only, which backs up while locked; elsewhere they are sealed under the vault key. */
	backupSlotKeys?: SlotMarkAdapter;
}

const PlatformContext = createContext<Platform | null>(null);

export function PlatformProvider({
	platform,
	children,
}: {
	platform: Platform;
	children: ReactNode;
}) {
	return <PlatformContext.Provider value={platform}>{children}</PlatformContext.Provider>;
}

export function usePlatform(): Platform {
	const ctx = useContext(PlatformContext);
	if (!ctx) throw new Error("usePlatform called outside PlatformProvider");
	return ctx;
}

/** Resolve a platform capability for the current build target. */
export function useCan(cap: CapabilityKey): boolean {
	return can(cap, usePlatform().target);
}

/**
 * The current target's UI surface. Read this only for input-model differences
 * (pointer vs touch: hover affordances, long-press); anything feature-shaped
 * belongs in CAPABILITIES behind `useCan`.
 */
export function useSurface(): Surface {
	return surfaceOf(usePlatform().target);
}
