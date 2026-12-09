import Capacitor
import UIKit

// Where a foldable's fold runs down the page, so the vault's two panes can meet at it: the iPhone
// Duo opened out and held like a book. WebKit here has no viewport segments, and UIHinge (iOS 27.1)
// says whether the hinge is open but not where it is. On the Duo it crosses the middle of the
// inner screen's long side, so it runs down the page only while the screen is wider than tall.
// Reported as {x}, the fold's distance in points (CSS px) from the left of the page's safe area,
// or {} with no fold down the page. See docs/mobile-port.md ("iPhone Duo").
@objc(FoldPlugin)
public class FoldPlugin: CAPPlugin, CAPBridgedPlugin {
	public let identifier = "FoldPlugin"
	public let jsName = "Fold"
	public let pluginMethods: [CAPPluginMethod] = [
		CAPPluginMethod(name: "get", returnType: CAPPluginReturnPromise)
	]

	private var hingeOpen = false
	private var reported: CGFloat?

	override public func load() {
		DispatchQueue.main.async { self.watchHinge() }
	}

	@objc func get(_ call: CAPPluginCall) {
		DispatchQueue.main.async { call.resolve(Self.payload(self.foldX())) }
	}

	/// Main thread, after every layout of the bridge's view: unfolding, a rotation, a resize.
	func layoutChanged() {
		let x = foldX()
		guard x != reported else { return }
		reported = x
		notifyListeners("change", data: Self.payload(x))
	}

	private func watchHinge() {
		// UIHinge is in the iOS 27.1 SDK; built with an older Xcode, the app reports no fold.
		#if compiler(>=6.4)
			if #available(iOS 27.1, *), let view = bridge?.webView {
				view.addInteraction(
					UIHingeInteraction { [weak self] _, update in
						let status = update.hinge?.status
						self?.hingeOpen = status == .partiallyOpen || status == .fullyOpen
						self?.layoutChanged()
					})
			}
		#endif
	}

	private func foldX() -> CGFloat? {
		guard hingeOpen, let view = bridge?.webView, let screen = view.window?.windowScene?.screen
		else { return nil }
		let bounds = screen.bounds
		guard bounds.width > bounds.height else { return nil }
		let middle = view.convert(
			CGPoint(x: bounds.midX, y: bounds.midY), from: screen.coordinateSpace)
		let inset = view.safeAreaInsets
		let x = middle.x - inset.left
		guard x > 0, x < view.bounds.width - inset.left - inset.right else { return nil }
		return x
	}

	private static func payload(_ x: CGFloat?) -> [String: Any] {
		guard let x else { return [:] }
		return ["x": x]
	}
}
