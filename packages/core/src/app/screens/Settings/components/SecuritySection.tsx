import { useLingui } from "@lingui/react/macro";
import { Lock } from "lucide-react";
import { useWebauthnUnlock } from "../../../hooks/useWebauthnUnlock";
import { BiometricSection } from "./BiometricSection";
import { BrowserUnlockKeysSection } from "./BrowserUnlockKeysSection";
import { MasterPasswordSection } from "./MasterPasswordSection";
import { Section } from "./primitives";
import { RecoveryCodeSection } from "./RecoveryCodeSection";
import { TapToUnlockSection } from "./TapToUnlockSection";

/** Security tab: master password, tap to unlock, biometric unlock, recovery code. */
export function SecuritySection() {
	const canWebauthnUnlock = useWebauthnUnlock();
	const { t } = useLingui();
	return (
		<Section icon={<Lock className="w-4 h-4 text-primary" />} title={t`Security`}>
			<MasterPasswordSection />
			{/* Wherever a platform key or a security key can be added: the browsers, and the desktop
			    and mobile apps for security keys, beside their own biometric unlock. */}
			{canWebauthnUnlock && <TapToUnlockSection />}
			<BiometricSection />
			<BrowserUnlockKeysSection />
			<RecoveryCodeSection />
		</Section>
	);
}
