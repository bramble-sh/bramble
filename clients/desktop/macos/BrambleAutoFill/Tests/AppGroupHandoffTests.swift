// The iOS extension's handoff queue as a sign-in reads it: run with `pnpm test:appex` in
// clients/desktop.
import Foundation

@main
struct AppGroupHandoffTests {
	static var failures = 0

	static func check(_ ok: Bool, _ what: String, line: Int = #line) {
		if !ok {
			failures += 1
			print("FAIL line \(line): \(what)")
		}
	}

	struct Key {
		let id: String
		let from: String
	}

	static func ids(_ keys: [Key]) -> [String] { keys.map { "\($0.id)@\($0.from)" } }

	static func main() {
		let bundle = [Key(id: "a", from: "app"), Key(id: "b", from: "app")]
		let pending = [Key(id: "b", from: "queue"), Key(id: "c", from: "queue"), Key(id: "c", from: "queue")]

		// A passkey the app has taken in is its copy; one it hasn't is read from the queue, once.
		let read = AppGroupHandoff.withPending(bundle, pending) { $0.id }
		check(ids(read) == ["a@app", "b@app", "c@queue"], "bundle, then the queue's new ones: \(ids(read))")

		// No bundle yet (the first passkey, minted before the app ever wrote one): the queue alone.
		let first = AppGroupHandoff.withPending([], [Key(id: "c", from: "queue")]) { $0.id }
		check(ids(first) == ["c@queue"], "queue alone: \(ids(first))")

		// Nothing waiting: the bundle as the app wrote it.
		let none = AppGroupHandoff.withPending(bundle, []) { $0.id }
		check(ids(none) == ["a@app", "b@app"], "bundle alone: \(ids(none))")

		if failures > 0 {
			print("\(failures) failure(s)")
			exit(1)
		}
		print("AppGroupHandoffTests: ok")
	}
}
