// The AutoFill extension's screens, drawn as the app draws: its colours, tint, tiles and fonts
// (AutofillTheme.swift, shared with iOS), the Bramble glyph, and the app's unlock screen, list rows,
// search field and pill buttons. One surface: no card behind the form, no box around each row.

import AppKit
import SwiftUI

extension Color {
	fileprivate init(light: RGBA, dark: RGBA) {
		self.init(
			nsColor: NSColor(name: nil) { appearance in
				let c = appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? dark : light
				return NSColor(srgbRed: c.r, green: c.g, blue: c.b, alpha: c.a)
			})
	}
}

enum Theme {
	static let background = Color(light: Palette.light.background, dark: Palette.dark.background)
	static let foreground = Color(light: Palette.light.foreground, dark: Palette.dark.foreground)
	static let muted = Color(light: Palette.light.muted, dark: Palette.dark.muted)
	static let border = Color(light: Palette.light.border, dark: Palette.dark.border)
	static let fill = Color(light: Palette.light.fill, dark: Palette.dark.fill)
	static let fieldBorder = Color(light: Palette.light.fieldBorder, dark: Palette.dark.fieldBorder)
	static let primary = Color(light: Palette.light.primary, dark: Palette.dark.primary)
	static let onPrimary = Color(light: Palette.light.onPrimary, dark: Palette.dark.onPrimary)
	static let destructive = Color(light: Palette.light.destructive, dark: Palette.dark.destructive)
	/// The open vault's tint, or Bramble's own: words that act. The glyph is in the text's colour.
	static var ink: Color { ink(sheetTint) }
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

/// The colour of the vault the sheet is showing (its copy's `vaultColor`), set before a sheet is
/// built, as the app tints itself in the shown vault's colour. Nil is Bramble's own.
var sheetTint: String?

extension Font {
	/// Inter at `size` points at the default text size, times the app's Text size.
	static func app(_ size: CGFloat, weight: Font.Weight = .regular) -> Font {
		let css: Double =
			switch weight {
			case .semibold: 600
			case .bold: 700
			case .medium: 500
			default: 400
			}
		return Font(BrambleFonts.font(size: size * appTextScale, weight: css))
	}

