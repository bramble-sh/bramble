import { useLingui } from "@lingui/react/macro";
import { useWebauthnUnlock } from "../../../hooks/useWebauthnUnlock";
import { BiometricSection } from "./BiometricSection";
import { BrowserUnlockKeysSection } from "./BrowserUnlockKeysSection";
import { MasterPasswordSection } from "./MasterPasswordSection";
import { Section } from "./primitives";
import { RecoveryCodeSection } from "./RecoveryCodeSection";
import { TapToUnlockSection } from "./TapToUnlockSection";

/** Security tab: master password, tap to unlock, biometric unlock, emergency code, each under its own heading. */
export function SecuritySection() {
	const canWebauthnUnlock = useWebauthnUnlock();
	const { t } = useLingui();
	return (
		<>
			<Section title={t`Master password`}>
				<MasterPasswordSection />
			</Section>
			{/* Wherever a platform key or a security key can be added: the browsers, and the desktop
			    and mobile apps for security keys, beside their own biometric unlock. */}
			{canWebauthnUnlock && (
				<Section title={t`Tap to unlock`}>
					<TapToUnlockSection />
				</Section>
			)}
			{/* Each renders itself away where it doesn't apply, and its heading goes with it. */}
			<Section title={t`Biometric unlock`}>
				<BiometricSection />
			</Section>
			<Section title={t`Touch ID for your browser`}>
				<BrowserUnlockKeysSection />
			</Section>
			<Section title={t`Emergency code`}>
				<RecoveryCodeSection />
			</Section>
		</>
	);
}
