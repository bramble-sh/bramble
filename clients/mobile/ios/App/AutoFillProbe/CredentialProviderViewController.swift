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
	static var ink: Color { ink(SheetVault.color) }
	static func ink(_ color: String?) -> Color {
		Color(light: Tint.ink(color, dark: false), dark: Tint.ink(color, dark: true))
	}
	/// Behind the rows of a vault, in its colour, and the quiet text on it.
	static func wash(_ color: String?) -> Color {
		Color(light: Tint.wash(color, dark: false), dark: Tint.wash(color, dark: true))
	}
	static let mutedOnWash = Color(light: Tint.quiet(dark: false), dark: Tint.quiet(dark: true))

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
	/// Where the vault can be changed: what choosing one from its menu does.
	var onVault: ((String) -> Void)?
	let onCancel: () -> Void

	init(title: LocalizedStringKey, onVault: ((String) -> Void)? = nil, onCancel: @escaping () -> Void) {
		self.title = Text(title)
		self.onVault = onVault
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
				if let vault = VaultTag.name { VaultTag(name: vault, onVault: onVault) }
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

/// The vault the views drawn next are about: its tint, its name, and the vaults its menu offers (none
/// for a request that names its vault). None at all for a list that draws on several vaults, which
/// names and tints their rows itself.
private enum SheetVault {
	static var id: String?
	static var color: String?
	static var name: String?
	/// Whether the phone has copies of other vaults, so the sheets name this one.
	static var several = false
	static var menu: [(id: String, name: String)] = []
}

/// The vault a sheet reads and saves to, at its top left once there is more than one: its name beside
/// a dot in its colour, so it's clear where a login goes. With `onVault`, a menu of every vault.
private struct VaultTag: View {
	let name: String
	var onVault: ((String) -> Void)? = nil
	@ScaledMetric private var dot: CGFloat = 8

	/// The open vault's name, while there are others to tell it from.
	static var name: String? {
		SheetVault.several ? (SheetVault.name ?? String(localized: "Unnamed vault")) : nil
	}

	var body: some View {
		if let onVault, !SheetVault.menu.isEmpty {
			Menu {
				VaultMenuItems(onVault: onVault)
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

/// Every vault, for a vault menu, with the sheet's one ticked.
private struct VaultMenuItems: View {
	let onVault: (String) -> Void
	var body: some View {
		Picker(selection: Binding(get: { SheetVault.id ?? "" }, set: { onVault($0) })) {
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
	let onVault: (String) -> Void
	var body: some View {
		let name = SheetVault.name ?? "Bramble"
		if SheetVault.menu.isEmpty {
			Text(verbatim: name).font(.heading(.title)).foregroundColor(Theme.foreground)
				.multilineTextAlignment(.center)
		} else {
			Menu {
				VaultMenuItems(onVault: onVault)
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
	/// On a vault's tint, where the quiet text is a step darker.
	var tinted = false
	var divided = true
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
				Text(breakable(detail)).font(.app(.subheadline))
					.foregroundColor(tinted ? Theme.mutedOnWash : Theme.muted)
					.lineLimit(typeSize.isAccessibilitySize ? nil : 1)
			}
			Spacer(minLength: 0)
		}
		.padding(.vertical, 10)
		.contentShape(Rectangle())
		.overlay(alignment: .bottom) {
			Rectangle().fill(Theme.border).frame(height: 1)
				.padding(.leading, typeSize.isAccessibilitySize ? 0 : avatar + 12)
				.opacity(divided ? 1 : 0)
		}
	}
}

/// A row that does something other than fill: a symbol in a round tile, the words beside it, and a
/// hairline under it.
private struct ActionRow<Tile: View>: View {
	let words: Text
	@ViewBuilder let tile: () -> Tile
	@ScaledMetric private var avatar: CGFloat = 38
	var body: some View {
		HStack(spacing: 12) {
			tile().frame(width: avatar, height: avatar).accessibilityHidden(true)
			words.font(.app(.callout, weight: 600)).foregroundColor(Theme.foreground)
			Spacer(minLength: 0)
		}
		.padding(.vertical, 10)
		.contentShape(Rectangle())
		.overlay(alignment: .bottom) {
			Rectangle().fill(Theme.border).frame(height: 1).padding(.leading, avatar + 12)
		}
	}
}

/// A closed vault's row: unlocks it, so its rows join the rest.
private struct UnlockRow: View {
	let vault: ClosedVault
	let onUnlock: (String) -> Void
	var body: some View {
		Button { onUnlock(vault.id) } label: {
			ActionRow(words: Text("Unlock \(vault.name)")) {
				Image(systemName: "lock.fill").font(.app(.subheadline)).foregroundColor(Theme.ink(vault.color))
					.frame(maxWidth: .infinity, maxHeight: .infinity)
					.background(Theme.fill, in: Circle())
			}
		}
		.buttonStyle(.plain)
	}
}

/// A vault's name over its rows, on its tint.
private struct VaultRowName: View {
	let name: String
	let color: String?
	var body: some View {
		Text(verbatim: name).font(.app(.footnote, weight: 600)).foregroundColor(Theme.ink(color))
			.lineLimit(1)
			.padding(.top, 12).padding(.bottom, 2)
			.accessibilityAddTraits(.isHeader)
			.modifier(VaultWash(color: color, first: true))
	}
}

/// A vault's name and rows on its tint, drawn a row at a time as one panel, so a long list stays lazy.
private struct VaultWash: ViewModifier {
	let color: String?
	var first = false
	var last = false

	func body(content: Content) -> some View {
		content
			.padding(.horizontal, 12)
			.frame(maxWidth: .infinity, alignment: .leading)
			.background(Theme.wash(color), in: RoundedEnds(top: first, bottom: last))
			.padding(.top, first ? 10 : 0)
	}
}

/// A rectangle with its top or bottom corners round (UnevenRoundedRectangle is iOS 16's).
private struct RoundedEnds: Shape {
	let top: Bool
	let bottom: Bool
	func path(in rect: CGRect) -> Path {
		let (top, bottom): (CGFloat, CGFloat) = (top ? 16 : 0, bottom ? 16 : 0)
		var path = Path()
		path.move(to: CGPoint(x: rect.minX, y: rect.midY))
		for (corner, next, radius) in [
			(CGPoint(x: rect.minX, y: rect.minY), CGPoint(x: rect.midX, y: rect.minY), top),
			(CGPoint(x: rect.maxX, y: rect.minY), CGPoint(x: rect.maxX, y: rect.midY), top),
			(CGPoint(x: rect.maxX, y: rect.maxY), CGPoint(x: rect.midX, y: rect.maxY), bottom),
			(CGPoint(x: rect.minX, y: rect.maxY), CGPoint(x: rect.minX, y: rect.midY), bottom),
		] {
			path.addArc(tangent1End: corner, tangent2End: next, radius: min(radius, rect.height / 2))
		}
		path.closeSubpath()
		return path
	}
}

/// What is typed in a list's search, kept while a vault is unlocked for it or a login is made.
private final class ListSearch: ObservableObject {
	@Published var text = ""
}

private struct CredentialListView: View {
	let list: LoginList
	@ObservedObject var search: ListSearch
	let requestedHost: String?
	let onSelect: (Cred) -> Void
	/// Nil where a new login has nothing to fill (a one-time-code field).
	let onNew: (() -> Void)?
	let onCancel: () -> Void
	let onPasskey: (Passkey) -> Void
	let onUnlock: (String) -> Void
	let onVault: (String) -> Void
	let title: LocalizedStringKey
	let newLabel: LocalizedStringKey
	@State private var showAll = false

	init(
		list: LoginList, search: ListSearch, requestedHost: String?, onSelect: @escaping (Cred) -> Void,
		onNew: (() -> Void)?, onCancel: @escaping () -> Void,
		onPasskey: @escaping (Passkey) -> Void = { _ in }, onUnlock: @escaping (String) -> Void = { _ in },
		onVault: @escaping (String) -> Void, title: LocalizedStringKey = "Bramble",
		newLabel: LocalizedStringKey = "New login"
	) {
		self.list = list
		self.search = search
		self.requestedHost = requestedHost
		self.onSelect = onSelect
		self.onNew = onNew
		self.onCancel = onCancel
		self.onPasskey = onPasskey
		self.onUnlock = onUnlock
		self.onVault = onVault
		self.title = title
		self.newLabel = newLabel
		// iOS 15's List is a UITableView with an opaque background; iOS 16+ uses scrollContentBackground.
		if #unavailable(iOS 16.0) { UITableView.appearance().backgroundColor = .clear }
	}

	private func words(_ label: LoginRow.Label) -> String {
		switch label {
		case .page: return requestedHost.map { loc("For \($0)") } ?? loc("Matches")
		case .noMatches: return requestedHost.map { loc("No matches for \($0)") } ?? loc("Items (\(list.count))")
		case .rest: return loc("All items")
		case .results(let count): return loc("Results (\(count))")
		case .noResults: return loc("No logins matching \(search.text)")
		}
	}

	var body: some View {
		VStack(spacing: 0) {
			SheetHeader(title: title, onVault: onVault, onCancel: onCancel)

			if onNew == nil && list.rows().isEmpty {
				Spacer()
				Text("No logins saved yet.\nAdd one in Bramble.")
					.font(.app(.footnote)).foregroundColor(Theme.muted).multilineTextAlignment(.center).padding(24)
				Spacer()
			} else {
				if list.count > 0 { SearchField(query: $search.text, placeholder: "Search logins") }
				// Flat rows, so `List` builds only what is on screen. Building every row at once got the
				// extension killed at its memory cap (220 MB) on a vault of ~1,800 logins.
				List {
					// It leads, ahead of the page's matches: on a sign-up form it is the row wanted.
					if let onNew { newLogin(onNew).sheetRow() }
					ForEach(list.rows(query: search.text, showAll: showAll)) { row in rowView(row).sheetRow() }
				}
				.sheetList()
			}
		}
		.frame(maxWidth: .infinity, maxHeight: .infinity)
		.background(Theme.background.ignoresSafeArea())
	}

	private func newLogin(_ onNew: @escaping () -> Void) -> some View {
		Button(action: onNew) {
			// As the app's "Create new vault" row: a dashed round tile, the words beside it.
			ActionRow(words: Text(newLabel)) {
				Image(systemName: "plus").font(.app(.body, weight: 600)).foregroundColor(Theme.muted)
					.frame(maxWidth: .infinity, maxHeight: .infinity)
					.overlay(Circle().strokeBorder(Theme.fieldBorder, style: StrokeStyle(lineWidth: 1, dash: [3, 3])))
			}
			.padding(.top, 8)
		}
		.buttonStyle(.plain)
	}

	@ViewBuilder
	private func rowView(_ row: LoginRow) -> some View {
		switch row {
		case .label(let label):
			SectionLabel(text: words(label))
		case .vault(let at, _):
			VaultRowName(name: list.vaults[at].name, color: list.vaults[at].color)
		case .entry(let item, nil, _):
			entry(item)
		case .entry(let item, .some(let at), let last):
			entry(item, tinted: true, divided: !last)
				.modifier(VaultWash(color: list.vaults[at].color, last: last))
		case .usePasskey:
			EmptyView()  // The macOS sheet's: here the site's passkeys are in the list.
		case .unlock(let vault):
			UnlockRow(vault: vault, onUnlock: onUnlock)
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

	@ViewBuilder
	private func entry(_ item: LoginRow.Entry, tinted: Bool = false, divided: Bool = true) -> some View {
		switch item {
		case .passkey(let pk):
			Button { onPasskey(pk) } label: { PasskeyRowView(passkey: pk, tinted: tinted, divided: divided) }
				.buttonStyle(.plain)
		case .login(let cred):
			Button { onSelect(cred) } label: {
				RowView(name: cred.name, detail: cred.username, tinted: tinted, divided: divided)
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

private struct NewLogin {
	var name: String
	var username = ""
	var password = newPassword()
}

private struct NewLoginView: View {
	/// What is typed so far, kept when another vault is chosen for it.
	@State var login: NewLogin
	/// Another vault chosen for it from the menu.
	let onVault: (String, NewLogin) -> Void
	/// Queue the login for the app and fill it; false when it couldn't be queued.
	let onSave: (NewLogin) -> Bool
	let onCancel: () -> Void
	@State private var failed = false
	@FocusState private var usernameFocused: Bool

	var body: some View {
		VStack(spacing: 0) {
			SheetHeader(title: "New login", onVault: { onVault($0, login) }, onCancel: onCancel)
			ScrollView {
				VStack(alignment: .leading, spacing: 16) {
					field("Name") { TextField("", text: $login.name).accessibilityLabel(Text("Name")) }
					field("Username or email") {
						TextField("", text: $login.username).keyboardType(.emailAddress).focused($usernameFocused)
							.accessibilityLabel(Text("Username or email"))
					}
					field("Password") {
						HStack(spacing: 8) {
							TextField("", text: $login.password).font(.system(.subheadline, design: .monospaced))
								.accessibilityLabel(Text("Password"))
							Button { login.password = newPassword() } label: {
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
							NewLogin(
								name: login.name.trimmingCharacters(in: .whitespacesAndNewlines),
								username: login.username.trimmingCharacters(in: .whitespacesAndNewlines),
								password: login.password))
					}
					.buttonStyle(PillButtonStyle())
					.disabled(login.password.isEmpty)
					.opacity(login.password.isEmpty ? 0.5 : 1)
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
	let list: InsertList
	@ObservedObject var search: ListSearch
	let onSelect: (InsertItem) -> Void
	let onUnlock: (String) -> Void
	let onVault: (String) -> Void
	let onCancel: () -> Void

	var body: some View {
		VStack(spacing: 0) {
			SheetHeader(title: "Bramble", onVault: onVault, onCancel: onCancel)
			if !list.isEmpty { SearchField(query: $search.text, placeholder: "Search") }
			List {
				ForEach(list.rows(query: search.text)) { row in rowView(row).sheetRow() }
			}
			.sheetList()
		}
		.frame(maxWidth: .infinity, maxHeight: .infinity)
		.background(Theme.background.ignoresSafeArea())
	}

	@ViewBuilder
	private func rowView(_ row: InsertRow) -> some View {
		switch row {
		case .nothing:
			SectionLabel(text: list.isEmpty ? loc("Nothing saved yet.") : loc("Nothing matching \(search.text)"))
		case .kind(let kind):
			SectionLabel(text: words(kind))
		case .vault(let at, _):
			VaultRowName(name: list.vaults[at].name, color: list.vaults[at].color)
		case .item(let item, nil, _):
			itemRow(item)
		case .item(let item, .some(let at), let last):
			itemRow(item, tinted: true, divided: !last)
				.modifier(VaultWash(color: list.vaults[at].color, last: last))
		case .unlock(let vault):
			UnlockRow(vault: vault, onUnlock: onUnlock)
		}
	}

	private func words(_ kind: InsertItem.Kind) -> String {
		switch kind {
		case .login: return loc("Logins")
		case .card: return loc("Cards")
		case .identity: return loc("Identities")
		}
	}

	private func itemRow(_ item: InsertItem, tinted: Bool = false, divided: Bool = true) -> some View {
		Button { onSelect(item) } label: {
			RowView(name: item.name, detail: item.detail, tinted: tinted, divided: divided)
		}
		.buttonStyle(.plain)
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

// --- passkeys ---

/// A passkey as the list shows it: who it signs in, and where.
private struct PasskeyRowView: View {
	let passkey: Passkey
	var tinted = false
	var divided = true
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
				Text(breakable(passkey.rpId)).font(.app(.subheadline))
					.foregroundColor(tinted ? Theme.mutedOnWash : Theme.muted)
					.lineLimit(typeSize.isAccessibilitySize ? nil : 1)
			}
			Spacer(minLength: 0)
		}
		.padding(.vertical, 10)
		.contentShape(Rectangle())
		.overlay(alignment: .bottom) {
			Rectangle().fill(Theme.border).frame(height: 1).padding(.leading, avatar + 12)
				.opacity(divided ? 1 : 0)
		}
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
	let onVault: (String) -> Void
	let onCancel: () -> Void
	init(
		hasBiometric: Bool, biometricLabel: String, biometricSymbol: String,
		onBiometric: @escaping () -> Void, onPassword: @escaping (String) -> Void,
		onVault: @escaping (String) -> Void, onCancel: @escaping () -> Void
	) {
		self.onVault = onVault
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
					VaultTitle(onVault: model.onVault).disabled(model.busy)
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

/// A vault this request has open. Its key is in the native core under its id.
private struct OpenVault {
	let copy: VaultCopy
	/// As its copy has them; what the app hasn't taken in yet is laid over them (logins(of:)).
	let saved: [Cred]
	/// Opened by an unlock on this sheet, not a keep-unlocked session: only then may its passkeys sign
	/// in, since an assertion says the user was verified.
	let unlockedHere: Bool
	var id: String? { copy.vaultId }
}

class CredentialProviderViewController: ASCredentialProviderViewController {
	// All shared identifiers (App Group, Keychain group/service/account, keys) live in
	// BrambleVault, compiled into both the app and this extension so they cannot drift.
	// Keep-unlocked session (BrambleVault.sessionService): the VEK cached behind device-
	// unlock only for the configured window, so fills within it need no re-auth.

	private enum VekOutcome { case ok(String), missing, denied(String) }

	private var pendingHosts: [String] = []
	private var pendingRecordId: String?
	/// The vault that record is in, when the suggestion says: another may have an entry by the same id.
	private var pendingVaultId: String?
	// Set while satisfying a one-time-code request (iOS 18+): answer() completes with a
	// generated code instead of the password. A plain Bool so it needs no iOS-18 SDK type.
	private var pendingOneTimeCode = false
	// Set while satisfying a passkey get(); answer() branches to the assertion path.
	private var pendingPasskey: PasskeyGet?
	// Set while satisfying a passkey create(); answer() branches to the registration path.
	private var pendingPasskeyCreate: PasskeyCreate?
	// Set while answering a save (iOS 26.2): answer() decides against the open vault.
	private var pendingSave: SaveRequest?
	// Set while choosing text to insert (iOS 18+): answer() lists the vault's items.
	private var pendingInsert = false
	private var model: UnlockModel?
	/// Every vault's copy (AutofillCopies), and those this request has open, the one used last first.
	private var copies: [VaultCopy] = []
	private var open: [OpenVault] = []
	/// Several may be open at once. Off, opening one closes the last, and a list's vault menu changes which.
	private var several = false
	/// The vault in hand: the one an unlock screen opens, and where a save starts.
	private var copy: VaultCopy?
	/// The request names its vault (a suggestion, a passkey a sign-in lists), so that one has to be open.
	private var pinned = false
	/// The vault in hand was chosen on this sheet, by its unlock or from the menu.
	private var chosen = false
	/// While unlocking a vault from another screen: what follows, and the way back.
	private var afterUnlock: (() -> Void)?
	private var back: (() -> Void)?
	private let search = ListSearch()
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
		pendingHosts = []
		(pendingVaultId, pendingRecordId) = untag(credentialIdentity.recordIdentifier ?? "")
		pendingOneTimeCode = false
		openCopy(vaultId: pendingVaultId)
		resume()
	}

	// Bramble opened from a verification-code field (iOS 18+). Same auth-first flow as the
	// password list; answer() narrows the list to logins that can actually produce a code.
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

	/// Open what needs no unlock: every vault with a live keep-unlocked session, or only the one a
	/// request for one entry names. The unlock screen comes first when that leaves nothing to show.
	private func resume() {
		let one = pinned && (pendingRecordId != nil || pendingPasskey?.chosen != nil)
		openLive(one ? inHand : reachable)
		if pinned ? opened(copy) != nil : !open.isEmpty { answer() } else { showUnlock() }
	}

	// Tapped a QuickType suggestion. If a keep-unlocked session is live, decrypt and fill
	// silently (no unlock screen). Otherwise tell the OS we need UI: it relaunches into
	// prepareInterfaceToProvideCredential, which shows the unlock screen and then fills
	// this exact record via pendingRecordId. (Previously this always required interaction,
	// so the unlock screen appeared even when the vault was meant to stay unlocked.)
	override func provideCredentialWithoutUserInteraction(
		for credentialIdentity: ASPasswordCredentialIdentity
	) {
		guard let cred = suggested(credentialIdentity.recordIdentifier) else {
			cancel(.userInteractionRequired)
			return
		}
		complete(cred)
	}

	/// The login a tapped suggestion names, while its vault has a live keep-unlocked session.
	private func suggested(_ recordIdentifier: String?) -> Cred? {
		let (vaultId, recordId) = untag(recordIdentifier ?? "")
		openCopy(vaultId: vaultId)
		guard let copy, vaultId == nil || copy.vaultId == vaultId else { return nil }
		openLive([copy])
		return open.first.flatMap { vault in logins(of: vault).first { $0.recordId == recordId } }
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
		if req.userVerificationPreference != .required, let copy { openLive([copy]) }
		guard let vault = open.first,
			let pk = passkeys(of: vault).first(where: {
				$0.credentialId == id && $0.rpId == identity.relyingPartyIdentifier
			})
		else {
			cancel(.userInteractionRequired)
			return
		}
		used(vault.id)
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
				pendingHosts = []
				(pendingVaultId, pendingRecordId) = untag(credentialRequest.credentialIdentity.recordIdentifier ?? "")
				pendingOneTimeCode = true
				openCopy(vaultId: pendingVaultId)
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

	// A passkey request with a vault open. A passkey signs in only after its vault is unlocked on this
	// sheet, so its assertion is user-verified; a keep-unlocked session can fill a login, nothing more.
	@available(iOS 17.0, *)
	private func handlePasskeyUnlocked() {
		guard let req = pendingPasskey else { return }
		if let chosen = req.chosen {
			guard let vault = opened(copy), vault.unlockedHere else { return showUnlock() }
			guard let pk = passkeys(of: vault).first(where: { $0.credentialId == chosen && $0.rpId == req.rpId }) else {
				return showError(
					String(localized: "No passkey found"),
					String(localized: "Bramble has no passkey for this site."))
			}
			return assertPasskey(pk, clientDataHash: req.clientDataHash, userVerified: true, prf: req.prf)
		}
		// One that is in two vaults is offered once, from a vault unlocked here if there is one.
		var seen = Set<String>()
		let found = (open.filter(\.unlockedHere) + open.filter { !$0.unlockedHere }).flatMap(passkeys(of:)).filter {
			$0.rpId == req.rpId && (req.allowed.isEmpty || req.allowed.contains($0.credentialId))
				&& seen.insert($0.credentialId).inserted
		}
		// One vault's wait for its unlock. From several, the one picked says which to unlock.
		let holder = Set(found.map(\.vaultId)).count == 1 ? open.first { $0.id == found[0].vaultId } : nil
		let fitting = open.reduce(0) { $0 + requested(logins(of: $1)).count }
		switch PasskeyList.step(passkeys: found.count, logins: fitting, unlocked: holder?.unlockedHere ?? true) {
		case .unlock:
			copy = holder?.copy
			showUnlock()
		case .signIn:
			assertPasskey(found[0], clientDataHash: req.clientDataHash, userVerified: true, prf: req.prf)
		case .pickPasskey:
			showPasskeys(found)
		case .list:
			showList(passkeys: found)
		}
	}

	/// A passkey picked from a list: signs in now if its vault was unlocked here, else once it is.
	@available(iOS 17.0, *)
	private func signIn(with pk: Passkey) {
		guard let req = pendingPasskey, let vault = open.first(where: { $0.id == pk.vaultId }) else { return }
		if vault.unlockedHere {
			return assertPasskey(pk, clientDataHash: req.clientDataHash, userVerified: true, prf: req.prf)
		}
		pendingPasskey = PasskeyGet(
			rpId: req.rpId, clientDataHash: req.clientDataHash, allowed: req.allowed, chosen: pk.credentialId,
			prf: req.prf)
		unlock(vault.copy, back: { [weak self] in
			self?.pendingPasskey = req
			self?.answer()
		})
	}

	// Sign authData || clientDataHash with the stored key (native Rust core) and hand the OS a
	// passkey assertion. The OS-provided clientDataHash is fed back verbatim.
	@available(iOS 17.0, *)
	private func assertPasskey(_ pk: Passkey, clientDataHash: Data, userVerified: Bool, prf: PrfGet?) {
		guard let credID = Data(base64Encoded: pk.credentialId),
			let userHandle = Data(base64Encoded: pk.userHandle),
			let alg = pk.signingAlg,
			let assertion = try? passkeyGetAssertion(
				rpId: pk.rpId, privateKeyB64: pk.privateKey, alg: alg,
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
		// vault + sync). A sign-in reads it from there too until then (passkeys(of:)), and the OS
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
	// then a sign-in finds it there (passkeys(of:)).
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
			let enc = try? encryptWithVek(plaintext: plaintext, vault: copy?.vaultId)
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

	/// An open vault's passkeys, with those minted here that the app hasn't taken in yet. Only the app
	/// writes the bundle, whole: a passkey added to it here was lost when the app wrote it again first.
	private func passkeys(of vault: OpenVault) -> [Passkey] {
		var bundle: [Passkey] = []
		if let iv = vault.copy.passkeyIv, let ct = vault.copy.passkeyCiphertext,
			let json = try? decryptWithVek(ivB64: iv, ciphertextB64: ct, vault: vault.id),
			let creds = try? JSONDecoder().decode([Passkey].self, from: Data(json.utf8))
		{
			bundle = creds
		}
		// Another vault's records don't open under this VEK, and are left out.
		let pending: [Passkey] = AppGroupHandoff.peek(.passkeys).compactMap { record in
			guard let iv = record["iv"], let ct = record["ciphertext"],
				let json = try? decryptWithVek(ivB64: iv, ciphertextB64: ct, vault: vault.id)
			else { return nil }
			return try? JSONDecoder().decode(Passkey.self, from: Data(json.utf8))
		}
		return AppGroupHandoff.withPending(bundle, pending) { $0.credentialId }.map {
			var pk = $0
			pk.vaultId = vault.id
			return pk
		}
	}

	/// Unlock another vault from a screen that has some open: `then` once it is, or the request is
	/// answered again; `back` on Cancel.
	private func unlock(_ vault: VaultCopy, back: @escaping () -> Void, then: (() -> Void)? = nil) {
		let was = copy
		copy = vault
		afterUnlock = then
		self.back = { [weak self] in
			self?.leaveUnlock()
			self?.copy = was
			back()
		}
		showUnlock()
	}

	/// The unlock screen is done: one still running no longer counts, and holds no menu.
	private func leaveUnlock() {
		model = nil
		pendingAutoBiometric = false
		afterUnlock = nil
		back = nil
	}

	private func showUnlock(message: String? = nil) {
		about(copy, menu: !pinned && back == nil)
		let biometry = biometryInfo()
		let m = UnlockModel(
			hasBiometric: vekExists(),
			biometricLabel: biometry.label,
			biometricSymbol: biometry.symbol,
			onBiometric: { [weak self] in self?.unlockWithBiometric() },
			onPassword: { [weak self] in self?.unlockWithPassword($0) },
			onVault: { [weak self] in self?.switchVault(to: $0) },
			onCancel: { [weak self] in
				if let back = self?.back { back() } else { self?.cancel(.userCanceled) }
			})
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

	// --- unlock paths (each loads the vault's VEK into the native core, then unlocked) ---

	private func unlockWithBiometric() {
		guard let vault = copy, let model else { return }
		readVek(reason: String(localized: "Unlock Bramble")) { [weak self] outcome in
			DispatchQueue.main.async {
				guard let self, self.model === model else { return }
				switch outcome {
				case .ok(let vek):
					do {
						try unlockWithVek(vekB64: vek, vault: vault.vaultId)
						self.unlocked(vault)
					} catch {
						model.busy = false
						model.error = error.localizedDescription
					}
				case .missing:
					model.busy = false
					model.error = String(localized: "Enter your master password.")
				case .denied(let msg):
					model.busy = false
					model.error = msg.isEmpty ? nil : msg  // empty == user canceled
				}
			}
		}
	}

	private func unlockWithPassword(_ password: String) {
		guard let vault = copy, let slot = loadSlot() else {
			model?.busy = false
			model?.error = String(
				localized:
					"This vault can't be unlocked here with only a master password. Open Bramble, unlock it, turn on Face ID or Touch ID, then retry."
			)
			return
		}
		let model = self.model
		DispatchQueue.global(qos: .userInitiated).async { [weak self] in
			let outcome = Result {
				try unwrapVekPassword(
					password: password, saltB64: slot.salt, slotIdB64: slot.slotId,
					verifierB64: slot.verifier, wrapIvB64: slot.wrapIv, wrappedVekB64: slot.wrappedVek,
					magicVersion: slot.magicVersion, vault: vault.vaultId)
			}
			DispatchQueue.main.async {
				guard let self else { return }
				// Cancelled while it ran: the person went back to what is open.
				guard self.model === model else {
					if self.opened(vault) == nil { closeVault(vault: vault.vaultId) }
					return
				}
				switch outcome {
				case .success(true):
					self.unlocked(vault)
				case .success(false):
					model?.busy = false
					model?.error = String(localized: "Incorrect master password")
				case .failure(let error):
					model?.busy = false
					model?.error = error.localizedDescription
				}
			}
		}
	}

	/// `vault` was unlocked on this sheet. A key that doesn't open its copy belongs to another vault, or
	/// to an install before this one. The underlying error is a Rust aead failure and means nothing to
	/// anyone, so retire the cached key and ask for the master password.
	private func unlocked(_ vault: VaultCopy) {
		guard take(vault, unlockedHere: true) else {
			discardCachedVek()
			showUnlock(
				message: String(localized: "This device's saved key is out of date. Enter your master password."))
			return
		}
		used(vault.vaultId, unlocked: true)
		chosen = true
		let next = afterUnlock
		leaveUnlock()
		if let next { next() } else { answer() }
	}

	/// Whether `vault`'s key, now in the core, opens its copy: then it is open, and leads.
	private func take(_ vault: VaultCopy, unlockedHere: Bool) -> Bool {
		guard let json = try? decryptWithVek(ivB64: vault.iv, ciphertextB64: vault.ciphertext, vault: vault.vaultId)
		else {
			closeVault(vault: vault.vaultId)
			open.removeAll { $0.id == vault.vaultId }
			return false
		}
		// What was sealed for this vault while it was locked.
		if let vek = try? exportVek(vault: vault.vaultId) { unsealPending(vek, vault.vaultId) }
		let saved = ((try? JSONDecoder().decode([Cred].self, from: Data(json.utf8))) ?? []).map {
			var cred = $0
			cred.vaultId = vault.vaultId
			return cred
		}
		open.removeAll { $0.id == vault.vaultId }
		if !several { closeOpen() }
		open.insert(OpenVault(copy: vault, saved: saved, unlockedHere: unlockedHere), at: 0)
		return true
	}

	/// Open those of `vaults` with a live keep-unlocked session, the vault in hand first, then the one
	/// used last.
	private func openLive(_ vaults: [VaultCopy]) {
		let live = vaults.compactMap { vault in loadSession(vault.vaultId).map { (vault: vault, vek: $0.vek, at: $0.at) } }
			.sorted { ($0.vault.vaultId == copy?.vaultId ? 1 : 0, $0.at) < ($1.vault.vaultId == copy?.vaultId ? 1 : 0, $1.at) }
		for (vault, vek, _) in live {
			if (try? unlockWithVek(vekB64: vek, vault: vault.vaultId)) == nil || !take(vault, unlockedHere: false) {
				clearSession(vault.vaultId)
			}
		}
	}

	private var inHand: [VaultCopy] { [copy].compactMap { $0 } }
	/// The vaults a request may draw on together.
	private var reachable: [VaultCopy] { several ? copies : inHand }

	private func closeOpen() {
		for vault in open { closeVault(vault: vault.id) }
		open = []
	}

	private func opened(_ vault: VaultCopy?) -> OpenVault? {
		vault.flatMap { vault in open.first { $0.id == vault.vaultId } }
	}

	/// What the request asked for, from the vaults open.
	private func answer() {
		// A passkey get() / create() takes a separate path (the login bundle is irrelevant).
		if pendingPasskey != nil {
			if #available(iOS 17.0, *) { handlePasskeyUnlocked() } else { cancel(.failed) }
		} else if pendingPasskeyCreate != nil {
			if #available(iOS 17.0, *) { handlePasskeyCreateUnlocked() } else { cancel(.failed) }
		} else if let save = pendingSave {
			if #available(iOS 26.2, *) { decideSave(save, interactive: true) } else { cancel(.failed) }
		} else if pendingInsert {
			if #available(iOS 18.0, *) { showInsert() } else { cancel(.failed) }
		} else if let rid = pendingRecordId,
			let cred = open.lazy.flatMap(offered(from:)).first(where: {
				$0.recordId == rid && (self.pendingVaultId == nil || $0.vaultId == self.pendingVaultId)
			})
		{
			select(cred)
		} else {
			showList()
		}
	}

	/// A vault's logins for this request. A code request can only be satisfied by a login whose key
	/// actually generates one, so don't offer the rest (a password-only entry would just dead-end).
	private func offered(from vault: OpenVault) -> [Cred] {
		let all = logins(of: vault)
		return pendingOneTimeCode ? all.filter { Totp.generate($0.totp) != nil } : all
	}

	/// The vaults a list offers to unlock, in the menu's order; none for a request that names its vault.
	private var closed: [ClosedVault] {
		if pinned || !several { return [] }
		return copies.filter { opened($0) == nil }
			.map { ClosedVault(id: $0.vaultId ?? "", name: menuLabel($0), color: $0.vaultColor) }
			.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
	}

	/// The page's logins and the rest, from every open vault. `passkeys` are the site's, above its
	/// logins, when a page's passkey request opened the sheet.
	private func showList(passkeys: [Passkey] = []) {
		let vaults = open.map { vault -> VaultLogins in
			let all = offered(from: vault)
			return VaultLogins(
				name: menuLabel(vault.copy), color: vault.copy.vaultColor, matches: requested(all), all: all,
				passkeys: passkeys.filter { $0.vaultId == vault.id })
		}
		aboutOpen()
		host(
			CredentialListView(
				list: LoginList(vaults: vaults, closed: closed), search: search, requestedHost: pendingHosts.first,
				onSelect: { [weak self] in self?.select($0) },
				onNew: pendingOneTimeCode ? nil : { [weak self] in self?.showNewLogin() },
				onCancel: { [weak self] in self?.cancel(.userCanceled) },
				onPasskey: { [weak self] pk in
					if #available(iOS 17.0, *) { self?.signIn(with: pk) }
				},
				onUnlock: { [weak self] in self?.unlockFromList($0) },
				onVault: { [weak self] in self?.switchVault(to: $0) }))
	}

	/// The site's passkeys alone, when no login is for it.
	@available(iOS 17.0, *)
	private func showPasskeys(_ passkeys: [Passkey]) {
		let vaults = open.map { vault in
			VaultLogins(
				name: menuLabel(vault.copy), color: vault.copy.vaultColor, matches: [], all: [],
				passkeys: passkeys.filter { $0.vaultId == vault.id })
		}
		aboutOpen()
		host(
			CredentialListView(
				list: LoginList(vaults: vaults, closed: closed), search: search, requestedHost: pendingPasskey?.rpId,
				onSelect: { _ in }, onNew: nil, onCancel: { [weak self] in self?.cancel(.userCanceled) },
				onPasskey: { [weak self] in self?.signIn(with: $0) },
				onUnlock: { [weak self] in self?.unlockFromList($0) },
				onVault: { [weak self] in self?.switchVault(to: $0) }, title: "Choose a passkey"))
	}

	/// A closed vault picked from a list: once it is open, its rows join the rest.
	private func unlockFromList(_ vaultId: String) {
		guard let vault = copies.first(where: { $0.vaultId == vaultId }) else { return }
		unlock(vault, back: { [weak self] in self?.answer() })
	}

	// --- new login ---

	/// The form, its login going to `vaultId` or, to begin with, the open vault most likely meant.
	private func showNewLogin(_ login: NewLogin? = nil, to vaultId: String? = nil) {
		let id =
			vaultId
			?? AutofillSave.vaultForNew(
				hosts: pendingHosts, logins: open.flatMap(logins(of:)), open: open.map(\.id), last: open.first?.id)
		guard let vault = open.first(where: { $0.id == id }) else { return }
		about(vault.copy, menu: !pinned)
		host(
			NewLoginView(
				login: login ?? NewLogin(name: pendingHosts.first ?? ""),
				onVault: { [weak self] next, login in
					guard let self, let copy = self.copies.first(where: { $0.vaultId == next }), next != id else { return }
					if !self.several { self.openLive([copy]) }
					if self.opened(copy) != nil {
						self.copy = copy
						return self.showNewLogin(login, to: next)
					}
					self.unlock(
						copy, back: { [weak self] in self?.showNewLogin(login, to: id) },
						then: { [weak self] in self?.showNewLogin(login, to: next) })
				},
				onSave: { [weak self] in self?.saveNewLogin($0, to: vault.id) ?? false },
				onCancel: { [weak self] in self?.answer() }))
	}

	// Queue it for the app before filling: a password on the site but saved nowhere would lock the
	// user out of the account they are making.
	private func saveNewLogin(_ login: NewLogin, to vaultId: String?) -> Bool {
		let url = associationHost().map { "https://\($0)" } ?? ""
		let pending = PendingLogin(name: login.name, url: url, username: login.username, password: login.password)
		guard queue(pending, for: vaultId) else { return false }
		complete(
			Cred(
				recordId: "", name: login.name, username: login.username, password: login.password, services: [],
				totp: nil, subdomainMatch: nil, vaultId: vaultId))
		return true
	}

	// --- the pending-login queue (the app adds or updates each record, then removes it) ---

	/// Hand a login to the app for one vault, checked back from the queue since append can't fail
	/// loudly; then drop the records it replaces: `replacing`, and any earlier one it tells again
	/// (PendingLogin.replaces).
	private func queue(_ login: PendingLogin, for vaultId: String?, replacing: Set<String> = []) -> Bool {
		guard let plaintext = login.json, let enc = try? encryptWithVek(plaintext: plaintext, vault: vaultId) else {
			return false
		}
		AppGroupHandoff.append(["iv": enc.iv, "ciphertext": enc.ciphertext], to: .logins)
		guard AppGroupHandoff.peek(.logins).contains(where: { $0["iv"] == enc.iv }) else { return false }
		let told = loadPending(vaultId).filter { $0.iv != enc.iv && login.replaces($0.login) }.map(\.iv)
		let stale = replacing.union(told)
		if !stale.isEmpty { AppGroupHandoff.remove(ivs: stale, from: .logins) }
		return true
	}

	/// The queue's records a vault's key opens, oldest first. Another vault's are skipped, and a sealed
	/// one until it is unsealed.
	private func loadPending(_ vaultId: String?) -> [(iv: String, login: PendingLogin)] {
		AppGroupHandoff.peek(.logins).compactMap { record in
			guard let iv = record["iv"], let ct = record["ciphertext"],
				let json = try? decryptWithVek(ivB64: iv, ciphertextB64: ct, vault: vaultId),
				let login = PendingLogin(json: json)
			else { return nil }
			return (iv, login)
		}
	}

	/// An open vault's saved logins with the queue laid over them, so signing in right after signing
	/// up, or after a password change, finds what the app hasn't saved yet.
	private func logins(of vault: OpenVault) -> [Cred] {
		AutofillSave.withPending(vault.saved, loadPending(vault.id)) { base, iv, login in
			Cred(
				recordId: base?.recordId ?? "pending:\(iv)",
				name: base?.name ?? (login.name.isEmpty ? login.username : login.name),
				username: base?.username ?? login.username, password: login.password,
				services: base?.services ?? (login.url.isEmpty ? [] : [login.url]), totp: base?.totp,
				subdomainMatch: base?.subdomainMatch, hostRules: base?.hostRules, fields: base?.fields,
				vaultId: vault.id)
		}
	}

	/// Sealed logins this vault's key opens become ordinary pending ones (AutofillSeal), so everything
	/// after reads one kind.
	private func unsealPending(_ vekB64: String, _ vaultId: String?) {
		guard #available(iOS 26.0, *), let vek = Data(base64Encoded: vekB64) else { return }
		AutofillSeal.unsealQueue(vek: vek) { text in
			(try? encryptWithVek(plaintext: text, vault: vaultId)).map { ["iv": $0.iv, "ciphertext": $0.ciphertext] }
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
		about(cred.vaultId)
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
		guard let vaultId = cred.vaultId,
			let json = try? JSONSerialization.data(withJSONObject: [
				"entryId": cred.recordId,
				"url": uri,
				"label": label,
				"vaultId": vaultId,
			]),
			let plaintext = String(data: json, encoding: .utf8),
			let enc = try? encryptWithVek(plaintext: plaintext, vault: vaultId)
		else { return }
		AppGroupHandoff.append(["iv": enc.iv, "ciphertext": enc.ciphertext], to: .associations)
	}

	private func complete(_ cred: Cred) {
		used(cred.vaultId)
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
		used(cred.vaultId)
		extensionContext.completeOneTimeCodeRequest(using: ASOneTimeCodeCredential(code: code))
	}

	/// The no-UI path for a tapped code suggestion, mirroring the password one: fill silently
	/// while a keep-unlocked session is live, else ask the OS for UI so it relaunches into
	/// prepareInterfaceToProvideCredential with the same record.
	@available(iOS 18.0, *)
	private func provideOneTimeCodeWithoutUserInteraction(for identity: ASCredentialIdentity) {
		guard let cred = suggested(identity.recordIdentifier) else {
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
		openLive(reachable)
		if open.isEmpty { saveLater(save) } else { decideSave(save, interactive: false) }
	}

	/// The vault it goes to is locked. A password just filled is kept now, sealed to that vault, as
	/// nothing will ask for it again; anything else waits for the sheet's unlock.
	@available(iOS 26.2, *)
	private func saveLater(_ save: SaveRequest) {
		if save.event == .generatedPasswordFilled, seal(save.pending) {
			completeSave()
		} else {
			cancel(.userInteractionRequired)
		}
	}

	@available(iOS 26.2, *)
	override func prepareInterface(for request: ASSavePasswordRequest) {
		pendingSave = SaveRequest(request)
		openCopy()
		resume()
	}

	@available(iOS 26.2, *)
	private func decideSave(_ save: SaveRequest, interactive: Bool) {
		// A vault chosen on this sheet is the only one looked in: the same login may be wanted in two.
		let vaults = chosen ? open.filter { $0.id == copy?.vaultId } : open
		// What this request tells again isn't saved yet: a password filled while the form was open is
		// decided again, with its username, now the form is sent, and goes when this is queued.
		let told = vaults.flatMap { vault in
			loadPending(vault.id).filter { save.pending.replaces($0.login) }.map { (iv: $0.iv, vaultId: vault.id) }
		}
		let ivs = Set(told.map(\.iv))
		let logins = vaults.flatMap(logins(of:)).filter { !ivs.map { "pending:\($0)" }.contains($0.recordId) }
		let saveNew = { [weak self] in
			guard let self else { return }
			let to = AutofillSave.vaultForNew(
				hosts: save.hosts, logins: logins, told: told.map(\.vaultId), open: vaults.map(\.id), last: self.copy?.vaultId)
			guard self.open.contains(where: { $0.id == to }) else {
				return interactive ? self.showUnlock() : self.saveLater(save)
			}
			self.saved(self.queue(save.pending, for: to, replacing: ivs), loc("Saved"), in: to, interactive: interactive, save)
		}
		let update = { [weak self] (login: Cred) in
			guard let self else { return }
			self.saved(
				self.update(login, to: save, replacing: ivs), loc("Password updated"), in: login.vaultId,
				interactive: interactive, save)
		}
		switch AutofillSave.decide(
			username: save.username, password: save.password, hosts: save.hosts, event: save.event, logins: logins)
		{
		case .done:
			dropElsewhere(save)
			completeSave()
		case .add:
			saveNew()
		case .update(let login):
			update(login)
		case .ask(let choices):
			if interactive {
				askToUpdate(choices, save, update: update, saveNew: saveNew)
			} else {
				cancel(.userInteractionRequired)
			}
		}
	}

	/// After a save: a password filled while its vault was locked was sealed to that vault. When it
	/// still waits there, it is told to drop it.
	@available(iOS 26.2, *)
	private func dropElsewhere(_ save: SaveRequest) {
		let waiting = AutofillSeal.waiting(AppGroupHandoff.peek(.logins))
		for other in copies where opened(other) == nil && waiting.contains(other.vaultId ?? "") {
			guard let key = other.sealKey.flatMap({ Data(base64Encoded: $0) }),
				let note = try? AutofillSeal.drop(url: save.url, password: save.password, to: key)
			else { continue }
			AppGroupHandoff.append(note, to: .logins)
		}
	}

	@available(iOS 26.2, *)
	private func askToUpdate(
		_ choices: [Cred], _ save: SaveRequest, update: @escaping (Cred) -> Void, saveNew: @escaping () -> Void
	) {
		let notNow: () -> Void = { [weak self] in self?.cancel(.userCanceled) }
		if choices.count == 1, let login = choices.first {
			about(login.vaultId)
			host(
				PromptCard(
					title: loc("Update password?"),
					message: login.username.isEmpty
						? loc("Replace the password saved in “\(login.name)”?")
						: loc("Replace the password saved for \(login.username) in “\(login.name)”?"),
					answers: [(loc("Update password"), { update(login) }), (loc("Save as new login"), saveNew), (loc("Not now"), notNow)]))
			return
		}
		let vaults = open.map { vault in
			let own = choices.filter { $0.vaultId == vault.id }
			return VaultLogins(name: menuLabel(vault.copy), color: vault.copy.vaultColor, matches: own, all: own)
		}
		aboutOpen()
		host(
			CredentialListView(
				list: LoginList(vaults: vaults), search: search, requestedHost: save.hosts.first, onSelect: update,
				onNew: saveNew, onCancel: notNow, onVault: { [weak self] in self?.switchVault(to: $0) },
				title: "Update password", newLabel: "Save as new login"))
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
				for: login.vaultId, replacing: told)
		}
		let iv = String(login.recordId.dropFirst(prefix.count))
		guard var record = loadPending(login.vaultId).first(where: { $0.iv == iv })?.login else { return false }
		record.password = save.password
		return queue(record, for: login.vaultId, replacing: told.union([iv]))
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
	private func saved(_ ok: Bool, _ message: String, in vaultId: String?, interactive: Bool, _ save: SaveRequest) {
		if ok {
			used(vaultId)
			dropElsewhere(save)
		}
		about(vaultId)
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
	private func showInsert() {
		let vaults = open.map { vault in
			let logins = logins(of: vault).map {
				InsertItem.login(
					id: $0.recordId, name: $0.name, username: $0.username, password: $0.password, totp: $0.totp,
					custom: $0.fields)
			}
			return VaultItems(
				name: menuLabel(vault.copy), color: vault.copy.vaultColor,
				items: (logins + loadItems(vault).compactMap(InsertItem.item)).map {
					var item = $0
					item.vaultId = vault.id
					return item
				})
		}
		aboutOpen()
		host(
			InsertPickerView(
				list: InsertList(vaults: vaults, closed: closed), search: search,
				onSelect: { [weak self] in self?.showInsertFields($0) },
				onUnlock: { [weak self] in self?.unlockFromList($0) },
				onVault: { [weak self] in self?.switchVault(to: $0) },
				onCancel: { [weak self] in self?.cancel(.userCanceled) }))
	}

	@available(iOS 18.0, *)
	private func showInsertFields(_ item: InsertItem) {
		about(item.vaultId)
		host(
			InsertFieldsView(
				item: item, onInsert: { [weak self] in self?.insert($0, from: item) },
				onCancel: { [weak self] in self?.showInsert() }))
	}

	/// The text itself, made at the tap: a one-time code is the one current now.
	@available(iOS 18.0, *)
	private func insert(_ field: ItemField, from item: InsertItem) {
		guard let text = InsertText.text(field, now: Date()) else {
			cancel(.failed)
			return
		}
		used(item.vaultId)
		extensionContext.completeRequest(withTextToInsert: text, completionHandler: nil)
	}

	/// A vault's cards and identities; none before the app has published them.
	private func loadItems(_ vault: OpenVault) -> [VaultItem] {
		guard let iv = vault.copy.itemsIv, let ct = vault.copy.itemsCiphertext,
			let json = try? decryptWithVek(ivB64: iv, ciphertextB64: ct, vault: vault.id)
		else { return [] }
		return (try? JSONDecoder().decode([VaultItem].self, from: Data(json.utf8))) ?? []
	}

	private func matchesRequested(_ c: Cred) -> Bool { !requested([c]).isEmpty }

	/// The logins for the page's hosts, closest first.
	private func requested(_ creds: [Cred]) -> [Cred] {
		AutofillMatch.closest(creds, pendingHosts).map(\.login)
	}

	// --- the vault copies (AutofillCopies) ---

	/// The copy a request starts with: the vault its suggestion names, else the one holding a passkey
	/// it names, else the vault unlocked last, in the app or in a sheet, with the others a menu or a
	/// row away. A request whose vault has no copy starts there too: a passkey made in a sheet is in
	/// no copy's list until the app takes it in, and the menu reaches the rest.
	private func openCopy(vaultId: String? = nil, credentialIds: [String] = []) {
		// iOS can answer several requests from one process: none starts with another's keys.
		lock()
		open = []
		chosen = false
		search.text = ""
		let defaults = UserDefaults(suiteName: BrambleVault.appGroup)
		several = defaults?.bool(forKey: BrambleVault.severalVaultsKey) ?? false
		let all = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: BrambleVault.appGroup)
			.map { AutofillCopies.read(in: $0, defaults: defaults) } ?? []
		let last = defaults?.dictionary(forKey: BrambleVault.openedVaultKey)
		let opened = (last?["vaultId"] as? String).map { (vaultId: $0, at: last?["at"] as? Double ?? 0) }
		let named = chooseCopy(all, vaultId: vaultId, credentialIds: credentialIds, opened: opened)
		pinned = named != nil && (vaultId != nil || !credentialIds.isEmpty)
		copy = named ?? chooseCopy(all, vaultId: nil, credentialIds: [], opened: opened)
		copies = all.filter { $0.vaultId != nil }
	}

	/// What the views hosted next are about: one vault, named where there are others, with a menu of
	/// them all where it can be changed; or none, for a list of several vaults' rows.
	private func about(_ vault: VaultCopy?, menu: Bool = false) {
		let name = vault?.vaultName?.trimmingCharacters(in: .whitespaces) ?? ""
		SheetVault.id = vault?.vaultId
		SheetVault.color = vault?.vaultColor
		SheetVault.name = name.isEmpty ? nil : name
		SheetVault.several = vault != nil && copies.count > 1
		SheetVault.menu =
			menu && copies.count > 1
			? copies.map { (id: $0.vaultId ?? "", name: menuLabel($0)) }
				.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
			: []
	}

	private func about(_ vaultId: String?) { about(open.first { $0.id == vaultId }?.copy) }

	/// A list of what is open: the one vault, with the menu when it is all that can be, or several.
	private func aboutOpen() { about(open.count == 1 ? open[0].copy : nil, menu: !several && !pinned) }

	/// Chosen from an unlock screen's menu, or a list's: the request starts again in that vault, from its
	/// own session or its unlock. Once it is open, the next request starts there too, such as the save once
	/// this sign-up's form is sent. A passkey always unlocks afresh.
	/// Not while an unlock runs: it would finish against the vault chosen meanwhile.
	private func switchVault(to vaultId: String) {
		guard model?.busy != true, vaultId != copy?.vaultId,
			let next = copies.first(where: { $0.vaultId == vaultId })
		else { return }
		copy = next
		chosen = true
		let resumes = pendingPasskey == nil && pendingPasskeyCreate == nil
		if !several {
			closeOpen()
			if resumes { openLive([next]) }
		}
		if resumes, opened(next) != nil {
			leaveUnlock()
			answer()
		} else {
			showUnlock()
		}
	}

	private func loadSlot() -> Slot? {
		guard let p = copy?.slot, let mv = Data(base64Encoded: p.magicVersionB64) else { return nil }
		return Slot(
			salt: p.saltB64, slotId: p.slotIdB64, verifier: p.verifierB64, wrapIv: p.wrapIvB64,
			wrappedVek: p.wrappedVekB64, magicVersion: mv)
	}

	// --- keep-unlocked session (device-unlock-gated VEK cache, time-limited) ---

	/// 0 = off; positive = minute window; negative = no timeout. The vault's own, or the device's.
	private func keepUnlockedMinutes(_ vaultId: String?) -> Int {
		let defaults = UserDefaults(suiteName: BrambleVault.appGroup)
		let own = defaults?.dictionary(forKey: BrambleVault.keepUnlockedVaultsKey)?[vaultId ?? ""] as? Int
		return own ?? defaults?.integer(forKey: BrambleVault.keepUnlockedKey) ?? 0
	}

	// Keyed by vault like the cached VEK above: a keep-unlocked window is permission to open ONE
	// vault without re-auth, and a shared item handed it to whichever vault became active next.
	// Returns nil before the app has published a bundle, which reads as "no session".
	private func sessionBaseQuery(_ vaultId: String?) -> [String: Any]? {
		guard let vaultId, !vaultId.isEmpty else { return nil }
		return [
			kSecClass as String: kSecClassGenericPassword,
			kSecAttrService as String: BrambleVault.sessionService,
			kSecAttrAccount as String: "\(BrambleVault.vekAccount):\(vaultId)",
			kSecAttrAccessGroup as String: BrambleVault.accessGroup,
		]
	}

	/// A vault was unlocked here, filled from or saved to: its own window starts again, and no other
	/// vault's, and the next request starts there. Only an unlock starts a session: one that ended while
	/// this sheet had the vault open (locked in the app, or timed out) stays so.
	private func used(_ vaultId: String?, unlocked: Bool = false) {
		guard let base = sessionBaseQuery(vaultId), let vek = try? exportVek(vault: vaultId) else { return }
		UserDefaults(suiteName: BrambleVault.appGroup)?.set(
			["vaultId": vaultId ?? "", "at": (Date().timeIntervalSince1970 * 1000).rounded()],
			forKey: BrambleVault.openedVaultKey)
		guard keepUnlockedMinutes(vaultId) != 0,
			let boot = BrambleVault.bootTime(),
			let data = try? JSONSerialization.data(withJSONObject: [
				"vek": vek, "at": Date().timeIntervalSince1970, "boot": boot,
			])
		else { return }
		guard unlocked else {
			// Changes the item that is there, and adds none.
			if loadSession(vaultId) != nil {
				SecItemUpdate(base as CFDictionary, [kSecValueData as String: data] as CFDictionary)
			}
			return
		}
		SecItemDelete(base as CFDictionary)
		var add = base
		add[kSecValueData as String] = data
		add[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
		SecItemAdd(add as CFDictionary, nil)
	}

	private func loadSession(_ vaultId: String?) -> (vek: String, at: Double)? {
		let minutes = keepUnlockedMinutes(vaultId)
		guard minutes != 0 else { return nil }  // 0 = off
		guard var q = sessionBaseQuery(vaultId) else { return nil }
		q[kSecReturnData as String] = true
		q[kSecMatchLimit as String] = kSecMatchLimitOne
		var item: CFTypeRef?
		guard SecItemCopyMatching(q as CFDictionary, &item) == errSecSuccess, let data = item as? Data,
			let d = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
			let vek = d["vek"] as? String, let at = d["at"] as? Double
		else { return nil }
		guard
			BrambleVault.sessionLive(
				minutes: minutes, at: at, boot: d["boot"] as? Double, now: Date().timeIntervalSince1970,
				bootNow: BrambleVault.bootTime())
		else {
			clearSession(vaultId)
			return nil
		}
		return (vek, at)
	}

	private func clearSession(_ vaultId: String?) {
		guard let base = sessionBaseQuery(vaultId) else { return }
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

	/// The vault in hand. Everything below is keyed by it, so a gate armed for one vault can never open
	/// another.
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
		clearSession(vaultId)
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
		guard let vaultId = bundleVaultId() else {
			completion(.missing)
			return
		}
		DispatchQueue.global(qos: .userInitiated).async {
			let ctx = LAContext()
			ctx.localizedReason = reason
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
