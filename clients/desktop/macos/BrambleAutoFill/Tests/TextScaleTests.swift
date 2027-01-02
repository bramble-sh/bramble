// The text size the app leaves for the sheet: run with `pnpm test:appex` in clients/desktop.
import Foundation

@main
struct TextScaleTests {
	static func main() {
		let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
		try! FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
		defer { try? FileManager.default.removeItem(at: dir) }
		let cases: [(left: String?, scale: CGFloat)] = [
			(nil, 1),
			("{}", 1),
			("not JSON", 1),
			(#"{"textScale":"2"}"#, 1),
			// The app's smallest and largest steps (packages/core/src/app/display.ts).
			(#"{"textScale":0.85}"#, 0.85),
			(#"{"textScale":3.1}"#, 3.1),
			// Text nobody could read, or that leaves no room for the vault's name.
			(#"{"textScale":0.001}"#, 0.75),
			(#"{"textScale":1e300}"#, 3.5),
			(#"{"textScale":0}"#, 1),
			(#"{"textScale":-2}"#, 1),
		]
		var failures = 0
		for (left, scale) in cases {
			let file = dir.appendingPathComponent("display.json")
			try? FileManager.default.removeItem(at: file)
			if let left { try! Data(left.utf8).write(to: file) }
			let got = readAppTextScale(in: dir)
			if got != scale {
				failures += 1
				print("FAIL \(left ?? "no file"): \(got), not \(scale)")
			}
		}
		if readAppTextScale(in: nil) != 1 {
			failures += 1
			print("FAIL no container")
		}
		guard failures == 0 else { exit(1) }
		print("TextScaleTests: all passed")
	}
}
