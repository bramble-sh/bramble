import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { ImageDown } from "lucide-react";
import { useState } from "react";
import { useCan, usePlatform } from "../../../../context/PlatformContext";
import {
	clearIconFetches,
	iconFetchSite,
	queueIconFetch,
} from "../../../../entry-icons/fetch-queue";
import { useFlag } from "../../../../hooks/useFlag";
import { usePrefs } from "../../../../hooks/usePrefs";
import { useVaultActions } from "../../../../hooks/useVault";
import { Button } from "../../../components/ui/button";
import { Toggle } from "../../../components/ui/toggle";
import { Row } from "./primitives";

/** Fetching a site's icon from the site, off by default, and fetching them for logins saved
 *  before it was on. See docs/entry-icons.md, "Fetching icons from the site". */
export function IconFetchRow() {
	const iconsOn = useFlag("entryIcons");
	const can = useCan("iconFetch") && iconsOn;
	const { prefs, update } = usePrefs();
	const { storage } = usePlatform();
	const { readEntries } = useVaultActions();
	const { t } = useLingui();
	const [status, setStatus] = useState<string | null>(null);
	if (!can) return null;

	const toggle = async (on: boolean) => {
		setStatus(null);
		await update("iconFetchEnabled", on);
		if (!on) await clearIconFetches(storage);
	};

	const fetchExisting = async () => {
		const ids = readEntries()
			.filter((e) => !e.icon && iconFetchSite(e))
			.map((e) => e.id);
		await queueIconFetch(storage, ids);
		setStatus(
			ids.length === 0
				? t`No logins need one.`
				: plural(ids.length, {
						one: "Fetching an icon for # login.",
						other: "Fetching icons for # logins.",
					}),
		);
	};

	return (
		<div className="space-y-2">
			<Row
				icon={<ImageDown className="w-4 h-4 text-primary" />}
				title={t`Fetch site icons`}
				subtitle={t`When a login has no built-in icon, ask its site for one`}
			>
				<Toggle
					checked={prefs.iconFetchEnabled}
					onChange={(on) => void toggle(on)}
					label={t`Toggle fetching site icons`}
				/>
			</Row>
			{prefs.iconFetchEnabled && (
				<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
					<Button variant="secondary" size="sm" onClick={() => void fetchExisting()}>
						{t`Fetch for existing logins`}
					</Button>
					<span className="text-xs text-muted-foreground" role="status">
						{status}
					</span>
				</div>
			)}
		</div>
	);
}
