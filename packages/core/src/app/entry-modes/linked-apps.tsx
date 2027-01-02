import { useLingui } from "@lingui/react/macro";
import { Smartphone } from "lucide-react";
import { useEffect, useState } from "react";
import type { InstalledApp } from "../../adapters/shell";
import { usePlatform } from "../../context/PlatformContext";
import { androidPackageOf, appIdFromUri } from "../../vault/autofill-index";
import { DetailField } from "./DetailField";

interface CopyProps {
	copied: string | null;
	copy: (label: string, value: string) => void;
}

/** The apps a login is linked to, apart from its websites (#438). */
export function LinkedApps({ uris, copied, copy }: { uris: string[] } & CopyProps) {
	const { t } = useLingui();
	if (uris.length === 0) return null;
	return (
		<DetailField.Group label={uris.length > 1 ? t`Linked apps` : t`Linked app`}>
			{uris.map((uri, i) => (
				<LinkedApp
					// biome-ignore lint/suspicious/noArrayIndexKey: index needed to disambiguate accidentally-duplicate URIs
					key={`${uri}-${i}`}
					uri={uri}
					copyName={uris.length === 1 ? "linked-app" : `linked-app-${i}`}
					copied={copied}
					copy={copy}
				/>
			))}
		</DetailField.Group>
	);
}

/** An app on this phone by its icon and name, which open it; any other by its package name. */
function LinkedApp({ uri, copyName, copied, copy }: { uri: string; copyName: string } & CopyProps) {
	const { t } = useLingui();
	const { shell } = usePlatform();
	const packageName = androidPackageOf(uri);
	const [app, setApp] = useState<InstalledApp | null>(null);

	useEffect(() => {
		if (!packageName || !shell.installedApp) return;
		let cancelled = false;
		shell
			.installedApp(packageName)
			.then((found) => {
				if (!cancelled) setApp(found);
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [shell, packageName]);

	const open = () => {
		if (!packageName) return;
		// Uninstalled since it was looked up: show it as such.
		shell.openApp?.(packageName).catch(() => setApp(null));
	};
	const appName = app?.name;

	return (
		<DetailField.Item
			label={t`Linked app`}
			copied={copied}
			copyName={copyName}
			onCopy={() => copy(copyName, uri)}
			singleLine
		>
			{app ? (
				<button
					type="button"
					onClick={open}
					className="flex max-w-full items-center gap-2 rounded-md py-1.5 text-sm"
					aria-label={t`Open ${appName}`}
					title={packageName ?? undefined}
				>
					{/* Larger than the 16px icons of other rows, in the same width, so names line up. */}
					<img src={app.icon} alt="" className="icon-sized w-5 h-5 -mx-0.5 shrink-0" />
					<span className="truncate text-tint-ink underline underline-offset-2 decoration-1">
						{appName}
					</span>
				</button>
			) : (
				<div className="flex items-center gap-2 text-sm">
					<Smartphone className="w-4 h-4 text-muted-foreground shrink-0" />
					<span className="truncate whitespace-nowrap" title={uri}>
						{appIdFromUri(uri) ?? uri}
					</span>
				</div>
			)}
		</DetailField.Item>
	);
}
