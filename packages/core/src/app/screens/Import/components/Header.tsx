import { Trans } from "@lingui/react/macro";
import { useContext } from "react";
import { GlyphHeader } from "../../../components/GlyphHeader";
import { ImportEmbedded } from "./Shell";

export function Header({ subtitle }: { subtitle: string }) {
	const embedded = useContext(ImportEmbedded);
	if (embedded) {
		return <p className="mb-4 text-center text-sm text-muted-foreground">{subtitle}</p>;
	}
	return <GlyphHeader title={<Trans>Import data</Trans>} subtitle={subtitle} />;
}
