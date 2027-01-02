// The extensions' colours, tiles and fonts against the app's: run with `pnpm test:appex` in
// clients/desktop. The references are what Chromium paints for the theme's OKLCH values, and the
// tile indices are the app's entryIconIndex (packages/core/src/app/components/entry-icon.ts).
import CoreText
import Foundation

@main
struct AutofillThemeTests {
	static var failures = 0

	static func check(_ ok: Bool, _ what: String, line: Int = #line) {
		if !ok {
			failures += 1
			print("FAIL line \(line): \(what)")
		}
	}

	/// Within one step of 255 per channel, as a browser rounds.
	static func near(_ c: RGBA, _ ref: [Double], _ what: String, line: Int = #line) {
		let got = [c.r, c.g, c.b].map { ($0 * 255).rounded() }
		check(zip(got, ref).allSatisfy { abs($0 - $1) <= 1 }, "\(what): \(got) vs \(ref)", line: line)
	}

	static func over(_ top: RGBA, _ page: RGBA) -> RGBA {
		let mix = { (t: Double, p: Double) in t * top.a + p * (1 - top.a) }
		return RGBA(r: mix(top.r, page.r), g: mix(top.g, page.g), b: mix(top.b, page.b))
	}

	/// WCAG's contrast ratio.
	static func contrast(_ a: RGBA, _ b: RGBA) -> Double {
		let light = [a, b].map { c in
			let l = [c.r, c.g, c.b].map { $0 <= 0.04045 ? $0 / 12.92 : pow(($0 + 0.055) / 1.055, 2.4) }
			return 0.2126 * l[0] + 0.7152 * l[1] + 0.0722 * l[2] + 0.05
		}
		return light.max()! / light.min()!
	}

	static func main() {
		near(Palette.light.foreground, [20, 25, 31], "light foreground")
		near(Palette.light.muted, [98, 106, 116], "light muted text")
		near(Palette.light.fieldBorder, [127, 135, 146], "light field edge")
		near(Palette.dark.background, [25, 28, 32], "dark page")
		near(Palette.dark.card, [38, 42, 48], "dark card")
		near(Palette.dark.foreground, [243, 245, 248], "dark foreground")
		near(Palette.dark.muted, [169, 178, 189], "dark muted text")
		near(Tint.ink(dark: false), [128, 50, 64], "Old rose's ink on light")
		near(Tint.ink(dark: true), [240, 177, 183], "Old rose's pastel on dark")
		near(Tint.ink("chartreuse", dark: false), [128, 50, 64], "an unknown colour is Bramble's own")
		check(Tint.ink("sky", dark: false) != Tint.ink(dark: false), "a vault's colour tints")
		near(Tint.ink("mono", dark: false), [20, 25, 31], "black and white is the text colour on light")
		near(Tint.ink("mono", dark: true), [243, 245, 248], "and on dark")
		check(Tint.wash("mono", dark: true) == Palette.dark.fill, "and its rows are on the grey")

		// A vault's name and the quiet text read on its rows' tint, whichever colour it has.
		for dark in [false, true] {
			let page = dark ? Palette.dark.background : Palette.light.background
			for color in [nil, "berry", "leaf", "sky", "honey", "rust", "teal", "rose", "slate", "mono"] {
				let wash = over(Tint.wash(color, dark: dark), page)
				for (text, what) in [(Tint.ink(color, dark: dark), "name"), (Tint.quiet(dark: dark), "quiet text")] {
					let ratio = contrast(text, wash)
					check(ratio >= 4.5, "\(what) on \(color ?? "no colour"), dark \(dark): \(ratio)")
				}
			}
		}

		// The app's own picks for these names.
		let picks: [(String, Int)] = [
			("Example", 48), ("GitHub", 17), ("Proton Mail", 47), ("Steam", 38), ("🦊 Fox", 0),
			("Ünïcödé", 37), ("  Bank of Avalon ", 10),
		]
		for (name, index) in picks {
			check(EntryTile.index(name) == index, "\(name) gets tile \(index), not \(EntryTile.index(name))")
		}
		let fox = EntryTile.colors("🦊 Fox", dark: false)
		near(fox.fill, [250, 186, 196], "tile 0's colour")
		near(fox.ink, [88, 31, 45], "tile 0's letters")

		// The checked-in fonts load, by the names the code asks for, at the weight asked for.
		let fonts = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
			.appendingPathComponent("../../../../mobile/ios/App/AutoFillProbe/Fonts").standardized
		let urls = BrambleFonts.files.map { fonts.appendingPathComponent("\($0).ttf") }
		check(BrambleFonts.register(urls), "the bundled fonts register from \(fonts.path)")
		BrambleFonts.registeredForTests = true
		let body = BrambleFonts.font(size: 15, weight: 600)
		check(CTFontCopyFamilyName(body) as String == "Inter Variable", "body text is Inter")
		let wght = (CTFontCopyVariation(body) as? [Int: Double])?[0x7767_6874]
		check(wght == 600, "at the weight asked for, not its default: \(String(describing: wght))")
		let title = BrambleFonts.font(size: 20, weight: 700, heading: true)
		check(CTFontCopyFamilyName(title) as String == "Nunito", "titles are Nunito")

		// By name, as iOS asks for them: each weight is its own stop on the variable face.
		for (weight, heading, family) in [(400, false, "Inter Variable"), (600, false, "Inter Variable"), (700, true, "Nunito")] {
			let font = CTFontCreateWithName(BrambleFonts.name(weight: weight, heading: heading) as CFString, 17, nil)
			let got = (CTFontCopyVariation(font) as? [Int: Double])?[0x7767_6874] ?? 400
			check(CTFontCopyFamilyName(font) as String == family, "\(weight) by name is \(family)")
			check(Int(got) == weight, "\(family) by name at \(weight), not \(got)")
		}

		if failures > 0 {
			print("\(failures) check(s) failed")
			exit(1)
		}
		print("AutofillThemeTests: all passed")
	}
}
