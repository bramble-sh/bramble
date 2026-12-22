import AuthenticationServices
import CryptoKit
import LocalAuthentication
import Security
import SwiftUI
import UIKit

// AutoFill Credential Provider. Authenticate FIRST, then reveal entries: on launch it
// shows an unlock screen (Face ID / passcode, or the master password). Only once it has
// the VEK does it decrypt the login list (stored encrypted under the VEK in the shared
// App Group) and show it. Nothing about the vault - names, usernames, passwords - is
// readable before the user authenticates. The crypto is the shared Rust core
// (VaultCryptoFFI); the master-password path runs Argon2id natively (no biometrics
// needed). UI is SwiftUI drawn as the app draws (AutofillTheme.swift, shared with macOS):
// its colours in light and dark, its tint, tiles and typefaces. docs/mobile-port.md.

// Localized lookup from the extension's String Catalog (Localizable.xcstrings).
// Interpolations become format keys (%@, %lld) that the catalog translates.
private func loc(_ key: String.LocalizationValue) -> String { String(localized: key) }

// --- design tokens (AutofillTheme.swift: the app's colours, light and dark by the system's) ---

extension Color {
	fileprivate init(light: RGBA, dark: RGBA) {
		self.init(
			uiColor: UIColor { traits in
				let c = traits.userInterfaceStyle == .dark ? dark : light
				return UIColor(red: c.r, green: c.g, blue: c.b, alpha: c.a)
			})
	}
}
private enum Theme {
	static let background = Color(light: Palette.light.background, dark: Palette.dark.background)
	static let card = Color(light: Palette.light.card, dark: Palette.dark.card)
	static let foreground = Color(light: Palette.light.foreground, dark: Palette.dark.foreground)
	static let muted = Color(light: Palette.light.muted, dark: Palette.dark.muted)
	static let border = Color(light: Palette.light.border, dark: Palette.dark.border)
	static let fill = Color(light: Palette.light.fill, dark: Palette.dark.fill)
	static let fieldBorder = Color(light: Palette.light.fieldBorder, dark: Palette.dark.fieldBorder)
	static let primary = Color(light: Palette.light.primary, dark: Palette.dark.primary)
	static let onPrimary = Color(light: Palette.light.onPrimary, dark: Palette.dark.onPrimary)
	static let destructive = Color(light: Palette.light.destructive, dark: Palette.dark.destructive)
	/// The open vault's tint (its colour, which the app leaves with its copy), or Bramble's own: words
	/// that act. The glyph is in the text's colour, as in the app.
	static var ink: Color {
		let color = SheetVault.color
		return Color(light: Tint.ink(color, dark: false), dark: Tint.ink(color, dark: true))
	}

	/// An entry's soft tile and its letters, by its name, as in the app's list.
	static func tile(_ name: String) -> (fill: Color, ink: Color) {
		let light = EntryTile.colors(name, dark: false)
		let dark = EntryTile.colors(name, dark: true)
		return (Color(light: light.fill, dark: dark.fill), Color(light: light.ink, dark: dark.ink))
	}
}

extension Font {
	/// The text style's size in Inter, which grows with Dynamic Type as the style does; the
	/// system's font if the bundled ones didn't load.
	fileprivate static func app(_ style: Font.TextStyle, weight: Int = 400) -> Font {
		guard BrambleFonts.ready else { return .system(style).weight(systemWeight(weight)) }
		return .custom(BrambleFonts.name(weight: weight), size: pointSize(style), relativeTo: style)
	}

	/// Nunito, bold, for a title.
	fileprivate static func heading(_ style: Font.TextStyle) -> Font {
		guard BrambleFonts.ready else { return .system(style).weight(.bold) }
		return .custom(BrambleFonts.name(weight: 700, heading: true), size: pointSize(style), relativeTo: style)
	}

	/// Each style's size at the default Dynamic Type size (Large).
	private static func pointSize(_ style: Font.TextStyle) -> CGFloat {
		switch style {
		case .largeTitle: 34
		case .title: 28
		case .title2: 22
		case .title3: 20
		case .headline, .body: 17
		case .callout: 16
		case .subheadline: 15
		case .footnote: 13
		case .caption: 12
		case .caption2: 11
		@unknown default: 17
		}
	}

	private static func systemWeight(_ weight: Int) -> Font.Weight {
		weight >= 700 ? .bold : weight >= 600 ? .semibold : weight >= 500 ? .medium : .regular
	}
}

/// The app's pill: black on light, white on dark; or, not filled, an outline.
private struct PillButtonStyle: ButtonStyle {
	var filled = true
	func makeBody(configuration: Configuration) -> some View {
		configuration.label
			.font(.app(.subheadline, weight: 600))
			.frame(maxWidth: .infinity).padding(.vertical, 13)
			.foregroundColor(filled ? Theme.onPrimary : Theme.foreground)
			.background(filled ? Theme.primary : Color.clear)
			.clipShape(Capsule())
			.overlay(filled ? nil : RoundedRectangle(cornerRadius: 999).strokeBorder(Theme.border, lineWidth: 1))
			.opacity(configuration.isPressed ? 0.85 : 1)
			.scaleEffect(configuration.isPressed ? 0.98 : 1)
			.contentShape(Capsule())
	}
}

/// Words that act, in the tint, as the app's Cancel and links are.
private struct TextButtonStyle: ButtonStyle {
	func makeBody(configuration: Configuration) -> some View {
		configuration.label
			.font(.app(.body, weight: 500))
			.foregroundColor(Theme.ink)
			.opacity(configuration.isPressed ? 0.6 : 1)
			.contentShape(Rectangle())
	}
}

/// The app's field: a soft fill inside an edge that clears 3:1. A search field is a pill. The edge
/// is drawn inside the shape, as a CSS border is.
private struct FieldBox: ViewModifier {
	var pill = false
	func body(content: Content) -> some View {
		let shape = RoundedRectangle(cornerRadius: pill ? 999 : 14, style: pill ? .circular : .continuous)
		return content
			.padding(.horizontal, pill ? 16 : 14).padding(.vertical, 12)
			.background(Theme.fill, in: shape)
			.overlay(shape.strokeBorder(Theme.fieldBorder, lineWidth: 1))
	}
}

/// A sheet's top line: the glyph, its title in Nunito, and Cancel in the tint; a hairline under.
private struct SheetHeader: View {
	let title: Text
	let onCancel: () -> Void

	init(title: LocalizedStringKey, onCancel: @escaping () -> Void) {
		self.title = Text(title)
		self.onCancel = onCancel
	}

	/// Titled by what the person saved (an item's name), which is not to be translated.
	init(verbatim: String, onCancel: @escaping () -> Void) {
		title = Text(verbatim: verbatim)
		self.onCancel = onCancel
	}

	var body: some View {
		VStack(spacing: 0) {
			VStack(alignment: .leading, spacing: 10) {
				if let vault = VaultTag.name { VaultTag(name: vault, switchable: true) }
				HStack(spacing: 10) {
					Glyph(size: 26)
					title.font(.heading(.title3)).foregroundColor(Theme.foreground)
						.sheetTitle()
					Spacer()
					Button("Cancel", action: onCancel).buttonStyle(TextButtonStyle())
				}
			}
			.sheetTitleRow()
			.padding(.horizontal, 20).padding(.top, 16).padding(.bottom, 12)
			Rectangle().fill(Theme.border).frame(height: 1)
		}
	}
}

/// The vault the sheet has open, for the views drawn after it is chosen: its tint, its name, and the
/// vaults its menu offers (none for a request that names its vault).
private enum SheetVault {
	static var id: String?
	static var color: String?
	static var name: String?
	/// Whether the phone has copies of other vaults, so the sheets name this one.
	static var several = false
	static var menu: [(id: String, name: String)] = []
	static var choose: (String) -> Void = { _ in }
}

/// The vault a sheet reads and saves to, at its top left once there is more than one: its name beside
/// a dot in its colour, so it's clear where a login goes. Where `switchable`, a menu of every vault.
private struct VaultTag: View {
	let name: String
	var switchable = false
	@ScaledMetric private var dot: CGFloat = 8

	/// The open vault's name, while there are others to tell it from.
	static var name: String? {
		SheetVault.several ? (SheetVault.name ?? String(localized: "Unnamed vault")) : nil
	}

	var body: some View {
		if switchable, !SheetVault.menu.isEmpty {
			Menu {
				VaultMenuItems()
			} label: {
				HStack(spacing: 6) {
					label
					Image(systemName: "chevron.down").font(.app(.caption2, weight: 600)).foregroundColor(Theme.muted)
				}
			}
			.accessibilityLabel(Text("\(name), choose a different vault"))
		} else {
			label
				.accessibilityElement(children: .ignore)
				.accessibilityLabel(Text("Vault: \(name)"))
		}
	}

	private var label: some View {
		HStack(spacing: 6) {
			Circle().fill(Theme.ink).frame(width: dot, height: dot)
			Text(verbatim: name).font(.app(.footnote, weight: 600)).foregroundColor(Theme.foreground)
				.lineLimit(1)
		}
	}
}

/// Every vault, for a vault menu, with the open one ticked. Choosing another opens it in the sheet.
private struct VaultMenuItems: View {
	var body: some View {
		Picker(selection: Binding(get: { SheetVault.id ?? "" }, set: { SheetVault.choose($0) })) {
			ForEach(SheetVault.menu, id: \.id) { vault in
				Text(verbatim: vault.name).tag(vault.id)
			}
		} label: {
			EmptyView()
		}
		.pickerStyle(.inline)
	}
}

/// The unlock screen's title, as the app's: the vault's name, and with others to switch to, a pill
/// that opens the vault menu.
private struct VaultTitle: View {
	var body: some View {
		let name = SheetVault.name ?? "Bramble"
		if SheetVault.menu.isEmpty {
			Text(verbatim: name).font(.heading(.title)).foregroundColor(Theme.foreground)
				.multilineTextAlignment(.center)
		} else {
			Menu {
				VaultMenuItems()
			} label: {
				HStack(spacing: 4) {
					Text(verbatim: name).font(.heading(.title)).foregroundColor(Theme.foreground).lineLimit(1)
					Image(systemName: "chevron.down").font(.app(.title3)).foregroundColor(Theme.muted)
				}
				.padding(.leading, 14).padding(.trailing, 10).padding(.vertical, 2)
				.background(Theme.fill, in: Capsule())
			}
			.accessibilityLabel(Text("\(name), choose a different vault"))
		}
	}
}

// Decoded once: the header redraws on every keystroke.
private let brambleGlyphImage: UIImage? = Data(base64Encoded: brambleGlyphBase64).flatMap { UIImage(data: $0) }

private struct Glyph: View {
	let size: CGFloat
	var body: some View {
		if let img = brambleGlyphImage {
			Image(uiImage: img).renderingMode(.template).resizable().scaledToFit()
				.frame(width: size, height: size).foregroundColor(Theme.foreground)
		} else {
			Color.clear.frame(width: size, height: size)
		}
	}
}

// --- text size (docs/display-accessibility.md) ---

/// The Dynamic Type size nearest a Text size step chosen in the app's Settings, by how much larger
/// than the default each makes body text (17pt at Large).
private func nearestTypeSize(toStep step: Double) -> DynamicTypeSize {
	let sizes: [(DynamicTypeSize, Double)] = [
		(.xSmall, 14), (.small, 15), (.medium, 16), (.large, 17), (.xLarge, 19), (.xxLarge, 21),
		(.xxxLarge, 23), (.accessibility1, 28), (.accessibility2, 33), (.accessibility3, 40),
		(.accessibility4, 47), (.accessibility5, 53),
	]
	let nearest = sizes.min { abs($0.1 / 17 - step) < abs($1.1 / 17 - step) }
	return nearest?.0 ?? .large
}

extension View {
	/// The app's Text size when it is a step rather than System; the system's Dynamic Type
	/// otherwise, which the text styles below follow by themselves.
	@ViewBuilder fileprivate func appTextSize() -> some View {
		let step =
			UserDefaults(suiteName: BrambleVault.appGroup)?.object(forKey: BrambleVault.textSizeKey)
			as? Double
		if let step {
			self.dynamicTypeSize(nearestTypeSize(toStep: step))
		} else {
			self
		}
	}
}

// --- list (shown only after auth) ---