	/// Nunito, bold, for a title.
	static func heading(_ size: CGFloat) -> Font {
		Font(BrambleFonts.font(size: size * appTextScale, weight: 700, heading: true))
	}
}

/// Wider for larger text, up to what a sheet over a browser window can take.
var sheetWidth: CGFloat { 400 * min(appTextScale, 1.6) }
/// Badges grow at half the rate of the text, as in the app.
var badgeSize: CGFloat { 32 * (1 + (appTextScale - 1) * 0.5) }

// Decoded once: views redraw on every keystroke.
private let glyphImage: NSImage? = Data(base64Encoded: brambleGlyphBase64).flatMap { NSImage(data: $0) }

struct Glyph: View {
	let size: CGFloat
	var body: some View {
		if let img = glyphImage {
			Image(nsImage: img).renderingMode(.template).resizable().scaledToFit()
				.frame(width: size, height: size).foregroundColor(Theme.foreground)
		} else {
			Color.clear.frame(width: size, height: size)
		}
	}
}

private struct Header: View {
	let title: String
	/// The vault, beside the brand as the app shows it.
	var vault: String? = nil
	/// Vaults to switch to instead, from a menu on the name.
	var others: [(id: String, name: String)] = []
	var onSwitch: (String) -> Void = { _ in }
	let onCancel: () -> Void
	var body: some View {
		VStack(spacing: 0) {
			HStack(spacing: 10) {
				Glyph(size: 22)
				Text(title).font(.heading(16)).foregroundColor(Theme.foreground)
				if vault != nil || !others.isEmpty {
					Text(verbatim: "·").font(.app(15)).foregroundColor(Theme.muted.opacity(0.5))
					if others.isEmpty {
						Text(vault ?? "").font(.app(14)).foregroundColor(Theme.muted).lineLimit(1)
					} else {
						Menu {
							ForEach(others, id: \.id) { other in
								Button(other.name) { onSwitch(other.id) }
							}
						} label: {
							Text(vault ?? String(localized: "Choose a vault")).font(.app(14)).lineLimit(1)
						}
						.menuStyle(.borderlessButton)
						.fixedSize()
						.accessibilityLabel(Text("Choose a vault"))
					}
				}
				Spacer(minLength: 8)
				Button("Cancel", action: onCancel).buttonStyle(TextButtonStyle())
					.keyboardShortcut(.cancelAction)
			}
			.padding(.horizontal, 18).padding(.vertical, 12)
			Rectangle().fill(Theme.border).frame(height: 1)
		}
	}
}

/// The app's pill: black on light, white on dark; or, not filled, an outline.
private struct PrimaryButtonStyle: ButtonStyle {
	var filled = true
	func makeBody(configuration: Configuration) -> some View {
		configuration.label
			.font(.app(14, weight: .semibold))
			.frame(maxWidth: .infinity).padding(.vertical, 10)
			.foregroundColor(filled ? Theme.onPrimary : Theme.foreground)
			.background(filled ? Theme.primary : Color.clear)
			.clipShape(Capsule())
			.overlay(Capsule().stroke(filled ? Color.clear : Theme.border, lineWidth: 1))
			.opacity(configuration.isPressed ? 0.88 : 1)
			.scaleEffect(configuration.isPressed ? 0.98 : 1)
			.contentShape(Capsule())
	}
}

/// Words that act, in the tint, as the app's Cancel and links are.
private struct TextButtonStyle: ButtonStyle {
	func makeBody(configuration: Configuration) -> some View {
		configuration.label
			.font(.app(14, weight: .medium))
			.foregroundColor(Theme.ink)
			.padding(.vertical, 4).padding(.horizontal, 6)
			.opacity(configuration.isPressed ? 0.7 : 1)
			.contentShape(Rectangle())
	}
}

/// The app's field: a soft fill inside an edge that clears 3:1. A search field is a pill.
private struct FieldBox: ViewModifier {
	var capsule = false
	@ViewBuilder func body(content: Content) -> some View {
		// The edge inside the shape, as a CSS border is. A pill is a circular-cornered rectangle
		// whose radius clamps to half its height: Capsule's own stroke draws a stray edge at each end.
		let shape =
			capsule
			? RoundedRectangle(cornerRadius: 999, style: .circular)
			: RoundedRectangle(cornerRadius: 12, style: .continuous)
		content.padding(.horizontal, capsule ? 14 : 12).padding(.vertical, 9)
			.background(Theme.fill, in: shape)
			.overlay(shape.strokeBorder(Theme.fieldBorder, lineWidth: 1))
	}
}

// What can be clicked says so: a pointing hand and a lifted background while the pointer is over it.
private struct Hoverable: ViewModifier {
	@State private var hovering = false

