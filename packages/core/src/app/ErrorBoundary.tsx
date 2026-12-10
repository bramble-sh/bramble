import { i18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import type { ErrorComponentProps } from "@tanstack/react-router";
import { Component, type ErrorInfo, type ReactNode } from "react";
import { BrambleGlyph } from "./components/BrambleGlyph";
import { Button } from "./components/ui/button";

interface Props {
	children: ReactNode;
}
interface State {
	error: Error | null;
}

/**
 * What a crash shows: the error, Try again and Reload. It avoids the React i18n provider and app
 * hooks (the failure may BE a missing provider) and localizes via the global i18n singleton, which
 * returns the English source if no catalog is loaded.
 */
function CrashScreen({
	error,
	onRetry,
	className,
}: {
	error: unknown;
	onRetry: () => void;
	className: string;
}) {
	const message = error instanceof Error ? error.message : "";
	return (
		<div className={`flex items-center justify-center p-6 text-foreground ${className}`}>
			<div className="w-full max-w-md text-center">
				<div className="flex justify-center mb-4">
					<BrambleGlyph className="w-12 h-12 text-foreground" />
				</div>
				<h1 className="text-lg mb-2">{i18n._(msg`Something went wrong`)}</h1>
				<p className="text-sm text-muted-foreground mb-5">
					{i18n._(
						msg`Bramble hit an unexpected error. Your vault is safe — it stays encrypted on this device. Try reloading; if it keeps happening, reopen the app.`,
					)}
				</p>
				<Button variant="primary" size="lg" fullWidth onClick={onRetry} className="text-sm mb-2">
					{i18n._(msg`Try again`)}
				</Button>
				<Button
					variant="secondary"
					size="lg"
					fullWidth
					onClick={() => {
						if (typeof location !== "undefined") location.reload();
					}}
					className="text-sm"
				>
					{i18n._(msg`Reload`)}
				</Button>
				{message && (
					<pre className="mt-4 text-left text-xs text-muted-foreground bg-card/50 border border-border/50 rounded-lg p-3 overflow-auto max-h-32 whitespace-pre-wrap break-words">
						{message}
					</pre>
				)}
			</div>
		</div>
	);
}

/**
 * Top-level safety net: a render/lifecycle crash anywhere below shows a readable screen instead of
 * a blank one. Does not catch errors in event handlers or async code (boundaries never do).
 */
export class ErrorBoundary extends Component<Props, State> {
	override state: State = { error: null };

	static getDerivedStateFromError(error: Error): State {
		return { error };
	}

	override componentDidCatch(error: Error, info: ErrorInfo) {
		console.error("Bramble crashed:", error, info.componentStack);
	}

	override render() {
		const { error } = this.state;
		if (!error) return this.props.children;
		// Drop the caught error first so an in-place remount can recover without a full reload; if
		// the error recurs, Reload is the fallback.
		return (
			<CrashScreen
				error={error}
				onRetry={() => this.setState({ error: null })}
				className="min-h-screen bg-background"
			/>
		);
	}
}

/** The router's error screen: a screen that crashes takes only its own place, so the header and
 * the rest of the app still work. */
export function RouteError({ error, reset }: ErrorComponentProps) {
	return <CrashScreen error={error} onRetry={reset} className="flex-1 min-h-0" />;
}