/// A button's icon beside its label, or over it at the accessibility sizes, where beside it would
/// leave the label a word a line.
private struct IconAndLabel<Content: View>: View {
	@Environment(\.dynamicTypeSize) private var typeSize
	@ViewBuilder let content: () -> Content
	var body: some View {
		if typeSize.isAccessibilitySize {
			VStack(spacing: 6, content: content).multilineTextAlignment(.center)
		} else {
			HStack(spacing: 8, content: content)
		}
	}
}

extension View {
	/// A sheet's title beside its Cancel button: shrinks to fit rather than break a word.
	fileprivate func sheetTitle() -> some View { lineLimit(1).minimumScaleFactor(0.6) }

	/// The title row stops growing at the first accessibility size, as the app's headings grow
	/// less than its text: past it "Bramble" and "Cancel" broke mid-word.
	fileprivate func sheetTitleRow() -> some View { dynamicTypeSize(...DynamicTypeSize.accessibility1) }
}

/// The app's list row: a round tile in the entry's own colour, the name over its username, and a
/// hairline under it from where the text starts.
private struct RowView: View {
	let name: String
	/// The line under the name: a login's username, a card's last digits.
	let detail: String
	@ScaledMetric private var avatar: CGFloat = 38
	@Environment(\.dynamicTypeSize) private var typeSize
	var body: some View {
		let tile = Theme.tile(name)
		HStack(spacing: 12) {
			// At the accessibility sizes the initials give their width to the name.
			if !typeSize.isAccessibilitySize {
				Text(initials(name))
					.font(.app(.caption, weight: 600))
					.foregroundColor(tile.ink)
					.frame(width: avatar, height: avatar)
					.background(tile.fill)
					.clipShape(Circle())
			}
			VStack(alignment: .leading, spacing: 2) {
				Text(name).font(.app(.callout, weight: 600)).foregroundColor(Theme.foreground)
				Text(breakable(detail)).font(.app(.subheadline)).foregroundColor(Theme.muted)
					.lineLimit(typeSize.isAccessibilitySize ? nil : 1)
			}
			Spacer(minLength: 0)
		}
		.padding(.vertical, 10)
		.contentShape(Rectangle())
		.overlay(alignment: .bottom) {
			Rectangle().fill(Theme.border).frame(height: 1)
				.padding(.leading, typeSize.isAccessibilitySize ? 0 : avatar + 12)
		}
	}
}

private struct CredentialListView: View {
	@ScaledMetric private var avatar: CGFloat = 38
	let matches: [Cred]
	let all: [Cred]
	let requestedHost: String?
	let onSelect: (Cred) -> Void
	/// Nil where a new login has nothing to fill (a one-time-code field).
	let onNew: (() -> Void)?
	let onCancel: () -> Void
	/// The site's passkeys, above its logins, when a page's passkey request opened the sheet.
	let passkeys: [Passkey]
	let onPasskey: (Passkey) -> Void
	let title: LocalizedStringKey
	let newLabel: LocalizedStringKey
	@State private var showAll = false
	@State private var query = ""
	// Search text per login, lowercased once here instead of on every keystroke.
	private let haystacks: [String]

	init(
		matches: [Cred], all: [Cred], requestedHost: String?, onSelect: @escaping (Cred) -> Void,
		onNew: (() -> Void)?, onCancel: @escaping () -> Void, passkeys: [Passkey] = [],
		onPasskey: @escaping (Passkey) -> Void = { _ in }, title: LocalizedStringKey = "Bramble",
		newLabel: LocalizedStringKey = "New login"
	) {
		self.passkeys = passkeys
		self.onPasskey = onPasskey
		self.title = title
		self.newLabel = newLabel
		self.matches = matches
		self.all = all
		self.requestedHost = requestedHost
		self.onSelect = onSelect
		self.onNew = onNew
		self.onCancel = onCancel
		haystacks = all.map { "\($0.name) \($0.username) \($0.services.joined(separator: " "))".lowercased() }
		// iOS 15's List is a UITableView with an opaque background; iOS 16+ uses scrollContentBackground.
		if #unavailable(iOS 16.0) { UITableView.appearance().backgroundColor = .clear }
	}

	// The list as flat rows, so `List` builds only what is on screen. Building every row at once
	// got the extension killed at its memory cap (220 MB) on a vault of ~1,800 logins.
	private enum Item: Identifiable {
		case label(String)
		case passkey(Passkey)
		case login(Cred)
		case showAll(Int)
		case newLogin

		var id: String {
			switch self {
			case .label(let text): return "label:\(text)"
			case .passkey(let pk): return "passkey:\(pk.credentialId)"
			case .login(let cred): return "login:\(cred.recordId)"
			case .showAll: return "showAll"
			case .newLogin: return "newLogin"
			}
		}
	}

	// "New login" leads, ahead of the page's matches: on a sign-up form it is the row wanted.
	private var items: [Item] {
		(onNew == nil ? [] : [.newLogin]) + listItems
	}

	// A search collapses the sections: the point of typing is that the thing you want is not
	// where the page's own matches are, so scope it to the whole vault and show one flat list.
	// Every token must appear somewhere in the entry, matching the main app's search (and
	// Android's) rather than testing the raw string: "acme staging" found nothing, because no
	// one field contains that string. The haystack is joined, not searched per field, so the
	// tokens may land in different ones - which is what makes a name plus a domain work.
	private var listItems: [Item] {
		if all.isEmpty { return [] }
		let tokens = query.lowercased().split(whereSeparator: { $0.isWhitespace })
		if !tokens.isEmpty {
			let found = zip(all, haystacks).filter { _, hay in tokens.allSatisfy { hay.contains($0) } }.map(\.0)
			if found.isEmpty { return [.label(loc("No logins matching \(query)"))] }
			return [.label(loc("Results (\(found.count))"))] + found.map(Item.login)
		}
		if matches.isEmpty && passkeys.isEmpty {
			// No domain match for this page: show the whole vault.
			let title = requestedHost.map { loc("No matches for \($0)") } ?? loc("Items (\(all.count))")
			return [.label(title)] + all.map(Item.login)
		}
		// Filter to the page's logins; the rest are one tap away.
		var rows =
			[Item.label(requestedHost.map { loc("For \($0)") } ?? loc("Matches"))] + passkeys.map(Item.passkey)
			+ matches.map(Item.login)
		let matched = Set(matches.map(\.recordId))
		let others = all.filter { !matched.contains($0.recordId) }
		if !others.isEmpty {
			rows += showAll ? [.label(loc("All items"))] + others.map(Item.login) : [.showAll(others.count)]
		}
		return rows
	}

	var body: some View {
		VStack(spacing: 0) {
			SheetHeader(title: title, onCancel: onCancel)

			if all.isEmpty && onNew == nil {
				Spacer()
				Text("No logins saved yet.\nAdd one in Bramble.")
					.font(.app(.footnote)).foregroundColor(Theme.muted).multilineTextAlignment(.center).padding(24)
				Spacer()
			} else {
				if !all.isEmpty { SearchField(query: $query, placeholder: "Search logins") }
				List {
					ForEach(items) { item in itemView(item).sheetRow() }
				}
				.sheetList()
			}
		}
		.frame(maxWidth: .infinity, maxHeight: .infinity)
		.background(Theme.background.ignoresSafeArea())
	}

	@ViewBuilder
	private func itemView(_ item: Item) -> some View {
		switch item {
		case .label(let text):
			SectionLabel(text: text)
		case .passkey(let pk):
			Button { onPasskey(pk) } label: { PasskeyRowView(passkey: pk) }.buttonStyle(.plain)
		case .login(let cred):
			Button { onSelect(cred) } label: { RowView(name: cred.name, detail: cred.username) }.buttonStyle(.plain)
		case .newLogin:
			Button { onNew?() } label: {
				// As the app's "Create new vault" row: a dashed round tile, the words beside it.
				HStack(spacing: 12) {
					Image(systemName: "plus").font(.app(.body, weight: 600))
						.foregroundColor(Theme.muted)
						.frame(width: avatar, height: avatar)
						.overlay(Circle().strokeBorder(Theme.fieldBorder, style: StrokeStyle(lineWidth: 1, dash: [3, 3])))
						.accessibilityHidden(true)
					Text(newLabel).font(.app(.callout, weight: 600)).foregroundColor(Theme.foreground)
					Spacer(minLength: 0)
				}
				.padding(.vertical, 10)
				.contentShape(Rectangle())
				.overlay(alignment: .bottom) {
					Rectangle().fill(Theme.border).frame(height: 1).padding(.leading, avatar + 12)
				}
				.padding(.top, 8)
			}
			.buttonStyle(.plain)
		case .showAll(let count):
			Button { showAll = true } label: {
				Text("Show all items (\(count) more)")
					.font(.app(.subheadline, weight: 500))
					.foregroundColor(Theme.ink)
					.frame(maxWidth: .infinity, alignment: .leading)
					.padding(.vertical, 12)
			}
			.buttonStyle(.plain)
		}
	}
}

// Styled to match the master-password field on the unlock screen rather than using
// `.searchable`, which needs a NavigationStack this hosted view does not have.
private struct SearchField: View {
	@Binding var query: String
	let placeholder: LocalizedStringKey
	var body: some View {
		HStack(spacing: 8) {
			Image(systemName: "magnifyingglass").font(.app(.subheadline)).foregroundColor(Theme.muted)
			TextField(placeholder, text: $query)
				.font(.app(.body))
				.autocorrectionDisabled()
				.textInputAutocapitalization(.never)
				.foregroundColor(Theme.foreground)
			if !query.isEmpty {
				Button { query = "" } label: {
					Image(systemName: "xmark.circle.fill").font(.subheadline)
						.foregroundColor(Theme.muted)
				}
				.buttonStyle(.plain)
				.accessibilityLabel("Clear search")
			}
		}
		// The app's search: a pill.
		.modifier(FieldBox(pill: true))
		.padding(.horizontal, 20)
		.padding(.top, 12)
	}
}

private struct SectionLabel: View {
	let text: String
	var body: some View {
		Text(text)
			.font(.app(.footnote)).foregroundColor(Theme.muted).padding(.top, 16).padding(.bottom, 2)
			.frame(maxWidth: .infinity, alignment: .leading)
	}
}

private struct ClearListBackground: ViewModifier {
	func body(content: Content) -> some View {
		if #available(iOS 16.0, *) { content.scrollContentBackground(.hidden) } else { content }
	}
}

extension View {
	/// A row of a sheet's list: the page's margins, no system separator (rows draw their own hairline).
	fileprivate func sheetRow() -> some View {
		listRowInsets(EdgeInsets(top: 0, leading: 20, bottom: 0, trailing: 20))
			.listRowSeparator(.hidden)
			.listRowBackground(Theme.background)
	}

	/// A sheet's list on the sheet's own background, rows as tall as their content.
	fileprivate func sheetList() -> some View {
		listStyle(.plain)
			.modifier(ClearListBackground())
			.environment(\.defaultMinListRowHeight, 0)
			.safeAreaInset(edge: .bottom) { Color.clear.frame(height: 14) }
	}
}

// --- new login (a sign-up form: make the login here, fill it, and leave it for the app to save) ---

/// The generator settings the app mirrors to the App Group; the app's defaults before it has.
private func generatorSettings() -> GeneratorSettings {
	UserDefaults(suiteName: BrambleVault.appGroup)?.data(forKey: BrambleVault.generatorKey)
		.flatMap { try? JSONDecoder().decode(GeneratorSettings.self, from: $0) } ?? GeneratorSettings()
}

/// A password as the person's own generator makes one.
private func newPassword() -> String {
	PasswordGenerator.preferred(settings: generatorSettings()) { EffWordlist.bundled }
}

private struct NewLoginView: View {
	@State var name: String
	/// Queue the login for the app and fill it; false when it couldn't be queued.
	let onSave: (_ name: String, _ username: String, _ password: String) -> Bool
	let onCancel: () -> Void
	@State private var username = ""
	@State private var password = newPassword()
	@State private var failed = false
	@FocusState private var usernameFocused: Bool

