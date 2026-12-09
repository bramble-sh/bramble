import Capacitor
import UIKit

// Under UIScene (required from the iOS 27 SDK) the window, activation and links all arrive here.
class SceneDelegate: UIResponder, UIWindowSceneDelegate {

	var window: UIWindow?

	func scene(
		_ scene: UIScene, willConnectTo session: UISceneSession,
		options connectionOptions: UIScene.ConnectionOptions
	) {
		guard let windowScene = scene as? UIWindowScene else { return }
		let window = UIWindow(windowScene: windowScene)
		window.rootViewController = BiometricBridgeViewController()
		// Before the window first shows, so not one frame goes out unprotected.
		ScreenCapture.apply(to: window)
		window.makeKeyAndVisible()
		self.window = window
		// A cold launch brings its activities here rather than to scene(_:continue:).
		for activity in connectionOptions.userActivities {
			_ = CredentialExchangeInbox.accept(activity)
		}
		SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
	}

	func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
		SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
	}

	func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
		// A credential-exchange handoff carries an import token, not a URL, so it is parked
		// for the JS side (which unlocks first) and never forwarded to the link handling.
		if CredentialExchangeInbox.accept(userActivity) { return }
		SceneDelegateProxy.shared.scene(scene, continue: userActivity)
	}

	// The launch screen laid over the vault while the app is inactive, so the app switcher shows
	// it instead of whatever entry was open (#148). Not under Bramble's own Face ID prompt, which
	// sits over the unlock screen and would make it flash; backgrounding covers regardless.
	private var privacyCover: UIView?

	func sceneWillResignActive(_ scene: UIScene) {
		if !BiometricVaultPlugin.isPrompting { showPrivacyCover() }
	}

	func sceneDidEnterBackground(_ scene: UIScene) {
		showPrivacyCover()
	}

	func sceneDidBecomeActive(_ scene: UIScene) {
		privacyCover?.removeFromSuperview()
		privacyCover = nil
		// Ends a pause that ran out while the app was suspended.
		ScreenCapture.apply(to: window)
	}

	private func showPrivacyCover() {
		guard privacyCover == nil, let window else { return }
		let cover = UIImageView(image: UIImage(named: "Splash"))
		cover.frame = window.bounds
		cover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
		cover.contentMode = .scaleAspectFit
		// The launch screen's page: white, or the app's dark grey under the dark theme.
		cover.backgroundColor = UIColor(named: "SplashBackground") ?? .systemBackground
		window.addSubview(cover)
		privacyCover = cover
	}
}
