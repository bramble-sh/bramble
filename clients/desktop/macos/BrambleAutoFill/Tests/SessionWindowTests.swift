// Which of the iPhone's keep-unlocked sessions a changed timeout ends, and when one ends by itself: run
// with `pnpm test:appex` in clients/desktop.
import Foundation

@main
struct SessionWindowTests {
	static func main() {
		let accounts = ["vek:a", "vek:b", "vek:c", "vek"]
		let cases: [(minutes: Int, vaults: [String: Int], ended: [String])] = [
			// The device locks at once: only a vault with a window of its own keeps its session.
			(0, ["a": 5, "b": 0], ["vek:b", "vek:c", "vek"]),
			(0, ["a": -1], ["vek:b", "vek:c", "vek"]),
			(0, [:], accounts),
			// It doesn't: only a vault that locks at once itself loses it.
			(15, ["b": 0], ["vek:b", "vek"]),
			(-1, [:], ["vek"]),
		]
		var failures = 0
		for (minutes, vaults, ended) in cases {
			let got = BrambleVault.endedSessions(accounts, minutes: minutes, vaults: vaults)
			if got != ended {
				failures += 1
				print("FAIL \(minutes) \(vaults): \(got), not \(ended)")
			}
		}
		// Last used at 1000, in the start of the phone at 100. `window` is in minutes, -1 for no timeout.
		let sessions: [(window: Int, boot: Double?, now: Double, bootNow: Double?, live: Bool)] = [
			(-1, 100, 9_000_000, 100, true),
			(5, 100, 1300, 100, true),
			(5, 100, 1301, 100, false),
			(0, 100, 1000, 100, false),
			// The clock is set right now and then, which moves the time the phone says it started.
			(-1, 100, 9_000_000, 130, true),
			// The phone was restarted.
			(-1, 100, 2000, 1500, false),
			(5, 100, 1200, 1100, false),
			// Kept by a build that didn't note it, or not known now.
			(-1, nil, 1000, 100, false),
			(-1, 100, 1000, nil, false),
			(-1, nil, 1000, nil, false),
		]
		for (window, boot, now, bootNow, live) in sessions {
			let got = BrambleVault.sessionLive(minutes: window, at: 1000, boot: boot, now: now, bootNow: bootNow)
			if got != live {
				failures += 1
				print("FAIL window \(window), boot \(String(describing: boot)) then \(String(describing: bootNow)), at \(now): \(got)")
			}
		}
		if BrambleVault.bootTime().map({ $0 > 0 && $0 < Date().timeIntervalSince1970 }) != true {
			failures += 1
			print("FAIL bootTime: \(String(describing: BrambleVault.bootTime()))")
		}
		guard failures == 0 else { exit(1) }
		print("SessionWindowTests: all passed")
	}
}