	var body: some View {
		VStack(spacing: 0) {
			SheetHeader(title: "New login", onCancel: onCancel)
			ScrollView {
				VStack(alignment: .leading, spacing: 16) {
					field("Name") { TextField("", text: $name).accessibilityLabel(Text("Name")) }
					field("Username or email") {
						TextField("", text: $username).keyboardType(.emailAddress).focused($usernameFocused)
							.accessibilityLabel(Text("Username or email"))
					}
					field("Password") {
						HStack(spacing: 8) {
							TextField("", text: $password).font(.system(.subheadline, design: .monospaced))
								.accessibilityLabel(Text("Password"))
							Button { password = newPassword() } label: {
								Image(systemName: "arrow.clockwise").font(.app(.subheadline)).foregroundColor(Theme.muted)
							}
							.buttonStyle(.plain)
							.accessibilityLabel(Text("Generate new"))
						}
					}
					if failed {
						Text("Couldn't save this login.").font(.app(.footnote)).foregroundColor(Theme.destructive)
					}
					Button("Save and fill") {
						failed = !onSave(
							name.trimmingCharacters(in: .whitespacesAndNewlines),
							username.trimmingCharacters(in: .whitespacesAndNewlines), password)
					}
					.buttonStyle(PillButtonStyle())
					.disabled(password.isEmpty)
					.opacity(password.isEmpty ? 0.5 : 1)
				}
				.padding(.horizontal, 20).padding(.top, 16).padding(.bottom, 24)
			}
		}
		.frame(maxWidth: .infinity, maxHeight: .infinity)
		.background(Theme.background.ignoresSafeArea())
		.onAppear { usernameFocused = true }
	}

	private func field(_ label: LocalizedStringKey, @ViewBuilder input: () -> some View) -> some View {
		VStack(alignment: .leading, spacing: 6) {
			// The field carries the same label for VoiceOver.
			Text(label).font(.app(.footnote)).foregroundColor(Theme.muted)
				.accessibilityHidden(true)
			input()
				.font(.app(.body))
				.autocorrectionDisabled()
				.textInputAutocapitalization(.never)
				.foregroundColor(Theme.foreground)
				.modifier(FieldBox())
		}
	}
}

// A question with its answers, styled like the app's own cards rather than a system alert: the
// first answer a black pill, the others in words.
private struct PromptCard: View {
	let title: String
	let message: String
	let answers: [(label: String, action: () -> Void)]

	var body: some View {
		ZStack {
			Theme.background.opacity(0.88).ignoresSafeArea()
			// The app's dialog: round, its title in Nunito.
			VStack(alignment: .leading, spacing: 16) {
				if let vault = VaultTag.name { VaultTag(name: vault) }
				Text(title)
					.font(.heading(.title3)).foregroundColor(Theme.foreground)
				Text(message)
					.font(.app(.subheadline)).foregroundColor(Theme.muted)
					.fixedSize(horizontal: false, vertical: true)
				ForEach(answers.indices, id: \.self) { i in
					if i == 0 {
						Button(answers[i].label, action: answers[i].action).buttonStyle(PillButtonStyle())
					} else {
						Button(answers[i].label, action: answers[i].action).buttonStyle(TextButtonStyle())
							.frame(maxWidth: .infinity)
					}
				}
			}
			.padding(22).background(Theme.card)
			.clipShape(RoundedRectangle(cornerRadius: 26, style: .continuous))
			.overlay(RoundedRectangle(cornerRadius: 26, style: .continuous).strokeBorder(Theme.border, lineWidth: 1))
			.shadow(color: .black.opacity(0.25), radius: 24, y: 12)
			.padding(.horizontal, 24)
		}
	}
}

// --- save (iOS 26.2): what the person sees once the vault is open ---

/// What happened, briefly, before the sheet closes itself.
private struct SavedView: View {
	let message: String
	var body: some View {
		VStack(spacing: 12) {
			Image(systemName: "checkmark.circle.fill").font(.app(.largeTitle)).foregroundColor(Theme.ink)
				.accessibilityHidden(true)
			Text(message).font(.heading(.title3)).foregroundColor(Theme.foreground)
		}
		.frame(maxWidth: .infinity, maxHeight: .infinity)
		.overlay(alignment: .topLeading) {
			if let vault = VaultTag.name { VaultTag(name: vault).padding(.horizontal, 20).padding(.top, 16) }
		}
		.background(Theme.background.ignoresSafeArea())
	}
}

// --- insert (iOS 18): pick an item, then the value to put in the field ---

private struct InsertPickerView: View {
	let items: [InsertItem]
	let onSelect: (InsertItem) -> Void
	let onCancel: () -> Void
	@State private var query = ""
	private let haystacks: [String]

	init(items: [InsertItem], onSelect: @escaping (InsertItem) -> Void, onCancel: @escaping () -> Void) {
		self.items = items
		self.onSelect = onSelect
		self.onCancel = onCancel
		haystacks = items.map { "\($0.name) \($0.detail)".lowercased() }
	}

	private enum Row: Identifiable {
		case label(String)
		case item(InsertItem)

		var id: String {
			switch self {
			case .label(let text): return "label:\(text)"
			case .item(let item): return "item:\(item.id)"
			}
		}
	}

	// Each kind under its own heading; a search keeps the headings, as the matches can be of any kind.
	private var rows: [Row] {
		let tokens = query.lowercased().split(whereSeparator: { $0.isWhitespace })
		let shown = tokens.isEmpty
			? items : zip(items, haystacks).filter { _, hay in tokens.allSatisfy { hay.contains($0) } }.map(\.0)
		if shown.isEmpty {
			return [.label(items.isEmpty ? loc("Nothing saved yet.") : loc("Nothing matching \(query)"))]
		}
		return [(InsertItem.Kind.login, loc("Logins")), (.card, loc("Cards")), (.identity, loc("Identities"))]
			.flatMap { kind, title -> [Row] in
				let group = shown.filter { $0.kind == kind }
				return group.isEmpty ? [] : [.label(title)] + group.map(Row.item)
			}
	}

	var body: some View {
		VStack(spacing: 0) {
			SheetHeader(title: "Bramble", onCancel: onCancel)
			if !items.isEmpty { SearchField(query: $query, placeholder: "Search") }
			List {
				ForEach(rows) { row in
					Group {
						switch row {
						case .label(let text):
							SectionLabel(text: text)
						case .item(let item):
							Button { onSelect(item) } label: { RowView(name: item.name, detail: item.detail) }
								.buttonStyle(.plain)
						}
					}
					.sheetRow()
				}
			}
			.sheetList()
		}
		.frame(maxWidth: .infinity, maxHeight: .infinity)
		.background(Theme.background.ignoresSafeArea())
	}
}

private func fieldLabel(_ field: ItemField) -> String {
	switch field.key {
	case "username": return loc("Username")
	case "password": return loc("Password")
	case "totp": return loc("One-time code")
	case "cardholder": return loc("Cardholder name")
	case "number": return loc("Card number")
	case "expiry": return loc("Expires")
	case "cvv": return loc("CVV")
	case "name": return loc("Name")
	case "email": return loc("Email")
	case "phone": return loc("Phone")
	case "company": return loc("Company")
	case "street": return loc("Street address")
	case "city": return loc("City")
	case "region": return loc("Region")
	case "postalCode": return loc("Postal code")
	case "country": return loc("Country or region")
	case "birthday": return loc("Birthday")
	default: return field.label ?? ""
	}
}

private struct InsertFieldsView: View {
	let item: InsertItem
	let onInsert: (ItemField) -> Void
	/// Back to the list.
	let onCancel: () -> Void

	var body: some View {
		VStack(spacing: 0) {
			SheetHeader(verbatim: item.name, onCancel: onCancel)
			List {
				ForEach(item.fields.indices, id: \.self) { i in
					Button { onInsert(item.fields[i]) } label: { FieldRow(field: item.fields[i]) }
						.buttonStyle(.plain)
						.sheetRow()
				}
			}
			.sheetList()
		}
		.frame(maxWidth: .infinity, maxHeight: .infinity)
		.background(Theme.background.ignoresSafeArea())
	}
}

/// A value's name over the value as the list shows it (a secret masked, a code live).
private struct FieldRow: View {
	let field: ItemField
	@Environment(\.dynamicTypeSize) private var typeSize

	var body: some View {
		VStack(alignment: .leading, spacing: 2) {
			Text(fieldLabel(field)).font(.app(.footnote)).foregroundColor(Theme.muted)
			if field.key == "totp" {
				TimelineView(.periodic(from: .now, by: 1)) { context in value(at: context.date) }
			} else {
				value(at: Date())
			}
		}
		.padding(.vertical, 10)
		.frame(maxWidth: .infinity, alignment: .leading)
		.contentShape(Rectangle())
		.overlay(alignment: .bottom) { Rectangle().fill(Theme.border).frame(height: 1) }
		.accessibilityElement(children: .combine)
	}

	private func value(at now: Date) -> some View {
		let shown = InsertText.shown(field, now: now)
		return Text(breakable(shown)).font(.app(.body)).foregroundColor(Theme.foreground)
			.lineLimit(typeSize.isAccessibilitySize ? nil : 3)
			.accessibilityLabel(shown == InsertText.mask ? Text("Hidden") : Text(verbatim: shown))
	}
}

// --- passkey picker (only when several stored passkeys match one get() request) ---

/// A passkey as the picker and the login list show it: who it signs in, and where.
private struct PasskeyRowView: View {
	let passkey: Passkey
	@ScaledMetric private var avatar: CGFloat = 38
	@Environment(\.dynamicTypeSize) private var typeSize
	var body: some View {
		HStack(spacing: 12) {
			Image(systemName: "person.badge.key.fill").font(.app(.body))
				.foregroundColor(Theme.foreground)
				.frame(width: avatar, height: avatar).background(Theme.fill)
				.clipShape(Circle())
			VStack(alignment: .leading, spacing: 2) {
				Text(passkey.userName.isEmpty ? passkey.rpId : passkey.userName)
					.font(.app(.callout, weight: 600)).foregroundColor(Theme.foreground)
				Text(breakable(passkey.rpId)).font(.app(.subheadline)).foregroundColor(Theme.muted)
					.lineLimit(typeSize.isAccessibilitySize ? nil : 1)
			}
			Spacer(minLength: 0)
		}
		.padding(.vertical, 10)
		.contentShape(Rectangle())
		.overlay(alignment: .bottom) {
			Rectangle().fill(Theme.border).frame(height: 1).padding(.leading, avatar + 12)
		}
	}
}

private struct PasskeyPickerView: View {
	let choices: [Passkey]
	let onSelect: (Passkey) -> Void
	let onCancel: () -> Void

	var body: some View {
		VStack(spacing: 0) {
			SheetHeader(title: "Choose a passkey", onCancel: onCancel)
			ScrollView {
				VStack(alignment: .leading, spacing: 0) {
					ForEach(choices, id: \.credentialId) { pk in
						Button { onSelect(pk) } label: { PasskeyRowView(passkey: pk) }.buttonStyle(.plain)
					}
				}
				.padding(.horizontal, 20).padding(.top, 16).padding(.bottom, 24)
			}
		}
		.frame(maxWidth: .infinity, maxHeight: .infinity)
		.background(Theme.background.ignoresSafeArea())
	}
}

// --- unlock screen (shown first) ---

private final class UnlockModel: ObservableObject {
	@Published var busy = false
	@Published var error: String?
	@Published var focusPassword = false
	let hasBiometric: Bool
	let biometricLabel: String
	let biometricSymbol: String
	let onBiometric: () -> Void
	let onPassword: (String) -> Void
	let onCancel: () -> Void
	init(
		hasBiometric: Bool, biometricLabel: String, biometricSymbol: String,
		onBiometric: @escaping () -> Void,
		onPassword: @escaping (String) -> Void, onCancel: @escaping () -> Void
	) {
		self.hasBiometric = hasBiometric
		self.biometricLabel = biometricLabel
		self.biometricSymbol = biometricSymbol
		self.onBiometric = onBiometric
		self.onPassword = onPassword
		self.onCancel = onCancel
	}
}

// Mirrors the app's unlock screen: the glyph, the vault's name in Nunito (a menu of the others when
// there are several), what it asks for, then (when a cached key exists) a Face ID / passcode pill and
// the master-password field. One surface, no card behind the form.
private struct UnlockView: View {
	@ObservedObject var model: UnlockModel
	@Environment(\.dynamicTypeSize) private var typeSize
	@State private var password = ""
	@State private var showPassword = false
	@FocusState private var focused: Bool

