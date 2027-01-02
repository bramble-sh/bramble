package app.bramble.mobile

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

// The autofill screens' colours and tiles against the app's. The references are what Chromium
// paints for the theme's OKLCH values (as AutofillThemeTests.swift uses), and the tile indices are
// the app's entryIconIndex (packages/core/src/app/components/entry-icon.ts).
class BrambleStyleTest {
    private fun near(argb: Int, ref: Int, what: String) {
        for (shift in listOf(16, 8, 0)) {
            val got = (argb shr shift) and 0xFF
            val want = (ref shr shift) and 0xFF
            assertTrue("$what: ${"%06X".format(argb and 0xFFFFFF)} vs ${"%06X".format(ref)}", kotlin.math.abs(got - want) <= 1)
        }
    }

    @Test fun picksTheAppsTileForEachName() {
        val picks = mapOf(
            "Example" to 48, "GitHub" to 17, "Proton Mail" to 47, "Steam" to 38,
            "🦊 Fox" to 0, "Ünïcödé" to 37, "  Bank of Avalon " to 10,
        )
        for ((name, index) in picks) assertEquals(name, index, EntryTile.index(name))
    }

    @Test fun drawsTheTileAsTheAppDoes() {
        val (fill, ink) = EntryTile.colors("🦊 Fox", dark = false)
        near(fill, 0xFABAC4, "tile 0's colour")
        near(ink, 0x581F2D, "tile 0's letters")
    }

    @Test fun convertsOklchAsABrowserDoes() {
        near(Oklch.argb(0.21, 0.0144, 255.0), 0x14191F, "light foreground")
        near(Oklch.argb(0.225, 0.0096, 255.0), 0x191C20, "dark page")
        near(Oklch.argb(0.43, 0.075 * 1.45, 12.0), 0x803240, "Old rose's ink")
    }

    /** The colour resources are the app's tokens, converted. */
    @Test fun colourResourcesAreTheAppsTokens() {
        fun colors(path: String): Map<String, Int> =
            Regex("""<color name="bramble_af_(\w+)">#([0-9A-F]{6,8})</color>""")
                .findAll(File(path).readText())
                .associate { it.groupValues[1] to it.groupValues[2].takeLast(6).toInt(16) }
        val light = colors("src/main/res/values/autofill.xml")
        val dark = colors("src/main/res/values-night/autofill.xml")
        near(light.getValue("foreground"), Oklch.argb(0.21, 0.0144, 255.0), "light foreground")
        near(light.getValue("muted"), Oklch.argb(0.52, 0.0192, 255.0), "light muted")
        near(light.getValue("field_border"), Oklch.argb(0.62, 0.0192, 255.0), "light field edge")
        near(dark.getValue("background"), Oklch.argb(0.225, 0.0096, 255.0), "dark page")
        near(dark.getValue("card"), Oklch.argb(0.285, 0.012, 255.0), "dark card")
        near(dark.getValue("muted"), Oklch.argb(0.76, 0.0192, 255.0), "dark muted")
        near(dark.getValue("ink"), Oklch.argb(0.82, 0.075, 12.0), "Old rose on dark")
        assertEquals("every light colour has a dark one", light.keys, dark.keys)
    }

    /** The browser's menu draws the same letters for the same names (dropdown-item.test.ts). */
    @Test fun initialsAsTheBrowserMenuDrawsThem() {
        assertEquals("GW", initials("GitHub (work)"))
        assertEquals("EW", initials("Example (work)"))
        assertEquals("JD", initials("@jdoe"))
        assertEquals("CM", initials("Christopher Alexander Montgomery III"))
        assertEquals("GI", initials("GitHub"))
        assertEquals("\uD83E\uDD8AF", initials("\uD83E\uDD8A Fox"))
    }

    /** A vault's colour tints as the app's theme does; anything else is Bramble's own. */
    @Test fun tintsInTheVaultsColour() {
        near(Tint.ink(null, dark = false), 0x803240, "Old rose's ink")
        near(Tint.ink(null, dark = true), 0xF0B1B7, "Old rose's pastel")
        assertEquals("an unknown colour", Tint.ink(null, false), Tint.ink("chartreuse", false))
        assertTrue("sky tints", Tint.ink("sky", false) != Tint.ink(null, false))
        near(Tint.ink("sky", dark = true), Oklch.argb(0.85, 0.065, 235.0), "Sky's pastel")
        near(Tint.ink("mono", dark = false), 0x14191F, "black and white: the light text colour")
        near(Tint.ink("mono", dark = true), 0xF3F5F8, "black and white: the dark text colour")
    }

    /** A vault's name and the quiet text read on its rows' tint, whichever colour it has. */
    @Test fun textReadsOnAVaultsRows() {
        fun channels(argb: Int) = listOf(16, 8, 0).map { ((argb shr it) and 0xFF) / 255.0 }
        fun luminance(c: List<Double>) =
            c.map { if (it <= 0.04045) it / 12.92 else Math.pow((it + 0.055) / 1.055, 2.4) }
                .let { 0.2126 * it[0] + 0.7152 * it[1] + 0.0722 * it[2] }
        for (dark in listOf(false, true)) {
            val page = channels(if (dark) 0x191C20 else 0xFFFFFF)
            for (color in listOf(null, "mono", "berry", "leaf", "sky", "honey", "rust", "teal", "rose", "slate")) {
                val wash = Tint.wash(color, dark)
                val alpha = (wash ushr 24) / 255.0
                val under = luminance(channels(wash).zip(page) { over, base -> over * alpha + base * (1 - alpha) })
                for ((what, ink) in listOf("name" to Tint.ink(color, dark), "quiet text" to Tint.quiet(dark))) {
                    val text = luminance(channels(ink))
                    val ratio = (maxOf(text, under) + 0.05) / (minOf(text, under) + 0.05)
                    assertTrue("$what on $color, dark=$dark: $ratio", ratio >= 4.5)
                }
            }
        }
    }
}