	func body(content: Content) -> some View {
		content
			.background(hovering ? Theme.fill : Color.clear)
			.clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
			.onHover { inside in
				hovering = inside
				if inside { NSCursor.pointingHand.push() } else { NSCursor.pop() }
			}
			.onDisappear { if hovering { NSCursor.pop() } }
	}
}

extension View {
	fileprivate func hoverable() -> some View { modifier(Hoverable()) }
}

/// The app's list row: a round tile, the name over its detail, a fill under the pointer, and a
/// hairline under it from where the text starts.
private struct Row: View {
	let badge: AnyView
	/// The tile's colours: an entry's by its name, or the quiet grey of one that isn't an entry.
	var tile: (fill: Color, ink: Color) = (Theme.fill, Theme.foreground)
	let title: String
	let subtitle: String
	/// On a vault's tint, where the quiet text is a step darker.
	var tinted = false
	var divided = true
	@State private var hovering = false
	var body: some View {
		HStack(spacing: 11) {
			badge
				.foregroundColor(tile.ink)
				.frame(width: badgeSize, height: badgeSize)
				.background(tile.fill)
				.clipShape(Circle())
			VStack(alignment: .leading, spacing: 1) {
				// Larger text wraps rather than cutting a name short.
				Text(title).font(.app(14, weight: .semibold)).foregroundColor(Theme.foreground)
					.lineLimit(appTextScale > 1.05 ? nil : 1)
				if !subtitle.isEmpty {
					Text(subtitle).font(.app(12)).foregroundColor(tinted ? Theme.mutedOnWash : Theme.muted)
						.lineLimit(appTextScale > 1.05 ? nil : 1)
				}
			}
			Spacer(minLength: 0)
		}
		.padding(.horizontal, 8).padding(.vertical, 8)
		.background(hovering ? Theme.fill : Color.clear)
		.clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
		.overlay(alignment: .bottom) {
			Rectangle().fill(Theme.border).frame(height: 1)
				.padding(.leading, badgeSize + 19).padding(.trailing, 8)
				.opacity(hovering || !divided ? 0 : 1)
		}
		.contentShape(Rectangle())
		.onHover { inside in
			hovering = inside
			if inside { NSCursor.pointingHand.push() } else { NSCursor.pop() }
		}
		.onDisappear { if hovering { NSCursor.pop() } }
	}
}

// MARK: Unlock

final class UnlockModel: ObservableObject {
	@Published var password = ""
	@Published var error: String?
	@Published var busy = false
	/// Touch ID first when the desktop has it on for this vault; the password is the fallback.
	@Published var showPassword: Bool
	let vault: String?
	/// Other vaults with a copy, when the request leaves the choice to the user.
	let others: [(id: String, name: String)]
	let canTouchId: Bool
	/// Touch ID can't answer on this Mac right now, so the prompt goes to the Apple Watch.
	let watch: Bool
	let onSwitch: (String) -> Void
	let onTouchId: () -> Void
	let onPassword: (String) -> Void
	let onCancel: () -> Void

	init(
		vault: String?, others: [(id: String, name: String)] = [], canTouchId: Bool, watch: Bool = false,
		onSwitch: @escaping (String) -> Void = { _ in }, onTouchId: @escaping () -> Void,
		onPassword: @escaping (String) -> Void, onCancel: @escaping () -> Void
	) {
		self.vault = vault
		self.others = others
		self.onSwitch = onSwitch
		self.canTouchId = canTouchId
		self.watch = watch
		self.showPassword = !canTouchId
		self.onTouchId = onTouchId
		self.onPassword = onPassword
		self.onCancel = onCancel
	}
}

struct UnlockView: View {
	@ObservedObject var model: UnlockModel
	@State private var reveal = false
	@FocusState private var focused: Bool

	var body: some View {
		VStack(spacing: 0) {
			Header(
				title: "Bramble", vault: model.vault, others: model.others, onSwitch: model.onSwitch,
				onCancel: model.onCancel)
			// The app's unlock screen: the glyph, the vault it opens, what it asks for, then the form.
			VStack(spacing: 0) {
				Glyph(size: 44).padding(.top, 6).padding(.bottom, 10)
				if let vault = model.vault {
					Text(vault).font(.heading(22)).foregroundColor(Theme.foreground)
						.multilineTextAlignment(.center)
				}
				Text(
					model.showPassword
						? LocalizedStringKey("Enter your master password")
						: model.watch ? LocalizedStringKey("Unlock with Apple Watch") : LocalizedStringKey("Unlock with Touch ID"))
					.font(.app(14)).foregroundColor(Theme.muted)
					.multilineTextAlignment(.center)
					.padding(.top, 3).padding(.bottom, 16)
				VStack(spacing: 10) {
					if model.showPassword { passwordForm } else { touchIdWait }
				}
			}
			.padding(.horizontal, 22).padding(.vertical, 18)
		}
		.frame(width: sheetWidth)
		.background(Theme.background)
	}

