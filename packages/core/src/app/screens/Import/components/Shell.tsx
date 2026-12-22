import { useLingui } from "@lingui/react/macro";
import { X } from "lucide-react";
import { createContext, useContext } from "react";
import { Button } from "../../../components/ui/button";

/** Import drawn inside another screen (vault setup's "Restore or import" tab), under that
 * screen's own title: no page of its own, and no title of its own. */
export const ImportEmbedded = createContext(false);

/** Page chrome shared by every import state. `onClose` shows a close affordance for
 * single-window hosts (mobile) that return to the app; the extension opens import in
 * its own tab, so it passes nothing. */
export function Shell({ children, onClose }: { children: React.ReactNode; onClose?: () => void }) {
	const { t } = useLingui();
	const embedded = useContext(ImportEmbedded);
	if (embedded) return <>{children}</>;
	return (
		<div className="relative min-h-screen bg-background flex items-center justify-center p-6">
			{onClose && (
				<Button
					variant="ghost"
					size="icon"
					onClick={onClose}
					aria-label={t`Close import`}
					className="absolute top-4 inset-e-4 z-10 text-muted-foreground hover:text-foreground"
				>
					<X className="w-4 h-4" />
				</Button>
			)}
			<div className="w-full max-w-xl">{children}</div>
		</div>
	);
}
