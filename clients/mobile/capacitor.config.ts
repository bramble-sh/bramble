import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
	appId: "app.bramble.mobile",
	appName: "Bramble",
	webDir: "dist",
	// Default schemes serve from a secure-context localhost origin (capacitor://localhost
	// on iOS, https://localhost on Android), so WebCrypto and WASM work.
	plugins: {
		// Boot is async (storage -> version -> locale before the first render), so let the
		// native splash stay up until main.tsx calls SplashScreen.hide() after first paint.
		// Without this, the launch screen vanishes the instant the WebView attaches and a
		// blank white WebView shows during boot (the "white flash"). No background colour here:
		// the splash is the app's page, white or its dark grey as the system is (the iOS launch
		// screen's SplashBackground, Android's splash_background), and one colour would paint
		// over the one that doesn't match.
		SplashScreen: {
			launchAutoHide: false,
			androidScaleType: "CENTER_CROP",
			splashFullScreen: true,
			splashImmersive: true,
		},
	},
};

export default config;