	private var touchIdWait: some View {
		Group {
			Button(action: touchId) {
				Label(
					model.watch ? LocalizedStringKey("Try Apple Watch again") : LocalizedStringKey("Try Touch ID again"),
					systemImage: gateSymbol)
			}
			.buttonStyle(PrimaryButtonStyle())
			.keyboardShortcut(.defaultAction)
			.disabled(model.busy)
			Button("Use master password") {
				model.error = nil
				model.showPassword = true
				focused = true
			}
			.buttonStyle(TextButtonStyle())
		}
	}

	private var passwordForm: some View {
		Group {
			HStack(spacing: 8) {
				Image(systemName: "lock").font(.app(13)).foregroundColor(Theme.muted)
					.accessibilityHidden(true)
				Group {
					if reveal {
						TextField("Master password", text: $model.password)
					} else {
						SecureField("Master password", text: $model.password)
					}
				}
				.textFieldStyle(.plain)
				.font(.app(14))
				.focused($focused)
				.onSubmit(submit)
				.disabled(model.busy)
				Button { reveal.toggle() } label: {
					Image(systemName: reveal ? "eye.slash" : "eye").foregroundColor(Theme.muted)
				}
				.buttonStyle(.plain)
				.accessibilityLabel(reveal ? Text("Hide password") : Text("Show password"))
			}
			.modifier(FieldBox())
			if let error = model.error {
				Text(error).font(.app(12)).foregroundColor(Theme.destructive)
					.frame(maxWidth: .infinity, alignment: .leading)
					.fixedSize(horizontal: false, vertical: true)
			}
			Button(action: submit) {
				if model.busy { ProgressView().controlSize(.small) } else { Text("Unlock") }
			}
			.buttonStyle(PrimaryButtonStyle())
			.keyboardShortcut(.defaultAction)
			.disabled(model.busy || model.password.isEmpty)
			if model.canTouchId {
				Button(action: touchId) {
					Label(
						model.watch ? LocalizedStringKey("Use Apple Watch") : LocalizedStringKey("Use Touch ID"),
						systemImage: gateSymbol)
				}
					.buttonStyle(TextButtonStyle())
					.disabled(model.busy)
			}
		}
		.onAppear { focused = true }
	}

	private var gateSymbol: String { model.watch ? "applewatch" : "touchid" }

	private func touchId() {
		model.error = nil
		model.busy = true
		model.onTouchId()
	}

	private func submit() {
		guard !model.password.isEmpty, !model.busy else { return }
		model.error = nil
		model.busy = true
		model.onPassword(model.password)
	}
}

// MARK: Logins

struct LoginListView: View {
	/// The open vault, beside the brand; none with several, whose names are over their logins.
	let vault: String?
	let list: LoginList
	let requestedHost: String?
	let onSelect: (Cred) -> Void
	let onCancel: () -> Void
	let others: [(id: String, name: String)]
	let onSwitch: (String) -> Void
	let onPasskey: (Passkey) -> Void
	let onUsePasskey: () -> Void
	@State private var showAll = false
	@State private var query = ""
	// Fixed when the sheet opens: the host sizes it once, so typing must not change its height.
	private let listHeight: CGFloat

	init(
		vault: String?, list: LoginList, requestedHost: String?,
		onSelect: @escaping (Cred) -> Void, onCancel: @escaping () -> Void,
		others: [(id: String, name: String)] = [], onSwitch: @escaping (String) -> Void = { _ in },
		onPasskey: @escaping (Passkey) -> Void = { _ in }, onUsePasskey: @escaping () -> Void = {}
	) {
		self.vault = vault
		self.list = list
		self.requestedHost = requestedHost
		self.onSelect = onSelect
		self.onCancel = onCancel
		self.others = others
		self.onSwitch = onSwitch
		self.onPasskey = onPasskey
		self.onUsePasskey = onUsePasskey
		// Never so short that the rest of the vault is a cramped scroll once "show all" opens it.
		let rows = list.rows().reduce(CGFloat(14)) { height, row in
			switch row {
			case .label: return height + 28
			case .vault: return height + 40
			case .showAll: return height + 26
			case .entry, .usePasskey, .unlock: return height + 54
			}
		}
		listHeight = min(max(rows, list.count > 3 ? 320 : 0), 460)
	}

