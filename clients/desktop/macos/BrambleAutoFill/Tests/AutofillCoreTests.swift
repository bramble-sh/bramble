// The rules this extension shares with iOS's: run with `pnpm test:appex` in clients/desktop.
import Foundation

@main
struct AutofillCoreTests {
	static var failures = 0

	static func check(_ ok: Bool, _ what: String, line: Int = #line) {
		if !ok {
			failures += 1
			print("FAIL line \(line): \(what)")
		}
	}

	static func main() {
		for id in ["unlock.bramble.sh", "bramble.sh"] {
			for form in [id, id.uppercased(), id + "."] {
				check(isReservedRpId(form), "\(form) is for the unlock keys")
			}
		}
		for id in ["mailbox.bramble.sh", "x.unlock.bramble.sh", "notbramble.sh", "bramble.sh.evil.com", ""] {
			check(!isReservedRpId(id), "\(id) is a site like any other")
		}

		if failures > 0 {
			print("\(failures) failed")
			exit(1)
		}
		print("autofill core: all passed")
	}
}
