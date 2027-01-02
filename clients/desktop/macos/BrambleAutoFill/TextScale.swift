import Foundation

/// Settings' Text size in the desktop app (docs/display-accessibility.md), which writes it to the
/// shared container: macOS has no text size of its own to follow. Read when a sheet is built.
var appTextScale: CGFloat = 1

/// The Text size the app left in `container`, or 1 for System, an unreadable file, or none. Kept to
/// the app's own range (clampScale in core's display.ts), whatever wrote it.
func readAppTextScale(in container: URL?) -> CGFloat {
	guard let url = container?.appendingPathComponent("display.json"),
		let data = try? Data(contentsOf: url),
		let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
		let scale = json["textScale"] as? Double, scale > 0
	else { return 1 }
	return CGFloat(min(max(scale, 0.75), 3.5))
}
