// Bramble's look in the AutoFill extensions, as the app draws it (packages/core/src/styles/theme.css):
// its blue-leaning greys, the pastel tint, the soft tile each entry gets from its name, and the two
// typefaces bundled with the app. The colours are the theme's OKLCH values, converted here as a
// browser converts them, so the two can't drift apart; AutofillThemeTests holds the conversion and
// the tile pick to the app's. CoreText and Foundation only, so the iOS (UIKit) and macOS (SwiftUI)
// extensions both draw from it.

import CoreText
import Foundation

/// A colour in sRGB, each channel 0...1.
struct RGBA: Equatable {
	let r: Double
	let g: Double
	let b: Double
	var a: Double = 1

	init(r: Double, g: Double, b: Double, a: Double = 1) {
		self.r = r
		self.g = g
		self.b = b
		self.a = a
	}

	init(hex: UInt32) {
		self.init(
			r: Double((hex >> 16) & 0xff) / 255, g: Double((hex >> 8) & 0xff) / 255,
			b: Double(hex & 0xff) / 255)
	}

	static let white = RGBA(r: 1, g: 1, b: 1)

	/// OKLCH (lightness 0...1, chroma, hue in degrees) to sRGB, as CSS Color 4 converts it. The
	/// theme's colours are all inside sRGB, so the clamp only catches rounding.
	static func oklch(_ l: Double, _ c: Double, _ h: Double, alpha: Double = 1) -> RGBA {
		let hue = h * .pi / 180
		let a = c * cos(hue)
		let b = c * sin(hue)
		let l1 = l + 0.3963377774 * a + 0.2158037573 * b
		let m1 = l - 0.1055613458 * a - 0.0638541728 * b
		let s1 = l - 0.0894841775 * a - 1.2914855480 * b
		let (lc, mc, sc) = (l1 * l1 * l1, m1 * m1 * m1, s1 * s1 * s1)
		let linear = (
			4.0767416621 * lc - 3.3077115913 * mc + 0.2309699292 * sc,
			-1.2684380046 * lc + 2.6097574011 * mc - 0.3413193965 * sc,
			-0.0041960863 * lc - 0.7034186147 * mc + 1.7076147010 * sc
		)
		func encode(_ x: Double) -> Double {
			let v = x <= 0.0031308 ? 12.92 * x : 1.055 * pow(x, 1 / 2.4) - 0.055
			return min(1, max(0, v))
		}
		return RGBA(r: encode(linear.0), g: encode(linear.1), b: encode(linear.2), a: alpha)
	}
}

/// The app's colours for one scheme: its `:root` (light) or `.dark` tokens.
struct Palette {
	let background: RGBA
	let card: RGBA
	let foreground: RGBA
	let muted: RGBA
	/// Hairlines: between rows, under a header.
	let border: RGBA
	/// A field's fill, a hovered or chosen row, a quiet tile.
	let fill: RGBA
	/// A field's edge, which clears 3:1 against the page.
	let fieldBorder: RGBA
	/// Buttons are black on light and white on dark; the tint never fills one.
	let primary: RGBA
	let onPrimary: RGBA
	let destructive: RGBA

	static let light = Palette(
		background: .white,
		card: .white,
		foreground: .oklch(0.21, 0.0144, 255),
		muted: .oklch(0.52, 0.0192, 255),
		border: .oklch(0.21, 0.0144, 255, alpha: 0.13),
		fill: .oklch(0.55, 0.024, 255, alpha: 0.13),
		fieldBorder: .oklch(0.62, 0.0192, 255),
		primary: .oklch(0.21, 0.0144, 255),
		onPrimary: .white,
		destructive: RGBA(hex: 0xB9_1C_1C))

	static let dark = Palette(
		background: .oklch(0.225, 0.0096, 255),
		card: .oklch(0.285, 0.012, 255),
		foreground: .oklch(0.97, 0.0048, 255),
		muted: .oklch(0.76, 0.0192, 255),
		border: .oklch(0.97, 0.0048, 255, alpha: 0.14),
		fill: .oklch(0.70, 0.024, 255, alpha: 0.2),
		fieldBorder: .oklch(0.58, 0.0192, 255),
		primary: .oklch(0.97, 0.0048, 255),
		onPrimary: .oklch(0.225, 0.0096, 255),
		destructive: RGBA(hex: 0xF8_71_71))
}

/// The tint: a vault's colour as a pastel. It only marks: words that act (Cancel, a link), the
/// focus ring, the bar on a chosen row.
enum Tint {
	/// Lightness, chroma and hue per vault colour (theme.css's `[data-tint]` rules). Anything else,
	/// and no colour at all, is Bramble's own: Old rose.
	private static let pastels: [String: (l: Double, c: Double, h: Double)] = [
		"berry": (0.78, 0.07, 325), "leaf": (0.82, 0.09, 135), "sky": (0.85, 0.065, 235),
		"honey": (0.85, 0.12, 85), "rust": (0.83, 0.12, 50), "teal": (0.87, 0.07, 180),
		"rose": (0.82, 0.11, 350), "slate": (0.82, 0.035, 240),
	]
	private static let oldRose = (l: 0.82, c: 0.075, h: 12.0)

	/// The tint as words and marks: a deep shade on light (the pastel is too pale to read on
	/// white), the pastel itself on dark. Black and white ("mono") is the text colour itself.
	static func ink(_ color: String? = nil, dark: Bool) -> RGBA {
		if color == "mono" { return dark ? Palette.dark.foreground : Palette.light.foreground }
		let p = color.flatMap { pastels[$0] } ?? oldRose
		return dark ? .oklch(p.l, p.c, p.h) : .oklch(0.43, p.c * 1.45, p.h)
	}