	var body: some View {
		VStack(spacing: 0) {
			HStack {
				Spacer()
				Button("Cancel", action: model.onCancel).buttonStyle(TextButtonStyle())
			}
			.padding(.horizontal, 20)
			.padding(.top, 16)

			ScrollView {
				VStack(spacing: 0) {
					Glyph(size: 64).padding(.top, 24).padding(.bottom, 14)
					VaultTitle().disabled(model.busy)
					Text("Unlock your vault to proceed")
						.font(.app(.callout))
						.foregroundColor(Theme.muted)
						.multilineTextAlignment(.center)
						.fixedSize(horizontal: false, vertical: true)
						.padding(.top, 4).padding(.bottom, 24)

					VStack(spacing: 12) {
						if model.hasBiometric {
							Button {
								model.error = nil
								model.busy = true
								model.onBiometric()
							} label: {
								IconAndLabel {
									Image(systemName: model.biometricSymbol)
									Text("Unlock with \(model.biometricLabel)")
								}
							}
							.buttonStyle(PillButtonStyle())
							.disabled(model.busy)
						}

						// At the accessibility sizes a placeholder would be cut short, so the field gets
						// a label over it instead.
						VStack(alignment: .leading, spacing: 6) {
							if typeSize.isAccessibilitySize {
								Text("Master password").font(.app(.footnote)).foregroundColor(Theme.muted)
									.accessibilityHidden(true)
							}
							HStack(spacing: 10) {
								Image(systemName: "lock").font(.app(.subheadline)).foregroundColor(Theme.muted)
									.accessibilityHidden(true)
								Group {
									if showPassword {
										TextField(placeholder, text: $password)
									} else {
										SecureField(placeholder, text: $password)
									}
								}
								.font(.app(.body))
								.accessibilityLabel(Text("Master password"))
								.textContentType(.password)
								.autocorrectionDisabled()
								.textInputAutocapitalization(.never)
								.focused($focused)
								.foregroundColor(Theme.foreground)
								.onSubmit(submit)
								Button { showPassword.toggle() } label: {
									Image(systemName: showPassword ? "eye.slash" : "eye")
										.font(.app(.subheadline)).foregroundColor(Theme.muted)
								}
							}
							.modifier(FieldBox())
						}

						if let error = model.error {
							Text(error).font(.app(.footnote)).foregroundColor(Theme.destructive)
								.frame(maxWidth: .infinity, alignment: .leading)
						}

						// With Face ID offered first, the password's button is the outline beside it.
						Button(action: submit) {
							IconAndLabel {
								if model.busy {
									ProgressView().tint(model.hasBiometric ? Theme.foreground : Theme.onPrimary)
								}
								Text("Unlock Vault")
							}
						}
						.buttonStyle(PillButtonStyle(filled: !model.hasBiometric))
						.disabled(model.busy || password.isEmpty)
					}
				}
				.padding(.horizontal, 24)
				.padding(.bottom, 24)
			}
		}
		.frame(maxWidth: .infinity, maxHeight: .infinity)
		.background(Theme.background.ignoresSafeArea())
		.onAppear {
			// The automatic Face ID / passcode prompt is fired from the controller's
			// viewDidAppear, not here: .onAppear is too early for the Keychain to present it.
			if !model.hasBiometric { focused = true }
		}
		.onReceive(model.$focusPassword) { if $0 { focused = true } }
	}

	private var placeholder: LocalizedStringKey {
		typeSize.isAccessibilitySize ? "" : "Master password"
	}

	private func submit() {
		guard !model.busy, !password.isEmpty else { return }
		model.error = nil
		model.busy = true
		model.onPassword(password)
	}
}

// --- save + generate types (iOS 26.2) ---

extension Cred: SaveCandidate {}

/// A save request in the terms AutofillSave reads.
private struct SaveRequest {
	let hosts: [String]
	let name: String
	let url: String
	let username: String
	let password: String
	let event: SaveEvent

	@available(iOS 26.2, *)
	init(_ request: ASSavePasswordRequest) {
		hosts = AutofillMatch.hosts([request.serviceIdentifier])
		let host = hosts.first ?? ""
		// A website is named by its host, as New login names it; an app by its own name.
		let appName = [request.title, request.serviceIdentifier.displayName]
			.compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }.first { !$0.isEmpty }
		name = host.isEmpty ? appName ?? "" : host
		url = host.isEmpty ? "" : "https://\(host)"
		username = request.credential.user
		password = request.credential.password
		switch request.event {
		case .userInitiated: event = .userInitiated
		case .generatedPasswordFilled: event = .generatedPasswordFilled
		default: event = .formDidDisappear
		}
	}

	var pending: PendingLogin {
		PendingLogin(name: name, url: url, username: username, password: password)
	}
}

@available(iOS 26.2, *)
extension PasswordGenerator.Kind {
	fileprivate var system: ASGeneratedPassword.Kind {
		switch self {
		case .strong: return .strong
		case .alphanumeric: return .alphanumeric
		case .passphrase: return .passphrase
		}
	}
}

// --- provider controller ---

class CredentialProviderViewController: ASCredentialProviderViewController {
	// All shared identifiers (App Group, Keychain group/service/account, keys) live in
	// BrambleVault, compiled into both the app and this extension so they cannot drift.
	// Keep-unlocked session (BrambleVault.sessionService): the VEK cached behind device-
	// unlock only for the configured window, so fills within it need no re-auth.

	private enum VekOutcome { case ok(String), missing, denied(String) }

	private var pendingHosts: [String] = []
	private var pendingRecordId: String?
	// Set while satisfying a one-time-code request (iOS 18+): onUnlocked() completes with a
	// generated code instead of the password. A plain Bool so it needs no iOS-18 SDK type.
	private var pendingOneTimeCode = false
	// Set while satisfying a passkey get(); onUnlocked() branches to the assertion path.
	private var pendingPasskey: PasskeyGet?
	// The key came from an unlock on this sheet, not the keep-unlocked session: only then may a
	// passkey sign in, since its assertion says the user was verified.
	private var unlockedHere = false
	// Set while satisfying a passkey create(); onUnlocked() branches to the registration path.
	private var pendingPasskeyCreate: PasskeyCreate?
	// Set while answering a save (iOS 26.2): onUnlocked() decides against the open vault.
	private var pendingSave: SaveRequest?
	// Set while choosing text to insert (iOS 18+): onUnlocked() lists the vault's items.
	private var pendingInsert = false
	private var model: UnlockModel?
	// The vault copy this request opened (AutofillCopies), and the copies its menu offers; none when
	// the request named its vault (a suggestion, a passkey a sign-in lists).
	private var copy: VaultCopy?
	private var copies: [VaultCopy] = []
	// The sheet is on screen, so a prompt can be put up at once (viewDidAppear has run).
	private var appeared = false
	// An unlock screen is up and still owes its automatic biometric prompt (fired in viewDidAppear).
	private var pendingAutoBiometric = false
	private var pendingNotice: (String, String)?

	// --- entry points: authenticate first ---

	override func prepareCredentialList(for serviceIdentifiers: [ASCredentialServiceIdentifier]) {
		// Safari passes the full page URL here (e.g. https://github.com/login), while the
		// stored services are bare hostnames; normalize both to a host so they compare.
		pendingHosts = AutofillMatch.hosts(serviceIdentifiers)
		pendingRecordId = nil
		pendingOneTimeCode = false
		openCopy()
		resume()
	}

	override func prepareInterfaceToProvideCredential(for credentialIdentity: ASPasswordCredentialIdentity) {
		let (vaultId, recordId) = untag(credentialIdentity.recordIdentifier ?? "")
		pendingHosts = []
		pendingRecordId = recordId
		pendingOneTimeCode = false
		openCopy(vaultId: vaultId)
		resume()
	}

	// Bramble opened from a verification-code field (iOS 18+). Same auth-first flow as the
	// password list; onUnlocked() narrows the list to logins that can actually produce a code.
	@available(iOS 18.0, *)
	override func prepareOneTimeCodeCredentialList(
		for serviceIdentifiers: [ASCredentialServiceIdentifier]
	) {
		pendingHosts = AutofillMatch.hosts(serviceIdentifiers)
		pendingRecordId = nil
		pendingOneTimeCode = true
		openCopy()
		resume()
	}

	// Try the keep-unlocked session (no auth) before showing the unlock screen.
	private func resume() {
		if let vek = loadSession() {
			do {
				try unlockWithVek(vekB64: vek)
				unlockedHere = false
				onUnlocked()
				return
			} catch { clearSession() }
		}
		showUnlock()
	}

	// Tapped a QuickType suggestion. If a keep-unlocked session is live, decrypt and fill
	// silently (no unlock screen). Otherwise tell the OS we need UI: it relaunches into
	// prepareInterfaceToProvideCredential, which shows the unlock screen and then fills
	// this exact record via pendingRecordId. (Previously this always required interaction,
	// so the unlock screen appeared even when the vault was meant to stay unlocked.)
	override func provideCredentialWithoutUserInteraction(
		for credentialIdentity: ASPasswordCredentialIdentity
	) {
		let (vaultId, recordId) = untag(credentialIdentity.recordIdentifier ?? "")
		openCopy(vaultId: vaultId)
		guard let vek = loadSession(), (try? unlockWithVek(vekB64: vek)) != nil else {
			cancel(.userInteractionRequired)
			return
		}
		saveSession(vek)  // slide the keep-unlocked window, as the interactive path does
		guard let cred = loadLogins()?.first(where: { $0.recordId == recordId }) else {
			cancel(.userInteractionRequired)
			return
		}
		complete(cred)
	}

	// --- passkey provider (iOS 17+, provider/authenticator role) ---
	// The OS owns clientDataJSON and hands us only its hash, so there is no origin to resolve
	// (unlike the Chromium proxy). We sign authData || clientDataHash with the stored key.
	// The unified ASCredentialRequest methods below also receive password requests on iOS 17;
	// non-passkey ones are delegated to the existing password handlers so that path is intact.

