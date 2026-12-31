import { useLingui } from "@lingui/react/macro";
import { CommonPassword } from "../../../components/CommonPassword";
import { useWebauthnUnlock } from "../../../hooks/useWebauthnUnlock";
import { BiometricSection } from "./BiometricSection";
import { BrowserUnlockKeysSection } from "./BrowserUnlockKeysSection";
import { MasterPasswordSection } from "./MasterPasswordSection";
import { Section } from "./primitives";
import { RecoveryCodeSection } from "./RecoveryCodeSection";
import { TapToUnlockSection } from "./TapToUnlockSection";

/** Security tab: the master password, every other way in, and the emergency code. */
export function SecuritySection() {
	const canWebauthnUnlock = useWebauthnUnlock();
	const { t } = useLingui();
	return (
		<>
			<Section title={t`Master password`}>
				<MasterPasswordSection />
			</Section>
			{/* Each renders itself away where it doesn't apply, and the heading goes with the last. */}
			<Section title={t`Additional unlock methods`}>
				{/* Wherever a platform key or a security key can be added: the browsers, and the desktop
				    and mobile apps for security keys, beside their own biometric unlock. */}
				{canWebauthnUnlock && <TapToUnlockSection />}
				<BiometricSection />
				<CommonPassword />
				<BrowserUnlockKeysSection />
			</Section>
			<Section title={t`Emergency code`}>
				<RecoveryCodeSection />
			</Section>
		</>
	);
}
