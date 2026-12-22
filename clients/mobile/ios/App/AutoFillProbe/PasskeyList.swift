// What Bramble shows when the OS opens it from a page's passkey request
// (prepareCredentialList(for:requestParameters:)): the site's passkeys and its logins in one list, as
// Apple asks of that call. Some browsers send a passkey request with every sign-in form, so a login
// picked here is an ordinary fill. Pure, so `pnpm test:appex` in clients/desktop checks it. Shared by
// the iOS and macOS extensions.
enum PasskeyList {
	enum Step: Equatable {
		/// Ask for a fresh unlock first: a passkey sign-in is always user-verified.
		case unlock
		/// Sign in with the site's one passkey.
		case signIn
		/// Choose among the site's passkeys.
		case pickPasskey
		/// The site's passkeys and logins together, or the whole vault when it has neither.
		case list
	}

	/// `unlocked` is true when the key came from an unlock on this sheet, false when from a session
	/// kept since an earlier one. A login fills either way; only a passkey needs the fresh unlock.
	static func step(passkeys: Int, logins: Int, unlocked: Bool) -> Step {
		if logins > 0 || passkeys == 0 { return .list }
		if !unlocked { return .unlock }
		return passkeys == 1 ? .signIn : .pickPasskey
	}

	/// The hosts a request's logins are matched against: the page's, else its passkey's relying party.
	static func hosts(_ requested: [String], rpId: String) -> [String] {
		requested.isEmpty ? [AutofillMatch.normalizeHost(rpId)] : requested
	}
}
