import { Trans } from "@lingui/react/macro";
import { GlyphHeader } from "../../../components/GlyphHeader";

export function Header({ subtitle }: { subtitle: string }) {
	return <GlyphHeader title={<Trans>Import data</Trans>} subtitle={subtitle} />;
}
