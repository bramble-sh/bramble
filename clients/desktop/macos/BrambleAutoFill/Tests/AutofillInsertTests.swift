// What Insert offers from the vault: run with `pnpm test:appex` in clients/desktop.
import Foundation

@main
struct AutofillInsertTests {
	static var failures = 0

	static func check(_ ok: Bool, _ what: String, line: Int = #line) {
		if !ok {
			failures += 1
			print("FAIL line \(line): \(what)")
		}
	}

	static let now = Date(timeIntervalSince1970: 59)
	static let totpKey = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
	/// An HOTP key, which makes no code here.
	static let hotp = "otpauth://hotp/Example?secret=JBSWY3DPEHPK3PXP&counter=1"

	static func main() {
		let login = InsertItem.login(
			id: "l", name: "GitHub", username: "ada", password: "pw", totp: totpKey,
			custom: [ItemField(key: "custom", value: "blue", label: "Colour"), ItemField(key: "custom", value: "", label: "Empty")])
		check(login.fields.map(\.key) == ["username", "password", "totp", "custom"], "a login's fields, empty ones left out")
		check(login.detail == "ada", "a login by its username")
		let bare = InsertItem.login(id: "b", name: "B", username: "", password: "pw", totp: hotp, custom: nil)
		check(bare.fields.map(\.key) == ["password"], "no username, no code from a broken key")

		let card = InsertItem.item(VaultItem(recordId: "c", kind: "card", name: "Visa", fields: [
			ItemField(key: "cardholder", value: "Ada L"), ItemField(key: "number", value: "4111 1111 1111 1234"),
			ItemField(key: "expiry", value: "04/29"), ItemField(key: "cvv", value: "123"),
		]))
		check(card?.kind == .card && card?.detail == "•••• 1234", "a card by its last four")
		let person = InsertItem.item(VaultItem(recordId: "p", kind: "identity", name: "Me", fields: [
			ItemField(key: "name", value: "Ada Lovelace"), ItemField(key: "email", value: ""),
		]))
		check(person?.detail == "Ada Lovelace" && person?.fields.count == 1, "an identity by its email, else its name")
		check(InsertItem.item(VaultItem(recordId: "n", kind: "note", name: "N", fields: [ItemField(key: "x", value: "y")])) == nil,
			"a kind Insert doesn't know")
		check(InsertItem.item(VaultItem(recordId: "e", kind: "identity", name: "E", fields: [])) == nil, "nothing in it")

		let list = { (list: InsertList, query: String) in
			list.rows(query: query).map { row -> String in
				switch row {
				case .nothing: return "nothing"
				case .kind(let kind): return "\(kind)"
				case .vault(let at, _): return "[\(list.vaults[at].name)]"
				case .item(let item, _, let last): return item.name + (last ? " x" : "")
				case .unlock(let vault): return "unlock \(vault.name)"
				}
			}
		}
		guard let card, let person else { return check(false, "a card and an identity") }
		let home = VaultItems(name: "Home", color: nil, items: [login, bare, card])
		check(list(InsertList(vaults: [home]), "") == ["login", "GitHub", "B", "card", "Visa"], "each kind under its heading")
		check(list(InsertList(vaults: [home]), "1234") == ["card", "Visa"], "a search keeps the headings")
		check(list(InsertList(vaults: [home]), "nowhere") == ["nothing"], "nothing found")
		let work = VaultItems(name: "Work", color: nil, items: [card, person])
		let shut = ClosedVault(id: "s", name: "Shared", color: nil)
		let several = InsertList(vaults: [home, work], closed: [shut])
		check(
			list(several, "") == [
				"unlock Shared", "login", "[Home]", "GitHub", "B x", "card", "[Home]", "Visa x", "[Work]", "Visa x",
				"identity", "[Work]", "Me x",
			], "with several open, each vault's under its name: \(list(several, ""))")
		check(list(several, "me") == ["identity", "[Work]", "Me x", "unlock Shared"], "a search leads with what it found")

		let us = Locale(identifier: "en_US")
		let shown = { (key: String, value: String) in InsertText.shown(ItemField(key: key, value: value), now: now, locale: us) }
		check(shown("password", "pw") == InsertText.mask && shown("cvv", "123") == InsertText.mask
			&& shown("custom", "blue") == InsertText.mask, "secrets masked")
		check(shown("number", "4111-1111-1111-1234") == "•••• 1234", "a card number by its last four")
		check(shown("username", "ada") == "ada", "the rest as it is")
		check(shown("totp", totpKey) == Totp.generate(totpKey, now: now), "a code as it is now")

		let text = { (key: String, value: String, locale: Locale) in
			InsertText.text(ItemField(key: key, value: value), now: now, locale: locale)
		}
		check(text("totp", totpKey, us) == Totp.generate(totpKey, now: now), "a code inserted, never its key")
		check(text("totp", hotp, us) == nil, "no code, nothing inserted")
		check(text("country", "de", us) == "Germany", "a country code by its name")
		check(text("country", "DE", Locale(identifier: "de_DE")) == "Deutschland", "in the locale's language")
		check(text("country", "Atlantis", us) == "Atlantis", "a country as typed")
		check(text("birthday", "1990-12-31", us) == "12/31/1990", "a birthday as the locale writes a date")
		check(text("birthday", "1990-12-31", Locale(identifier: "de_DE")) == "31.12.1990", "German order")
		check(text("birthday", "sometime", us) == "sometime", "a birthday not in ISO form, as typed")
		check(text("password", "pw", us) == "pw", "a secret inserted as it is")

		if failures > 0 {
			print("\(failures) failure(s)")
			exit(1)
		}
		print("autofill insert: all checks passed")
	}
}