	var body: some View {
		VStack(spacing: 0) {
			Header(title: "Bramble", vault: vault, others: others, onSwitch: onSwitch, onCancel: onCancel)
			if list.count == 0 {
				Text("No logins saved yet. Add one in Bramble.")
					.font(.app(12)).foregroundColor(Theme.muted).multilineTextAlignment(.center)
					.padding(28)
			} else {
				SearchField(placeholder: String(localized: "Search logins"), query: $query)
				ScrollView {
					LazyVStack(alignment: .leading, spacing: 0) {
						ForEach(list.rows(query: query, showAll: showAll)) { row in rowView(row) }
					}
					.padding(.horizontal, 18).padding(.bottom, 14)
				}
				// Rows grow with the text, so the list does too, within what fits over a browser
				// window. Scaled here, in the body, which runs after the sheet has read the size.
				.frame(height: min(listHeight * appTextScale, 720))
			}
		}
		.frame(width: sheetWidth)
		.background(Theme.background)
	}

	private func words(_ label: LoginRow.Label) -> String {
		switch label {
		case .page: return requestedHost.map { String(localized: "For \($0)") } ?? String(localized: "Matches")
		case .noMatches:
			return requestedHost.map { String(localized: "No matches for \($0)") }
				?? String(localized: "Items (\(list.count))")
		case .rest: return String(localized: "All items")
		case .results(let count): return String(localized: "Results (\(count))")
		case .noResults: return String(localized: "No logins matching \(query)")
		}
	}

	@ViewBuilder
	private func rowView(_ row: LoginRow) -> some View {
		switch row {
		case .label(let label):
			Text(words(label)).font(.app(12)).foregroundColor(Theme.muted)
				.padding(.top, 10).padding(.bottom, list.vaults.count > 1 ? 6 : 2).padding(.leading, 8)
		case .usePasskey:
			Button(action: onUsePasskey) {
				Row(
					badge: AnyView(Image(systemName: "person.badge.key.fill").font(.app(13))),
					title: String(localized: "Use a passkey"), subtitle: "")
			}
			.buttonStyle(.plain)
		case .vault(let at, _):
			let vault = list.vaults[at]
			Text(vault.name).font(.app(12, weight: .semibold)).foregroundColor(Theme.ink(vault.color))
				.lineLimit(1)
				.padding(.horizontal, 8).padding(.top, 5).padding(.bottom, 4)
				.accessibilityAddTraits(.isHeader)
				.modifier(VaultWash(color: vault.color, first: true))
		case .entry(let item, nil, _):
			entry(item)
		case .entry(let item, .some(let at), let last):
			entry(item, tinted: true, divided: !last)
				.modifier(VaultWash(color: list.vaults[at].color, last: last))
		case .unlock:
			EmptyView()  // The iOS sheet's: here the closed vaults are in the header's menu.
		case .showAll(let count):
			Button { showAll = true } label: {
				Text("Show all items (\(count) more)").font(.app(13, weight: .medium))
					.foregroundColor(Theme.ink).padding(.vertical, 4).padding(.horizontal, 8)
			}
			.buttonStyle(.plain)
			.hoverable()
		}
	}