	/// The tint behind a vault's rows, as the browser's autofill menu lays it (autofill-ui.ts). A
	/// vault in black and white gets the grey.
	static func wash(_ color: String?, dark: Bool) -> RGBA {
		if color == "mono" { return dark ? Palette.dark.fill : Palette.light.fill }
		let p = color.flatMap { pastels[$0] } ?? oldRose
		return .oklch(p.l, p.c, p.h, alpha: dark ? 0.14 : 0.34)
	}

	/// The quiet text on a wash, where the palette's own is too pale: the menu's mix, two parts the
	/// text's colour to three of the muted one.
	static func quiet(dark: Bool) -> RGBA {
		dark ? .oklch(0.844, 0.01344, 255) : .oklch(0.396, 0.01728, 255)
	}
}

/// An entry's tile: one of 64 soft colours (16 hues, four tones) picked by a hash of its name,
/// exactly as the app's list (packages/core/src/app/components/entry-icon.ts) and the browser's
/// autofill menu pick it, so a login looks the same everywhere.
enum EntryTile {
	private static let tones: [(l: Double, c: Double)] = [(0.85, 0.075), (0.79, 0.105), (0.89, 0.05), (0.74, 0.085)]

	/// FNV-1a over the name's code points, folded, as entry-icon.ts's `hash`.
	static func index(_ name: String) -> Int {
		var x: UInt32 = 2_166_136_261
		for scalar in name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().unicodeScalars {
			x ^= scalar.value
			x = x &* 16_777_619
		}
		return Int((x ^ (x >> 13)) % 64)
	}

	/// The tile and its letters, as theme.css's `.entry-icon` draws them in each scheme.
	static func colors(_ name: String, dark: Bool) -> (fill: RGBA, ink: RGBA) {
		let i = index(name)
		let tone = tones[i / 16]
		let h = (Double(i % 16) * 22.5 + 8).rounded()
		return dark
			? (.oklch(0.39, tone.c * 0.8, h), .oklch(0.91, tone.c * 0.9, h))
			: (.oklch(tone.l, tone.c, h), .oklch(0.33, tone.c * 1.15, h))
	}
}

/// Inter for everything and Nunito for titles, as in the app: shipped in the extension's bundle and
/// registered for this process only, so nothing is installed on the device.
enum BrambleFonts {
	/// The faces' PostScript names; the files are InterVariable.ttf and Nunito-wght.ttf.
	private static let body = "InterVariable"
	private static let heading = "Nunito-Regular"

	/// The named instance for a CSS weight, for APIs that take a font by name (SwiftUI's
	/// `Font.custom`, which keeps Dynamic Type). Each is a stop on the same variable face.
	static func name(weight: Int, heading: Bool = false) -> String {
		let stops = heading
			? [400: "Nunito-Regular", 500: "Nunito-Medium", 600: "Nunito-SemiBold", 700: "Nunito-Bold", 800: "Nunito-ExtraBold"]
			: [400: "InterVariable", 500: "InterVariable-Medium", 600: "InterVariable-SemiBold", 700: "InterVariable-Bold"]
		let nearest = stops.keys.min { abs($0 - weight) < abs($1 - weight) } ?? 400
		return stops[nearest] ?? (heading ? Self.heading : body)
	}

	/// The bundled files, by name, without their extension.
	static let files = ["InterVariable", "Nunito-wght"]

	/// Whether both faces loaded. Without them every font is the system's, which still works.
	static let ready: Bool = register(files.compactMap { Bundle.main.url(forResource: $0, withExtension: "ttf") })

	/// Register the faces at `urls` with this process; true if all of them (and some) loaded.
	static func register(_ urls: [URL]) -> Bool {
		guard urls.count == files.count else { return false }
		var ok = true
		for url in urls {
			var error: Unmanaged<CFError>?
			if !CTFontManagerRegisterFontsForURL(url as CFURL, .process, &error) {
				// Already registered in this process is not a failure.
				let code = error.map { CFErrorGetCode($0.takeRetainedValue()) } ?? 0
				if code != CTFontManagerError.alreadyRegistered.rawValue { ok = false }
			}
		}
		return ok
	}

	/// Set by AutofillThemeTests, which register the files from the checkout instead of a bundle.
	static var registeredForTests = false

	/// The variable weight axis ('wght'), set straight on the face so the weight is exact.
	private static let weightAxis = 0x7767_6874

	/// A face at `size` points and CSS `weight` (400 regular, 600 semibold, 700 bold), or the
	/// system's when the bundled ones didn't load.
	static func font(size: CGFloat, weight: Double = 400, heading: Bool = false) -> CTFont {
		guard ready || registeredForTests else { return systemFont(size: size, weight: weight) }
		let attributes: [CFString: Any] = [
			kCTFontNameAttribute: heading ? Self.heading : body,
			kCTFontVariationAttribute: [weightAxis: weight],
		]
		let descriptor = CTFontDescriptorCreateWithAttributes(attributes as CFDictionary)
		return CTFontCreateWithFontDescriptor(descriptor, size, nil)
	}

	private static func systemFont(size: CGFloat, weight: Double) -> CTFont {
		let base = CTFontCreateUIFontForLanguage(.system, size, nil)!
		// CoreText's weight trait runs -1...1; 400 is 0 and 700 is about 0.4, as the system's own.
		let trait = (weight - 400) / 750
		let traits: [CFString: Any] = [kCTFontWeightTrait: trait]
		let descriptor = CTFontDescriptorCreateCopyWithAttributes(
			CTFontCopyFontDescriptor(base), [kCTFontTraitsAttribute: traits] as CFDictionary)
		return CTFontCreateWithFontDescriptor(descriptor, size, nil)
	}
}
