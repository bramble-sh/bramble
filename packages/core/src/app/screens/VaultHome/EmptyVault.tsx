import { Trans } from "@lingui/react/macro";
import { useNavigate } from "@tanstack/react-router";
import { usePlatform } from "../../../context/PlatformContext";
import type { EntryType } from "../../../hooks/useVault";
import { AddDropdown } from "../../components/AddDropdown";
import { BrambleGlyph } from "../../components/BrambleGlyph";
import { Button } from "../../components/ui/button";

/**
 * A vault with nothing in it: the three ways to fill it. Adding an item is the button, as most
 * people start there; importing and adding a device are the links under it. In one pane it takes
 * the list's place under search; in two it fills the right pane, where the new item's form opens,
 * with the glyph over it.
 */
export function EmptyVault({
	onCreate,
	glyph = false,
}: {
	onCreate: (type: EntryType) => void;
	glyph?: boolean;
}) {
	const navigate = useNavigate();
	const { shell } = usePlatform();
	return (
		<div className="min-h-full flex flex-col items-center justify-center-safe text-center px-6 py-8">
			{glyph && <BrambleGlyph className="size-14 text-foreground mb-3" />}
			<h2 className="font-heading text-2xl leading-tight">
				<Trans>Your vault is empty</Trans>
			</h2>
			<p className="mt-1.5 max-w-[22rem] text-sm text-muted-foreground">
				<Trans>Add the first thing you want to keep safe: a login, card, note, or key.</Trans>
			</p>
			<div className="mt-5 w-full max-w-[22rem]">
				<AddDropdown first onCreate={onCreate} />
			</div>
			<div className="mt-4 flex flex-wrap justify-center gap-x-6 gap-y-1">
				<Button variant="text" size="sm" onClick={() => void shell.openSetup("import")}>
					<Trans>Import from another app</Trans>
				</Button>
				<Button
					variant="text"
					size="sm"
					onClick={() =>
						void navigate({ to: "/settings", search: { tab: "sync", page: "devices" } })
					}
				>
					<Trans>Add a device</Trans>
				</Button>
			</div>
		</div>
	);
}