	@ViewBuilder
	private func entry(_ item: LoginRow.Entry, tinted: Bool = false, divided: Bool = true) -> some View {
		switch item {
		case .passkey(let pk):
			Button { onPasskey(pk) } label: { PasskeyRow(passkey: pk, tinted: tinted, divided: divided) }
				.buttonStyle(.plain)
		case .login(let cred):
			Button { onSelect(cred) } label: {
				Row(
					badge: AnyView(Text(initials(cred.name)).font(.app(11, weight: .semibold))),
					tile: Theme.tile(cred.name),
					title: cred.name, subtitle: cred.username, tinted: tinted, divided: divided)
			}
			.buttonStyle(.plain)
		}
	}
}

/// A vault's name and rows on its tint, drawn a row at a time as one panel, so a long list stays lazy.
private struct VaultWash: ViewModifier {
	let color: String?
	var first = false
	var last = false

	func body(content: Content) -> some View {
		let (top, bottom): (CGFloat, CGFloat) = (first ? 14 : 0, last ? 14 : 0)
		content
			.padding(.horizontal, 4).padding(.top, first ? 4 : 0).padding(.bottom, last ? 4 : 0)
			.frame(maxWidth: .infinity, alignment: .leading)
			.background(
				Theme.wash(color),
				in: UnevenRoundedRectangle(
					topLeadingRadius: top, bottomLeadingRadius: bottom, bottomTrailingRadius: bottom,
					topTrailingRadius: top, style: .continuous))
			.padding(.bottom, last ? 6 : 0)
	}
}

private struct SearchField: View {
	let placeholder: String
	@Binding var query: String
	var body: some View {
		HStack(spacing: 6) {
			Image(systemName: "magnifyingglass").font(.app(12)).foregroundColor(Theme.muted)
			TextField(placeholder, text: $query).textFieldStyle(.plain).font(.app(14))
				.foregroundColor(Theme.foreground)
			if !query.isEmpty {
				Button { query = "" } label: {
					Image(systemName: "xmark.circle.fill").foregroundColor(Theme.muted)
				}
				.buttonStyle(.plain)
				.accessibilityLabel(Text("Clear search"))
			}
		}
		// The app's search: a pill.
		.modifier(FieldBox(capsule: true))
		.padding(.horizontal, 18).padding(.vertical, 12)
	}
}

// MARK: Passkeys

/// A passkey as the picker and the login list show it: who it signs in, and where.
private struct PasskeyRow: View {
	let passkey: Passkey
	var tinted = false
	var divided = true
	var body: some View {
		Row(
			badge: AnyView(Image(systemName: "person.badge.key.fill").font(.app(13))),
			title: passkey.userName.isEmpty ? passkey.rpId : passkey.userName, subtitle: passkey.rpId,
			tinted: tinted, divided: divided)
	}
}

struct PasskeyPickerView: View {
	let choices: [Passkey]
	let onSelect: (Passkey) -> Void
	let onCancel: () -> Void

	var body: some View {
		VStack(spacing: 0) {
			Header(title: String(localized: "Choose a passkey"), onCancel: onCancel)
			ScrollView {
				VStack(spacing: 0) {
					ForEach(choices, id: \.credentialId) { pk in
						Button { onSelect(pk) } label: { PasskeyRow(passkey: pk) }.buttonStyle(.plain)
					}
				}
				.padding(18)
			}
			.frame(height: min(min(CGFloat(choices.count) * 54 + 30, 360) * appTextScale, 720))
		}
		.frame(width: sheetWidth)
		.background(Theme.background)
	}
}

// MARK: Notices

struct NoticeView: View {
	let title: String
	let message: String
	let onDone: () -> Void

	var body: some View {
		VStack(spacing: 14) {
			Glyph(size: 36).padding(.top, 6)
			Text(title).font(.heading(19)).foregroundColor(Theme.foreground)
				.multilineTextAlignment(.center)
			Text(message).font(.app(13)).foregroundColor(Theme.muted)
				.multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
			Button("OK", action: onDone).buttonStyle(PrimaryButtonStyle()).keyboardShortcut(.defaultAction)
		}
		.padding(22)
		.frame(width: sheetWidth)
		.background(Theme.background)
	}
}
