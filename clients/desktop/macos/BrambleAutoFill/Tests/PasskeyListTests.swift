// What a page's passkey request shows: run with `pnpm test:appex` in clients/desktop.
import Foundation

@main
struct PasskeyListTests {
	static var failures = 0

	static func check(_ ok: Bool, _ what: String, line: Int = #line) {
		if !ok {
			failures += 1
			print("FAIL line \(line): \(what)")
		}
	}

	static func main() {
		// A sign-in form that also asks for a passkey, the way some browsers send every form: the
		// site's logins fill from a kept session, with no unlock.
		check(PasskeyList.step(passkeys: 0, logins: 1, unlocked: false) == .list, "a login, from a session")
		check(PasskeyList.step(passkeys: 0, logins: 1, unlocked: true) == .list, "a login, after an unlock")
		check(PasskeyList.step(passkeys: 2, logins: 1, unlocked: false) == .list, "passkeys beside a login")

		// Nothing for the site is no dead end: the whole vault, as the password list shows it.
		check(PasskeyList.step(passkeys: 0, logins: 0, unlocked: false) == .list, "nothing for the site")

		// Only passkeys: each needs an unlock on this sheet, never the session's.
		check(PasskeyList.step(passkeys: 1, logins: 0, unlocked: false) == .unlock, "a passkey, from a session")
		check(PasskeyList.step(passkeys: 1, logins: 0, unlocked: true) == .signIn, "a passkey, after an unlock")
		check(PasskeyList.step(passkeys: 2, logins: 0, unlocked: true) == .pickPasskey, "passkeys, after an unlock")

		check(PasskeyList.hosts([], rpId: "www.Example.com") == ["example.com"], "the relying party, with no page")
		check(PasskeyList.hosts(["login.example.com"], rpId: "example.com") == ["login.example.com"], "the page's own")

		if failures > 0 {
			print("\(failures) check(s) failed")
			exit(1)
		}
		print("passkey list: all checks passed")
	}
}
