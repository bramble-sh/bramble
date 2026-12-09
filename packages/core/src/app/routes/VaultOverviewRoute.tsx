import { useTwoPane } from "../hooks/useTwoPane";
import { VaultOverview } from "../screens/VaultHome/VaultOverview";

/** /vault with nothing open: the overview beside the list in two panes. In one pane the list is
 * the whole screen (VaultLayout), so this draws nothing. */
export function VaultOverviewRoute() {
	return useTwoPane() ? <VaultOverview /> : null;
}
