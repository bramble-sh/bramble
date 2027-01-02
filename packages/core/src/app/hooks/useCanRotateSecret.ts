import { useFlag } from "../../hooks/useFlag";
import { useVault } from "../../hooks/useVault";

/** Whether this vault's secret can be rotated from Settings: rotation re-wraps the password slot,
 * so it needs one, and it doesn't ask for second factors again. */
export function useCanRotateSecret(): boolean {
	const { hasPasswordSlot, secondFactors } = useVault();
	return useFlag("rotateVaultSecret") && hasPasswordSlot && !secondFactors;
}