	// No-UI fast path. Assert silently only when a keep-unlocked session is live AND the RP
	// did not demand user verification (a fresh biometric); otherwise ask the OS for UI, which
	// relaunches into prepareInterfaceToProvideCredential below.
	@available(iOS 17.0, *)
	override func provideCredentialWithoutUserInteraction(for credentialRequest: ASCredentialRequest) {
		guard let req = credentialRequest as? ASPasskeyCredentialRequest,
			let identity = req.credentialIdentity as? ASPasskeyCredentialIdentity
		else {
			if #available(iOS 18.0, *), credentialRequest is ASOneTimeCodeCredentialRequest {
				provideOneTimeCodeWithoutUserInteraction(for: credentialRequest.credentialIdentity)
			} else if let pwd = credentialRequest.credentialIdentity as? ASPasswordCredentialIdentity {
				provideCredentialWithoutUserInteraction(for: pwd)
			} else {
				cancel(.userInteractionRequired)
			}
			return
		}
		// PRF answers only after user verification, so a PRF request always takes the unlock path:
		// otherwise a site would get different keys depending on whether the session was live.
		if #available(iOS 18.0, *), case .assertion(let input) = req.extensionInput, input.prf != nil {
			cancel(.userInteractionRequired)
			return
		}
		let id = identity.credentialID.base64EncodedString()
		openCopy(vaultId: untag(identity.recordIdentifier ?? "").vaultId, credentialIds: [id])
		guard req.userVerificationPreference != .required,
			let vek = loadSession(), (try? unlockWithVek(vekB64: vek)) != nil
		else {
			cancel(.userInteractionRequired)
			return
		}
		saveSession(vek)
		guard let pk = loadPasskeyBundle().first(where: { $0.credentialId == id && $0.rpId == identity.relyingPartyIdentifier })
		else {
			cancel(.userInteractionRequired)
			return
		}
		assertPasskey(pk, clientDataHash: req.clientDataHash, userVerified: false, prf: nil)
	}

	// A specific passkey was chosen from the OS sheet but UI is needed (unlock). Force a fresh
	// unlock so the assertion is genuinely user-verified, then assert that credential.
	@available(iOS 17.0, *)
	override func prepareInterfaceToProvideCredential(for credentialRequest: ASCredentialRequest) {
		guard let req = credentialRequest as? ASPasskeyCredentialRequest,
			let identity = req.credentialIdentity as? ASPasskeyCredentialIdentity
		else {
			if #available(iOS 18.0, *), credentialRequest is ASOneTimeCodeCredentialRequest {
				let (vaultId, recordId) = untag(credentialRequest.credentialIdentity.recordIdentifier ?? "")
				pendingHosts = []
				pendingRecordId = recordId
				pendingOneTimeCode = true
				openCopy(vaultId: vaultId)
				resume()
			} else if let pwd = credentialRequest.credentialIdentity as? ASPasswordCredentialIdentity {
				prepareInterfaceToProvideCredential(for: pwd)
			} else {
				cancel(.userInteractionRequired)
			}
			return
		}
		pendingHosts = []
		pendingRecordId = nil
		pendingOneTimeCode = false
		var prf: PrfGet?
		if #available(iOS 18.0, *), case .assertion(let input) = req.extensionInput {
			prf = prfGet(input.prf)
		}
		let chosen = identity.credentialID.base64EncodedString()
		pendingPasskey = PasskeyGet(
			rpId: identity.relyingPartyIdentifier, clientDataHash: req.clientDataHash,
			allowed: [], chosen: chosen, prf: prf)
		openCopy(vaultId: untag(identity.recordIdentifier ?? "").vaultId, credentialIds: [chosen])
		showUnlock()
	}

	// Bramble opened from a page with a passkey request waiting (no credential pre-chosen). Some
	// browsers send one with every sign-in form, so this lists the site's logins beside its passkeys
	// (PasskeyList) and opens from the keep-unlocked session like the password list.
	@available(iOS 17.0, *)
	override func prepareCredentialList(
		for serviceIdentifiers: [ASCredentialServiceIdentifier],
		requestParameters: ASPasskeyCredentialRequestParameters
	) {
		pendingHosts = PasskeyList.hosts(
			AutofillMatch.hosts(serviceIdentifiers), rpId: requestParameters.relyingPartyIdentifier)
		pendingRecordId = nil
		pendingOneTimeCode = false
		var prf: PrfGet?
		if #available(iOS 18.0, *) { prf = prfGet(requestParameters.extensionInput?.prf) }
		let allowed = requestParameters.allowedCredentials.map { $0.base64EncodedString() }
		pendingPasskey = PasskeyGet(
			rpId: requestParameters.relyingPartyIdentifier,
			clientDataHash: requestParameters.clientDataHash,
			allowed: allowed, chosen: nil, prf: prf)
		openCopy(credentialIds: allowed)
		resume()
	}

	// A passkey request with the vault open. A passkey signs in only after an unlock on this sheet,
	// so its assertion is user-verified; the keep-unlocked session can fill a login, nothing more.
	@available(iOS 17.0, *)
	private func handlePasskeyUnlocked() {
		guard let req = pendingPasskey else { return }
		let all = loadPasskeyBundle()
		if let chosen = req.chosen {
			guard unlockedHere else { return showUnlock() }
			guard let pk = all.first(where: { $0.credentialId == chosen && $0.rpId == req.rpId }) else {
				return showError(
					String(localized: "No passkey found"),
					String(localized: "Bramble has no passkey for this site."))
			}
			return assertPasskey(pk, clientDataHash: req.clientDataHash, userVerified: true, prf: req.prf)
		}
		let passkeys = all.filter {
			$0.rpId == req.rpId && (req.allowed.isEmpty || req.allowed.contains($0.credentialId))
		}
		guard let creds = loadLogins() else { return retireStaleKey() }
		let logins = closestFirst(creds.filter { matchesRequested($0) })
		switch PasskeyList.step(passkeys: passkeys.count, logins: logins.count, unlocked: unlockedHere) {
		case .unlock:
			showUnlock()
		case .signIn:
			assertPasskey(passkeys[0], clientDataHash: req.clientDataHash, userVerified: true, prf: req.prf)
		case .pickPasskey:
			host(
				PasskeyPickerView(
					choices: passkeys,
					onSelect: { [weak self] in
						self?.assertPasskey($0, clientDataHash: req.clientDataHash, userVerified: true, prf: req.prf)
					},
					onCancel: { [weak self] in self?.cancel(.userCanceled) }))
		case .list:
			showList(matches: logins, all: creds, requestedHost: pendingHosts.first, passkeys: passkeys)
		}
	}

	/// A passkey picked from the list: signs in now after an unlock here, else once one is done.
	@available(iOS 17.0, *)
	private func signIn(with pk: Passkey) {
		guard let req = pendingPasskey else { return }
		pendingPasskey = PasskeyGet(
			rpId: req.rpId, clientDataHash: req.clientDataHash, allowed: req.allowed, chosen: pk.credentialId,
			prf: req.prf)
		handlePasskeyUnlocked()
	}

	// Sign authData || clientDataHash with the stored key (native Rust core) and hand the OS a
	// passkey assertion. The OS-provided clientDataHash is fed back verbatim.
	@available(iOS 17.0, *)
	private func assertPasskey(_ pk: Passkey, clientDataHash: Data, userVerified: Bool, prf: PrfGet?) {
		guard let credID = Data(base64Encoded: pk.credentialId),
			let userHandle = Data(base64Encoded: pk.userHandle),
			let assertion = try? passkeyGetAssertion(
				rpId: pk.rpId, privateKeyB64: pk.privateKey, alg: Int32(pk.alg ?? -7),
				clientDataHashB64: clientDataHash.base64EncodedString(), userVerified: userVerified),
			let authData = Data(base64Encoded: assertion.authenticatorData),
			let sig = Data(base64Encoded: assertion.signature)
		else {
			cancel(.failed)
			return
		}
		let credential: ASPasskeyAssertionCredential
		if #available(iOS 18.0, *), userVerified, let output = prfAssertionOutput(pk, prf) {
			credential = ASPasskeyAssertionCredential(
				userHandle: userHandle, relyingParty: pk.rpId, signature: sig,
				clientDataHash: clientDataHash, authenticatorData: authData, credentialID: credID,
				extensionOutput: ASPasskeyAssertionCredentialExtensionOutput(prf: output))
		} else {
			credential = ASPasskeyAssertionCredential(
				userHandle: userHandle, relyingParty: pk.rpId, signature: sig,
				clientDataHash: clientDataHash, authenticatorData: authData, credentialID: credID)
		}
		extensionContext.completeAssertionRequest(using: credential, completionHandler: nil)
	}

	// The credential's own inputs, else the default ones, evaluated with its stored secret. Nil when
	// nothing applies: a passkey minted before PRF support simply answers without it.
	@available(iOS 18.0, *)
	private func prfAssertionOutput(_ pk: Passkey, _ prf: PrfGet?)
		-> ASAuthorizationPublicKeyCredentialPRFAssertionOutput?
	{
		guard let secrets = pk.prf, let prf,
			let salts = prf.byCredential[pk.credentialId] ?? prf.salts,
			let out = evalPrf(secrets.credWithUV, salts)
		else { return nil }
		return ASAuthorizationPublicKeyCredentialPRFAssertionOutput(first: out.first, second: out.second)
	}

	// Registration (create): the site asked us to mint a new passkey. Always force a fresh
	// unlock (so the credential is genuinely user-verified), then mint + persist.
	@available(iOS 17.0, *)
	override func prepareInterface(forPasskeyRegistration registrationRequest: ASCredentialRequest) {
		guard let req = registrationRequest as? ASPasskeyCredentialRequest,
			let identity = req.credentialIdentity as? ASPasskeyCredentialIdentity
		else {
			cancel(.failed)
			return
		}
		// The browser extension's own unlock key: Bramble must never hold it (core-rust refuses too).
		if isReservedRpId(identity.relyingPartyIdentifier) {
			pendingNotice = (
				String(localized: "Can't save here"),
				String(localized: "This key unlocks Bramble, so it can't be kept in Bramble. Choose Passwords instead.")
			)
			return
		}
		// We only mint ES256; if the RP won't accept it, decline so the OS can try elsewhere.
		guard req.supportedAlgorithms.contains(.ES256) else {
			cancel(.failed)
			return
		}
		pendingHosts = []
		pendingRecordId = nil
		pendingOneTimeCode = false
		pendingPasskey = nil
		var prf: PrfCreate?
		if #available(iOS 18.0, *), case .registration(let input) = req.extensionInput, let p = input.prf {
			prf = PrfCreate(salts: prfSalts(p.inputValues))
		}
		pendingPasskeyCreate = PasskeyCreate(
			rpId: identity.relyingPartyIdentifier, userName: identity.userName,
			userHandle: identity.userHandle, clientDataHash: req.clientDataHash, prf: prf)
		openCopy()
		showUnlock()
	}

	// Reached after a fresh unlock: mint the keypair (native core), hand the OS the attestation,
	// and stash the new credential for the main app to merge into the vault.
	@available(iOS 17.0, *)
	private func handlePasskeyCreateUnlocked() {
		guard let req = pendingPasskeyCreate else { return }
		guard let reg = try? passkeyMakeCredential(rpId: req.rpId, userVerified: true),
			let credID = Data(base64Encoded: reg.credentialId),
			let attestation = Data(base64Encoded: reg.attestationObject)
		else {
			cancel(.failed)
			return
		}
		// Durable path: hand the credential to the main app to merge into the vault (it owns the
		// vault + sync). A sign-in reads it from there too until then (loadPasskeyBundle), and the OS
		// gets its identity now, so the new passkey works right away rather than only once the user
		// has opened Bramble. See docs/passkey-provider.md.
		stashPendingPasskey(reg, req: req)
		registerPasskeyIdentity(reg, req: req)
		let credential: ASPasskeyRegistrationCredential
		if #available(iOS 18.0, *), let prf = req.prf {
			// Minted with UV (the fresh unlock), so an eval answers now; a failure still says supported.
			let output: ASAuthorizationPublicKeyCredentialPRFRegistrationOutput =
				prf.salts.flatMap { evalPrf(reg.prf.credWithUv, $0) }
				.map { .init(first: $0.first, second: $0.second) } ?? .supported
			credential = ASPasskeyRegistrationCredential(
				relyingParty: req.rpId, clientDataHash: req.clientDataHash,
				credentialID: credID, attestationObject: attestation,
				extensionOutput: ASPasskeyRegistrationCredentialExtensionOutput(prf: output))
		} else {
			credential = ASPasskeyRegistrationCredential(
				relyingParty: req.rpId, clientDataHash: req.clientDataHash,
				credentialID: credID, attestationObject: attestation)
		}
		extensionContext.completeRegistrationRequest(using: credential, completionHandler: nil)
	}

	// The extension can't write the vault, so encrypt the new credential under the VEK and
	// append it to the App Group handoff; the main app drains + persists it on next launch. Until
	// then a sign-in finds it there (loadPasskeyBundle).
	@available(iOS 17.0, *)
	private func stashPendingPasskey(_ reg: PasskeyRegistration, req: PasskeyCreate) {
		// Mirrors core's PasskeyCredential (all base64 fields STANDARD, as elsewhere).
		let credential: [String: Any] = [
			"credentialId": reg.credentialId,
			"rpId": req.rpId,
			"userHandle": req.userHandle.base64EncodedString(),
			"userName": req.userName,
			"alg": -7,
			"publicKeyCose": reg.publicKeyCose,
			"privateKey": reg.privateKey,
			"signCount": 0,
			"createdAt": Int(Date().timeIntervalSince1970 * 1000),
			"prf": prfSecrets(reg),
		]
		guard let json = try? JSONSerialization.data(withJSONObject: credential),
			let plaintext = String(data: json, encoding: .utf8),
			let enc = try? encryptWithVek(plaintext: plaintext)
		else { return }
		AppGroupHandoff.append(["iv": enc.iv, "ciphertext": enc.ciphertext], to: .passkeys)
	}

	// Immediate use: register the new credential's OS identity so iOS offers Bramble for
	// this site's sign-in right away. saveCredentialIdentities is an additive UPSERT (we only know
	// this one credential); the main app's authoritative replaceCredentialIdentities (full set from
	// the vault) supersedes it on next unlock.
	@available(iOS 17.0, *)
	private func registerPasskeyIdentity(_ reg: PasskeyRegistration, req: PasskeyCreate) {
		guard let credID = Data(base64Encoded: reg.credentialId) else { return }
		let identity = ASPasskeyCredentialIdentity(
			relyingPartyIdentifier: req.rpId, userName: req.userName,
			credentialID: credID, userHandle: req.userHandle,
			recordIdentifier: bundleVaultId().map { AutofillCopies.tag($0, reg.credentialId) } ?? reg.credentialId)
		let store = ASCredentialIdentityStore.shared
		store.getState { state in
			guard state.isEnabled else { return }
			Task { try? await store.saveCredentialIdentities([identity]) }
		}
	}

	// Decrypt the passkey bundle (empty if none / not unlocked), with the passkeys minted here that
	// the app hasn't taken in yet. Only the app writes the bundle, whole: a passkey added to it here
	// was lost when the app wrote it again first. VEK must already be loaded.
	private func loadPasskeyBundle() -> [Passkey] {
		var bundle: [Passkey] = []
		if let iv = copy?.passkeyIv, let ct = copy?.passkeyCiphertext,
			let json = try? decryptWithVek(ivB64: iv, ciphertextB64: ct),
			let creds = try? JSONDecoder().decode([Passkey].self, from: Data(json.utf8))
		{
			bundle = creds
		}
		// Another vault's records don't open under this VEK, and are left out.
		let pending: [Passkey] = AppGroupHandoff.peek(.passkeys).compactMap { record in
			guard let iv = record["iv"], let ct = record["ciphertext"],
				let json = try? decryptWithVek(ivB64: iv, ciphertextB64: ct)
			else { return nil }
			return try? JSONDecoder().decode(Passkey.self, from: Data(json.utf8))
		}
		return AppGroupHandoff.withPending(bundle, pending) { $0.credentialId }
	}

	private func showUnlock(message: String? = nil) {
		let biometry = biometryInfo()
		let m = UnlockModel(
			hasBiometric: vekExists(),
			biometricLabel: biometry.label,
			biometricSymbol: biometry.symbol,
			onBiometric: { [weak self] in self?.unlockWithBiometric() },
			onPassword: { [weak self] in self?.unlockWithPassword($0) },
			onCancel: { [weak self] in self?.cancel(.userCanceled) })
		m.error = message
		model = m
		// Never re-fire the gate for a cache we just retired, and never talk over a message.
		pendingAutoBiometric = m.hasBiometric && message == nil
		host(UnlockView(model: m))
		// Already on screen (another vault chosen from the menu): viewDidAppear won't come again.
		if appeared { DispatchQueue.main.async { [weak self] in self?.autoBiometric() } }
	}

	// Fire the Face ID / passcode prompt HERE, not from the view's .onAppear: that runs while
	// the view is still being added, and the Keychain then refuses to present its own prompt
	// (errSecInteractionNotAllowed, -25308, surfaced as a red "Keychain status" line). By
	// viewDidAppear the extension is on screen and the system's own sheet has finished
	// dismissing. See docs/mobile-port.md (the "not running foreground" gotcha).
	override func viewDidAppear(_ animated: Bool) {
		super.viewDidAppear(animated)
		appeared = true
		// An alert needs the view on screen, which prepareInterface runs before.
		if let (title, message) = pendingNotice {
			pendingNotice = nil
			showError(title, message)
			return
		}
		// Focus asked for in .onAppear is lost when the sheet isn't up yet, as under Insert.
		if let m = model, !m.hasBiometric { m.focusPassword = true }
		autoBiometric()
	}

	/// The unlock screen's own Face ID / passcode prompt, once per screen.
	private func autoBiometric() {
		guard pendingAutoBiometric, let m = model else { return }
		pendingAutoBiometric = false
		m.busy = true
		unlockWithBiometric()
	}

	// Whether the app armed the cached VEK with a passcode-accepting gate. Mirrored into the App
	// Group by AutofillBridge; defaults to false to match the app's own default. Read-only here -
	// the Keychain item's access control is what actually enforces it.
	private func passcodeFallbackAllowed() -> Bool {
		guard let vaultId = bundleVaultId() else { return false }
		return UserDefaults(suiteName: BrambleVault.appGroup)?
			.bool(forKey: "\(BrambleVault.biometricPasscodeFallbackKey):\(vaultId)") ?? false
	}

	// The device's biometry name, naming the passcode only when the cached VEK is actually
	// gated by `.userPresence`. With biometry-only (`.biometryCurrentSet`) the passcode is
	// refused, so promising it would be a lie. The SF Symbol is derived here from the biometry
	// type, not from the (localized) label text.
	private func biometryInfo() -> (label: String, symbol: String) {
		let ctx = LAContext()
		// biometryType reports the HARDWARE, so a Face ID phone with Face ID switched off still
		// answers .faceID. Ask what can actually be evaluated first, or the button offers a Face ID
		// that cannot run. Locked out still counts as enrolled: the modality is there, just barred.
		var bioError: NSError?
		let enrolled =
			ctx.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &bioError)
			|| (bioError as? LAError)?.code == .biometryLockout
		_ = ctx.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil)
		let passcode = passcodeFallbackAllowed()
		// Nothing enrolled: the passcode is not a fallback here, it is the whole gate.
		guard enrolled else { return (String(localized: "passcode"), "lock") }
		switch ctx.biometryType {
		case .faceID:
			return (
				passcode ? String(localized: "Face ID or passcode") : String(localized: "Face ID"),
				"faceid"
			)
		case .touchID:
			return (
				passcode ? String(localized: "Touch ID or passcode") : String(localized: "Touch ID"),
				"touchid"
			)
		default:
			return (
				passcode
					? String(localized: "biometrics or passcode") : String(localized: "biometrics"),
				"lock"
			)
		}
	}

	// --- unlock paths (each loads the VEK into the native core, then onUnlocked) ---

	private func unlockWithBiometric() {
		readVek(reason: String(localized: "Unlock Bramble")) { [weak self] outcome in
			DispatchQueue.main.async {
				guard let self = self else { return }
				switch outcome {
				case .ok(let vek):
					do {
						try unlockWithVek(vekB64: vek)
						self.unlockedHere = true
						self.onUnlocked()
					} catch {
						self.model?.busy = false
						self.model?.error = error.localizedDescription
					}
				case .missing:
					self.model?.busy = false
					self.model?.error = String(localized: "Enter your master password.")
				case .denied(let msg):
					self.model?.busy = false
					self.model?.error = msg.isEmpty ? nil : msg  // empty == user canceled
				}
			}
		}
	}

	private func unlockWithPassword(_ password: String) {
		guard let slot = loadSlot() else {
			model?.busy = false
			model?.error = String(
				localized:
					"This vault has no master password, or it hasn't synced. Open Bramble, unlock it once, then retry."
			)
			return
		}
		DispatchQueue.global(qos: .userInitiated).async { [weak self] in
			do {
				let ok = try unwrapVekPassword(
					password: password, saltB64: slot.salt, slotIdB64: slot.slotId,
					verifierB64: slot.verifier, wrapIvB64: slot.wrapIv, wrappedVekB64: slot.wrappedVek,
					magicVersion: slot.magicVersion)
				DispatchQueue.main.async {
					if ok {
						self?.unlockedHere = true
						self?.onUnlocked()
					} else {
						self?.model?.busy = false
						self?.model?.error = String(localized: "Incorrect master password")
					}
				}
			} catch {
				DispatchQueue.main.async {
					self?.model?.busy = false
					self?.model?.error = error.localizedDescription
				}
			}
		}
	}

	// VEK is loaded in the native core; decrypt the bundle and show the list (or fill).
	private func onUnlocked() {
		model = nil  // the unlock screen is done, so its busy no longer holds the menu
		// Start / slide the keep-unlocked window (no-op if the feature is off), and open what was
		// sealed for this vault while it was locked.
		if let vek = try? exportVek() {
			saveSession(vek)
			unsealPending(vek)
		}
		// A passkey get() / create() takes a separate path (the login bundle is irrelevant).
		if pendingPasskey != nil {
			if #available(iOS 17.0, *) { handlePasskeyUnlocked() } else { cancel(.failed) }
			return
		}
		if pendingPasskeyCreate != nil {
			if #available(iOS 17.0, *) { handlePasskeyCreateUnlocked() } else { cancel(.failed) }
			return
		}
		guard var creds = loadLogins() else { return retireStaleKey() }
		if let save = pendingSave {
			if #available(iOS 26.2, *) { decideSave(save, logins: creds, interactive: true) } else { cancel(.failed) }
			return
		}
		if pendingInsert {
			if #available(iOS 18.0, *) { showInsert(creds) } else { cancel(.failed) }
			return
		}
		// A code request can only be satisfied by a login whose key actually generates one,
		// so don't offer the rest (a password-only entry would just dead-end).
		if pendingOneTimeCode { creds = creds.filter { Totp.generate($0.totp) != nil } }
		if let rid = pendingRecordId, let c = creds.first(where: { $0.recordId == rid }) {
			select(c)
		} else {
			let matches = closestFirst(creds.filter { matchesRequested($0) })
			showList(matches: matches, all: creds, requestedHost: pendingHosts.first)
		}
	}

	/// The gate opened but its VEK does not decrypt this bundle: the cache belongs to another vault, or
	/// to an install before this one. The underlying error is a Rust aead failure and means nothing to
	/// anyone, so retire the cache and ask for the master password.
	private func retireStaleKey() {
		discardCachedVek()
		showUnlock(
			message: String(localized: "This device's saved key is out of date. Enter your master password."))
	}

	/// `passkeys` are the site's, listed above its logins when a page's passkey request opened the sheet.
	private func showList(matches: [Cred], all: [Cred], requestedHost: String?, passkeys: [Passkey] = []) {
		host(
			CredentialListView(
				matches: matches, all: all, requestedHost: requestedHost,
				onSelect: { [weak self] in self?.select($0) },
				onNew: pendingOneTimeCode
					? nil
					: { [weak self] in
						self?.showNewLogin(matches: matches, all: all, requestedHost: requestedHost, passkeys: passkeys)
					},
				onCancel: { [weak self] in self?.cancel(.userCanceled) },
				passkeys: passkeys,
				onPasskey: { [weak self] pk in
					if #available(iOS 17.0, *) { self?.signIn(with: pk) }
				}))
	}

	// --- new login ---

	private func showNewLogin(matches: [Cred], all: [Cred], requestedHost: String?, passkeys: [Passkey]) {
		host(
			NewLoginView(
				name: requestedHost ?? "",
				onSave: { [weak self] name, username, password in
					self?.saveNewLogin(name: name, username: username, password: password) ?? false
				},
				onCancel: { [weak self] in
					self?.showList(matches: matches, all: all, requestedHost: requestedHost, passkeys: passkeys)
				}))
	}

	// Queue it for the app before filling: a password on the site but saved nowhere would lock the
	// user out of the account they are making.
	private func saveNewLogin(name: String, username: String, password: String) -> Bool {
		let url = associationHost().map { "https://\($0)" } ?? ""
		guard queue(PendingLogin(name: name, url: url, username: username, password: password)) else { return false }
		complete(
			Cred(
				recordId: "", name: name, username: username, password: password, services: [], totp: nil,
				subdomainMatch: nil))
		return true
	}

	// --- the pending-login queue (the app adds or updates each record, then removes it) ---

	/// Hand a login to the app, checked back from the queue since append can't fail loudly; then drop
	/// the records it replaces: `replacing`, and any earlier one it tells again (PendingLogin.replaces).
	private func queue(_ login: PendingLogin, replacing: Set<String> = []) -> Bool {
		guard let plaintext = login.json, let enc = try? encryptWithVek(plaintext: plaintext) else { return false }
		AppGroupHandoff.append(["iv": enc.iv, "ciphertext": enc.ciphertext], to: .logins)
		guard AppGroupHandoff.peek(.logins).contains(where: { $0["iv"] == enc.iv }) else { return false }
		let told = loadPending().filter { $0.iv != enc.iv && login.replaces($0.login) }.map(\.iv)
		let stale = replacing.union(told)
		if !stale.isEmpty { AppGroupHandoff.remove(ivs: stale, from: .logins) }
		return true
	}

	/// The queue's records this vault's key opens, oldest first. Another vault's are skipped, and a
	/// sealed one until it is unsealed.
	private func loadPending() -> [(iv: String, login: PendingLogin)] {
		AppGroupHandoff.peek(.logins).compactMap { record in
			guard let iv = record["iv"], let ct = record["ciphertext"],
				let json = try? decryptWithVek(ivB64: iv, ciphertextB64: ct),
				let login = PendingLogin(json: json)
			else { return nil }
			return (iv, login)
		}
	}

	/// The saved logins with the queue laid over them, so signing in right after signing up, or after
	/// a password change, finds what the app hasn't saved yet. Nil when the bundle doesn't open under
	/// the loaded VEK.
	private func loadLogins() -> [Cred]? {
		var saved: [Cred] = []
		if let copy {
			guard let json = try? decryptWithVek(ivB64: copy.iv, ciphertextB64: copy.ciphertext) else { return nil }
			saved = (try? JSONDecoder().decode([Cred].self, from: Data(json.utf8))) ?? []
		}
		return AutofillSave.withPending(saved, loadPending()) { base, iv, login in
			Cred(
				recordId: base?.recordId ?? "pending:\(iv)",
				name: base?.name ?? (login.name.isEmpty ? login.username : login.name),
				username: base?.username ?? login.username, password: login.password,
				services: base?.services ?? (login.url.isEmpty ? [] : [login.url]), totp: base?.totp,
				subdomainMatch: base?.subdomainMatch, fields: base?.fields)
		}
	}

	/// Sealed logins this vault's key opens become ordinary pending ones (AutofillSeal), so everything
	/// after reads one kind.
	private func unsealPending(_ vekB64: String) {
		guard #available(iOS 26.0, *), let vek = Data(base64Encoded: vekB64) else { return }
		AutofillSeal.unsealQueue(vek: vek) { text in
			(try? encryptWithVek(plaintext: text)).map { ["iv": $0.iv, "ciphertext": $0.ciphertext] }
		}
	}

	/// Finish with whatever this request asked of the chosen login: its password, or a freshly
	/// generated one-time code.
	private func select(_ cred: Cred) {
		if pendingOneTimeCode {
			if #available(iOS 18.0, *) { completeOneTimeCode(cred) } else { cancel(.failed) }
		} else if let site = associationHost(), !matchesRequested(cred), !cred.recordId.hasPrefix("pending:") {
			// (Not one the app hasn't saved yet: there is no entry to add the site to.)
			promptToAssociate(cred, site: site)
		} else {
			complete(cred)
		}
	}

	private func associationHost() -> String? {
		guard let host = pendingHosts.first, !host.isEmpty else { return nil }
		return host
	}

	private func promptToAssociate(_ cred: Cred, site: String) {
		host(
			PromptCard(
				title: loc("Save to Bramble?"),
				message: loc("Add \(site) to “\(cred.name)” so Bramble offers it here automatically?"),
				answers: [
					(
						loc("Fill and save"),
						{ [weak self] in
							self?.stashPendingAssociation(cred, uri: "https://\(site)", label: site)
							self?.complete(cred)
						}
					),
					(loc("Just fill"), { [weak self] in self?.complete(cred) }),
				]))
	}

	private func stashPendingAssociation(_ cred: Cred, uri: String, label: String) {
		guard let vaultId = bundleVaultId(),
			let json = try? JSONSerialization.data(withJSONObject: [
				"entryId": cred.recordId,
				"url": uri,
				"label": label,
				"vaultId": vaultId,
			]),
			let plaintext = String(data: json, encoding: .utf8),
			let enc = try? encryptWithVek(plaintext: plaintext)
		else { return }
		AppGroupHandoff.append(["iv": enc.iv, "ciphertext": enc.ciphertext], to: .associations)
	}

	private func complete(_ cred: Cred) {
		// So the save the OS asks for once this login is sent needs no sheet.
		if #available(iOS 26.2, *) { RecentFills.record(username: cred.username, password: cred.password) }
		extensionContext.completeRequest(
			withSelectedCredential: ASPasswordCredential(user: cred.username, password: cred.password),
			completionHandler: nil)
	}

	// --- one-time codes (iOS 18+, ProvidesOneTimeCodes) ---

	/// Generate this login's live TOTP and hand the OS the digits. Only the code leaves the
	/// extension, never the seed. Cancels when the entry has no usable key (HOTP, garbage).
	@available(iOS 18.0, *)
	private func completeOneTimeCode(_ cred: Cred) {
		guard let code = Totp.generate(cred.totp) else {
			cancel(.failed)
			return
		}
		extensionContext.completeOneTimeCodeRequest(using: ASOneTimeCodeCredential(code: code))
	}

	/// The no-UI path for a tapped code suggestion, mirroring the password one: fill silently
	/// while a keep-unlocked session is live, else ask the OS for UI so it relaunches into
	/// prepareInterfaceToProvideCredential with the same record.
	@available(iOS 18.0, *)
	private func provideOneTimeCodeWithoutUserInteraction(for identity: ASCredentialIdentity) {
		let (vaultId, recordId) = untag(identity.recordIdentifier ?? "")
		openCopy(vaultId: vaultId)
		guard let vek = loadSession(), (try? unlockWithVek(vekB64: vek)) != nil else {
			cancel(.userInteractionRequired)
			return
		}
		saveSession(vek)  // slide the keep-unlocked window, as the interactive path does
		guard let cred = loadLogins()?.first(where: { $0.recordId == recordId }) else {
			cancel(.userInteractionRequired)
			return
		}
		completeOneTimeCode(cred)
	}

	// --- generate (iOS 26.2): offered on a new-password field; needs nothing from the vault ---

	@available(iOS 26.2, *)
	override func performWithoutUserInteraction(generatePasswordsRequest request: ASGeneratePasswordsRequest) {
		let rules = PasswordRules.pick(
			quirks: request.passwordRulesFromQuirks, field: request.passwordFieldPasswordRules,
			confirm: request.confirmPasswordFieldPasswordRules)
		let results = PasswordGenerator.candidates(rules: rules, settings: generatorSettings()) { EffWordlist.bundled }
			.map { ASGeneratedPassword(kind: $0.kind.system, value: $0.value) }
		guard !results.isEmpty else {
			cancel(.failed)
			return
		}
		extensionContext.completeGeneratePasswordRequest(results: results, completionHandler: nil)
	}

	// Declared without UI (SupportsGeneratePasswordCredentialsWithUI is false): the same answer.
	@available(iOS 26.2, *)
	override func prepareInterface(for request: ASGeneratePasswordsRequest) {
		performWithoutUserInteraction(generatePasswordsRequest: request)
	}

	// --- save (iOS 26.2): docs/ios-generate-save-insert.md, "Save" ---

	@available(iOS 26.2, *)
	override func performWithoutUserInteractionIfPossible(savePasswordRequest request: ASSavePasswordRequest) {
		let save = SaveRequest(request)
		if save.password.isEmpty || RecentFills.wasJustFilled(username: save.username, password: save.password) {
			completeSave()
			return
		}
		openCopy()
		if let vek = loadSession(), (try? unlockWithVek(vekB64: vek)) != nil {
			saveSession(vek)
			unsealPending(vek)
			guard let logins = loadLogins() else {
				cancel(.userInteractionRequired)
				return
			}
			decideSave(save, logins: logins, interactive: false)
			return
		}
		// Locked, and nothing will ask for this password again: keep it now, sealed to the vault.
		if save.event == .generatedPasswordFilled, seal(save.pending) {
			completeSave()
			return
		}
		cancel(.userInteractionRequired)
	}

	@available(iOS 26.2, *)
	override func prepareInterface(for request: ASSavePasswordRequest) {
		pendingSave = SaveRequest(request)
		openCopy()
		resume()
	}

	@available(iOS 26.2, *)
	private func decideSave(_ save: SaveRequest, logins: [Cred], interactive: Bool) {
		// What this request tells again isn't saved yet: a password filled while the form was open is
		// decided again, with its username, now the form is sent, and goes when this is queued.
		let told = Set(loadPending().filter { save.pending.replaces($0.login) }.map(\.iv))
		switch AutofillSave.decide(
			username: save.username, password: save.password, hosts: save.hosts, event: save.event,
			logins: logins.filter { !told.map { "pending:\($0)" }.contains($0.recordId) })
		{
		case .done:
			dropElsewhere(save)
			completeSave()
		case .add:
			saved(queue(save.pending, replacing: told), loc("Saved"), interactive: interactive, save)
		case .update(let login):
			saved(update(login, to: save, replacing: told), loc("Password updated"), interactive: interactive, save)
		case .ask(let choices):
			if interactive { askToUpdate(choices, save, replacing: told) } else { cancel(.userInteractionRequired) }
		}
	}

	/// After a save: a password filled while its vault was locked was sealed to that vault. When that
	/// is another (chosen from the menu since, or opened in the app), it is told to drop it.
	@available(iOS 26.2, *)
	private func dropElsewhere(_ save: SaveRequest) {
		let waiting = AutofillSeal.waiting(AppGroupHandoff.peek(.logins))
		for other in copies where other.vaultId != copy?.vaultId && waiting.contains(other.vaultId ?? "") {
			guard let key = other.sealKey.flatMap({ Data(base64Encoded: $0) }),
				let note = try? AutofillSeal.drop(url: save.url, password: save.password, to: key)
			else { continue }
			AppGroupHandoff.append(note, to: .logins)
		}
	}

	@available(iOS 26.2, *)
	private func askToUpdate(_ choices: [Cred], _ save: SaveRequest, replacing told: Set<String>) {
		let update = { [weak self] (login: Cred) in
			guard let self else { return }
			self.saved(self.update(login, to: save, replacing: told), loc("Password updated"), interactive: true, save)
		}
		let saveNew = { [weak self] in
			guard let self else { return }
			self.saved(self.queue(save.pending, replacing: told), loc("Saved"), interactive: true, save)
		}
		let notNow: () -> Void = { [weak self] in self?.cancel(.userCanceled) }
		if choices.count == 1, let login = choices.first {
			host(
				PromptCard(
					title: loc("Update password?"),
					message: login.username.isEmpty
						? loc("Replace the password saved in “\(login.name)”?")
						: loc("Replace the password saved for \(login.username) in “\(login.name)”?"),
					answers: [(loc("Update password"), { update(login) }), (loc("Save as new login"), saveNew), (loc("Not now"), notNow)]))
			return
		}
		host(
			CredentialListView(
				matches: choices, all: choices, requestedHost: save.hosts.first, onSelect: update, onNew: saveNew,
				onCancel: notNow, title: "Update password", newLabel: "Save as new login"))
	}

	/// Queue `save`'s password for `login`, dropping the records in `told`. A login the app hasn't
	/// saved yet has its record replaced.
	private func update(_ login: Cred, to save: SaveRequest, replacing told: Set<String>) -> Bool {
		let prefix = "pending:"
		guard login.recordId.hasPrefix(prefix) else {
			return queue(
				PendingLogin(
					name: login.name, url: save.url, username: login.username, password: save.password,
					entryId: login.recordId),
				replacing: told)
		}
		let iv = String(login.recordId.dropFirst(prefix.count))
		guard var record = loadPending().first(where: { $0.iv == iv })?.login else { return false }
		record.password = save.password
		return queue(record, replacing: told.union([iv]))
	}

	/// Seal a login to the vault's published key, for when the vault is locked (AutofillSeal).
	@available(iOS 26.2, *)
	private func seal(_ login: PendingLogin) -> Bool {
		guard let key = copy?.sealKey.flatMap({ Data(base64Encoded: $0) }),
			let text = login.json,
			let record = try? AutofillSeal.seal(Data(text.utf8), to: key, vault: copy?.vaultId)
		else { return false }
		AppGroupHandoff.append(record, to: .logins)
		return AppGroupHandoff.peek(.logins).contains { $0["iv"] == record["iv"] }
	}

	/// Close, with a word of what happened when the person is watching; when the queue refused, say
	/// so rather than close as if saved.
	@available(iOS 26.2, *)
	private func saved(_ ok: Bool, _ message: String, interactive: Bool, _ save: SaveRequest) {
		if ok { dropElsewhere(save) }
		switch (ok, interactive) {
		case (true, true):
			host(SavedView(message: message))
			UIAccessibility.post(notification: .announcement, argument: message)
			DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in self?.completeSave() }
		case (true, false):
			completeSave()
		case (false, true):
			showError(loc("Couldn't save this login."), nil)
		case (false, false):
			cancel(.userInteractionRequired)
		}
	}

	@available(iOS 26.2, *)
	private func completeSave() {
		extensionContext.completeSavePasswordRequest(completionHandler: nil)
	}

	// --- insert (iOS 18+, ProvidesTextToInsert): any text field's AutoFill menu ---

	@available(iOS 18.0, *)
	override func prepareInterfaceForUserChoosingTextToInsert() {
		pendingHosts = []
		pendingRecordId = nil
		pendingOneTimeCode = false
		pendingInsert = true
		openCopy()
		resume()
	}

	@available(iOS 18.0, *)
	private func showInsert(_ logins: [Cred]) {
		let fromLogins = logins.map {
			InsertItem.login(
				id: $0.recordId, name: $0.name, username: $0.username, password: $0.password, totp: $0.totp,
				custom: $0.fields)
		}
		showInsertPicker(fromLogins + loadItems().compactMap(InsertItem.item))
	}

	@available(iOS 18.0, *)
	private func showInsertPicker(_ items: [InsertItem]) {
		host(
			InsertPickerView(
				items: items,
				onSelect: { [weak self] item in
					self?.host(
						InsertFieldsView(
							item: item, onInsert: { self?.insert($0) }, onCancel: { self?.showInsertPicker(items) }))
				},
				onCancel: { [weak self] in self?.cancel(.userCanceled) }))
	}

	/// The text itself, made at the tap: a one-time code is the one current now.
	@available(iOS 18.0, *)
	private func insert(_ field: ItemField) {
		guard let text = InsertText.text(field, now: Date()) else {
			cancel(.failed)
			return
		}
		extensionContext.completeRequest(withTextToInsert: text, completionHandler: nil)
	}

	/// The vault's cards and identities; none before the app has published them.
	private func loadItems() -> [VaultItem] {
		guard let iv = copy?.itemsIv, let ct = copy?.itemsCiphertext,
			let json = try? decryptWithVek(ivB64: iv, ciphertextB64: ct)
		else { return [] }
		return (try? JSONDecoder().decode([VaultItem].self, from: Data(json.utf8))) ?? []
	}

	// Normalize a service identifier or a stored URL/hostname to a bare registrable host:
	// prefer the parsed URL host (Safari passes the full page URL), else strip any
	// scheme/path/query/port by hand, then drop a leading "www." and lowercase. Without
	// this, a requested "https://github.com/login" never equals a stored "github.com".
	// A login matches the page if any of its (normalized) hostnames equals the requested
	// host or is a subdomain either way (login.github.com ~ github.com), unless the login
	// narrows that (hostMatches).
	private func matchesRequested(_ c: Cred) -> Bool {
		guard !pendingHosts.isEmpty else { return false }
		let services = c.services.map { AutofillMatch.normalizeHost($0) }.filter { !$0.isEmpty }
		return services.contains { s in
			pendingHosts.contains { w in AutofillMatch.hostMatches(s, w, c.subdomainMatch) }
		}
	}

	// The page's own host first, then the nearest; ties keep vault order.
	private func closestFirst(_ creds: [Cred]) -> [Cred] {
		creds.enumerated()
			.map { (rank: AutofillMatch.hostRank($0.element.services.map { AutofillMatch.normalizeHost($0) }, pendingHosts), index: $0.offset, cred: $0.element) }
			.sorted { ($0.rank, $0.index) < ($1.rank, $1.index) }
			.map(\.cred)
	}

	// --- the vault copies (AutofillCopies) ---

	/// Open the copy a request needs: the vault its suggestion names, else the one holding a passkey it
	/// names, else the vault unlocked last, in the app or in a sheet, with the others a menu away. A
	/// request whose vault has no copy starts there too: a passkey made in a sheet is in no copy's
	/// list until the app takes it in, and the menu reaches the rest.
	private func openCopy(vaultId: String? = nil, credentialIds: [String] = []) {
		let defaults = UserDefaults(suiteName: BrambleVault.appGroup)
		let all = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: BrambleVault.appGroup)
			.map { AutofillCopies.read(in: $0, defaults: defaults) } ?? []
		let last = defaults?.dictionary(forKey: BrambleVault.openedVaultKey)
		let opened = (last?["vaultId"] as? String).map { (vaultId: $0, at: last?["at"] as? Double ?? 0) }
		let named = chooseCopy(all, vaultId: vaultId, credentialIds: credentialIds, opened: opened)
		let pinned = named != nil && (vaultId != nil || !credentialIds.isEmpty)
		use(named ?? chooseCopy(all, vaultId: nil, credentialIds: [], opened: opened), among: all, menu: !pinned)
	}

	private func use(_ next: VaultCopy?, among all: [VaultCopy], menu: Bool) {
		copy = next
		copies = all.filter { $0.vaultId != nil }
		let name = next?.vaultName?.trimmingCharacters(in: .whitespaces) ?? ""
		SheetVault.id = next?.vaultId
		SheetVault.color = next?.vaultColor
		SheetVault.name = name.isEmpty ? nil : name
		SheetVault.several = copies.count > 1
		SheetVault.menu =
			menu && SheetVault.several
			? copies.map { (id: $0.vaultId ?? "", name: menuLabel($0)) }
				.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
			: []
		SheetVault.choose = { [weak self] in self?.switchVault(to: $0) }
	}

	/// Chosen from the vault menu: the request starts again in that vault, from its own session or its
	/// unlock. Once it is open, the next request starts there too, such as the save once this sign-up's
	/// form is sent. A passkey always unlocks afresh.
	/// Not while an unlock runs: it would finish against the vault chosen meanwhile.
	private func switchVault(to vaultId: String) {
		guard model?.busy != true, vaultId != copy?.vaultId,
			let next = copies.first(where: { $0.vaultId == vaultId })
		else { return }
		use(next, among: copies, menu: true)
		if pendingPasskey != nil || pendingPasskeyCreate != nil { showUnlock() } else { resume() }
	}

	private func loadSlot() -> Slot? {
		guard let p = copy?.slot, let mv = Data(base64Encoded: p.magicVersionB64) else { return nil }
		return Slot(
			salt: p.saltB64, slotId: p.slotIdB64, verifier: p.verifierB64, wrapIv: p.wrapIvB64,
			wrappedVek: p.wrappedVekB64, magicVersion: mv)
	}

	// --- keep-unlocked session (device-unlock-gated VEK cache, time-limited) ---

	private func keepUnlockedMinutes() -> Int {
		UserDefaults(suiteName: BrambleVault.appGroup)?.integer(forKey: BrambleVault.keepUnlockedKey) ?? 0
	}

	// Keyed by vault like the cached VEK above: a keep-unlocked window is permission to open ONE
	// vault without re-auth, and a shared item handed it to whichever vault became active next.
	// Returns nil before the app has published a bundle, which reads as "no session".
	private func sessionBaseQuery() -> [String: Any]? {
		guard let vaultId = bundleVaultId() else { return nil }
		return [
			kSecClass as String: kSecClassGenericPassword,
			kSecAttrService as String: BrambleVault.sessionService,
			kSecAttrAccount as String: "\(BrambleVault.vekAccount):\(vaultId)",
			kSecAttrAccessGroup as String: BrambleVault.accessGroup,
		]
	}

	/// Called whenever the sheet opens its vault, by an unlock or a live session: it is the vault
	/// unlocked last, so the next request starts there.
	private func saveSession(_ vek: String) {
		if let vaultId = copy?.vaultId {
			UserDefaults(suiteName: BrambleVault.appGroup)?.set(
				["vaultId": vaultId, "at": (Date().timeIntervalSince1970 * 1000).rounded()], forKey: BrambleVault.openedVaultKey)
		}
		// 0 = off; positive = minute window; negative = never expire.
		guard keepUnlockedMinutes() != 0,
			let data = try? JSONSerialization.data(withJSONObject: [
				"vek": vek, "at": Date().timeIntervalSince1970,
			])
		else { return }
		guard let base = sessionBaseQuery() else { return }
		SecItemDelete(base as CFDictionary)
		var add = base
		add[kSecValueData as String] = data
		add[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
		SecItemAdd(add as CFDictionary, nil)
	}

	private func loadSession() -> String? {
		let minutes = keepUnlockedMinutes()
		guard minutes != 0 else { return nil }  // 0 = off
		guard var q = sessionBaseQuery() else { return nil }
		q[kSecReturnData as String] = true
		q[kSecMatchLimit as String] = kSecMatchLimitOne
		var item: CFTypeRef?
		guard SecItemCopyMatching(q as CFDictionary, &item) == errSecSuccess, let data = item as? Data,
			let d = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
			let vek = d["vek"] as? String, let at = d["at"] as? Double
		else { return nil }
		// Positive = expiring window; negative = never expire (auto-lock "Never").
		if minutes > 0, Date().timeIntervalSince1970 - at > Double(minutes) * 60 {
			clearSession()
			return nil
		}
		return vek
	}

	private func clearSession() {
		guard let base = sessionBaseQuery() else { return }
		SecItemDelete(base as CFDictionary)
	}

	// --- hosting + Keychain ---

	private func host(_ view: some View) {
		children.forEach {
			$0.willMove(toParent: nil)
			$0.view.removeFromSuperview()
			$0.removeFromParent()
		}
		let h = UIHostingController(rootView: view.appTextSize())
		addChild(h)
		h.view.frame = self.view.bounds
		h.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
		self.view.addSubview(h.view)
		h.didMove(toParent: self)
	}

	/// The vault whose copy the sheet has open. Everything below is keyed by it, so a gate armed for
	/// one vault can never open another.
	private func bundleVaultId() -> String? {
		let id = copy?.vaultId ?? ""
		return id.isEmpty ? nil : id
	}

	/// This vault's cached-VEK item. Was un-suffixed, one item shared by every vault, so arming
	/// a second vault overwrote the first's and disabling either deleted both. Keyed by vault
	/// now, which also removes the need to compare ids: finding the item IS the match.
	private func vekQuery(_ vaultId: String) -> [String: Any] {
		[
			kSecClass as String: kSecClassGenericPassword,
			kSecAttrService as String: BrambleVault.biometricService,
			kSecAttrAccount as String: "\(BrambleVault.vekAccount):\(vaultId)",
			kSecAttrAccessGroup as String: BrambleVault.accessGroup,
		]
	}

	/// Drop this vault's cached VEK and what describes it. Called when it is shown to be unusable,
	/// so the button stops being offered instead of failing the same way next time. Touches only
	/// the vault in hand: another vault's gate is none of this one's business.
	private func discardCachedVek() {
		guard let vaultId = bundleVaultId() else { return }
		SecItemDelete(vekQuery(vaultId) as CFDictionary)
		UserDefaults(suiteName: BrambleVault.appGroup)?
			.removeObject(forKey: "\(BrambleVault.biometricPasscodeFallbackKey):\(vaultId)")
		clearSession()
	}

	private func vekExists() -> Bool {
		// Keychain items survive app deletion, so presence is only meaningful once it is presence
		// of THIS vault's item: the shared one kept offering a fast unlock for a vault that had
		// turned it off, or for one that no longer exists, and the passcode then produced a VEK
		// that could not decrypt the bundle (a raw aead error on screen).
		guard let vaultId = bundleVaultId() else { return false }
		let q = vekQuery(vaultId).merging([
			kSecReturnData as String: false,
			// UIFail (not UISkip): report the auth-required item as existing via
			// errSecInteractionNotAllowed rather than silently skipping it (errSecItemNotFound).
			kSecUseAuthenticationUI as String: kSecUseAuthenticationUIFail,
			kSecMatchLimit as String: kSecMatchLimitOne,
		]) { _, new in new }
		let status = SecItemCopyMatching(q as CFDictionary, nil)
		return status == errSecSuccess || status == errSecInteractionNotAllowed
	}

	// The item's own access control drives the prompt (`.userPresence` = Face ID or the device
	// passcode; `.biometryCurrentSet` = biometry only), so there is no policy to pick here - the
	// app's setting is enforced by how it armed the item. Run off the main thread since
	// SecItemCopyMatching blocks while the prompt is up.
	private func readVek(reason: String, completion: @escaping (VekOutcome) -> Void) {
		DispatchQueue.global(qos: .userInitiated).async {
			let ctx = LAContext()
			ctx.localizedReason = reason
			guard let vaultId = self.bundleVaultId() else {
				completion(.missing)
				return
			}
			let query = self.vekQuery(vaultId).merging([
				kSecReturnData as String: true,
				kSecMatchLimit as String: kSecMatchLimitOne,
				kSecUseAuthenticationContext as String: ctx,
			]) { _, new in new }
			var item: CFTypeRef?
			let status = SecItemCopyMatching(query as CFDictionary, &item)
			if status == errSecSuccess, let data = item as? Data,
				let secret = String(data: data, encoding: .utf8)
			{
				completion(.ok(secret))
			} else if status == errSecItemNotFound {
				completion(.missing)
			} else if status == errSecAuthFailed {
				// A biometry-only item killed by an enrolment change: it can never open again.
				// Drop it so the button stops being offered, and say what to do about it.
				SecItemDelete(self.vekQuery(vaultId) as CFDictionary)
				completion(
					.denied(
						String(
							localized:
								"Your biometric enrolment changed. Open Bramble and turn on biometric unlock again."
						)))
			} else {
				// A raw OSStatus means nothing to the user, and two of these aren't errors at
				// all: a cancel, and interactionNotAllowed (the Keychain couldn't put its prompt
				// up right now). Both leave the unlock screen usable, so say nothing and let the
				// user tap the button or type the master password.
				let silent = status == errSecUserCanceled || status == errSecInteractionNotAllowed
				completion(.denied(silent ? "" : String(localized: "Couldn't read the saved key.")))
			}
		}
	}

	private func showError(_ title: String, _ message: String?) {
		let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
		alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default) { [weak self] _ in
			self?.cancel(.userCanceled)
		})
		present(alert, animated: true)
	}

	private func cancel(_ code: ASExtensionError.Code) {
		extensionContext.cancelRequest(
			withError: NSError(domain: ASExtensionErrorDomain, code: code.rawValue))
	}
}
