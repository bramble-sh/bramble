package app.bramble.mobile

import android.content.Context
import android.graphics.Typeface
import android.os.Build
import kotlin.math.cos
import kotlin.math.pow
import kotlin.math.roundToInt
import kotlin.math.sin

// Bramble's look in the autofill screens, as the app draws it (packages/core/src/styles/theme.css)
// and as the iOS and macOS extensions draw it (AutofillTheme.swift): its typefaces, and the soft
// tile each entry gets from its name. The colours themselves are resources (values/autofill.xml).

/** Inter for everything and Nunito for titles, from the APK's assets (the SIL OFL beside them). */
internal object BrambleType {
    private val cache = HashMap<String, Typeface>()

    /** Inter at a CSS weight (400 regular, 600 semibold, 700 bold). */
    fun body(context: Context, weight: Int = 400): Typeface = load(context, "fonts/InterVariable.ttf", weight)

    /** Nunito, bold, for a title. */
    fun heading(context: Context): Typeface = load(context, "fonts/Nunito-wght.ttf", 700)

    // The weight goes straight onto the variable face's axis, so it is exact. Android 7 can't set
    // one, nor read the face's variations, so there it is the system's own, regular or bold.
    private fun load(context: Context, path: String, weight: Int): Typeface {
        val key = "$path:$weight"
        cache[key]?.let { return it }
        val face = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try {
                Typeface.Builder(context.assets, path).setFontVariationSettings("'wght' $weight").build()
            } catch (e: Exception) {
                null
            }
        } else null
        return (face ?: Typeface.create(Typeface.SANS_SERIF, if (weight >= 600) Typeface.BOLD else Typeface.NORMAL))
            .also { cache[key] = it }
    }
}

/** An entry's tile: one of 64 soft colours (16 hues, four tones) picked by a hash of its name,
 * exactly as the app's list (packages/core/src/app/components/entry-icon.ts) picks it, so a login
 * looks the same in the app, in the browser's menu and here. */
internal object EntryTile {
    private val tones = listOf(0.85 to 0.075, 0.79 to 0.105, 0.89 to 0.05, 0.74 to 0.085)

    /** FNV-1a over the name's code points, folded, as entry-icon.ts's `hash`. */
    fun index(name: String): Int {
        var x = 2166136261L.toInt()
        val folded = name.trim().lowercase()
        var i = 0
        while (i < folded.length) {
            val cp = folded.codePointAt(i)
            x = (x xor cp) * 16777619
            i += Character.charCount(cp)
        }
        return ((x xor (x ushr 13)).toLong() and 0xFFFFFFFFL).rem(64).toInt()
    }

    /** The tile and its letters as ARGB, as theme.css's `.entry-icon` draws them in each scheme. */
    fun colors(name: String, dark: Boolean): Pair<Int, Int> {
        val i = index(name)
        val (l, c) = tones[i / 16]
        val h = (i % 16 * 22.5 + 8).roundToInt().toDouble()
        return if (dark) Oklch.argb(0.39, c * 0.8, h) to Oklch.argb(0.91, c * 0.9, h)
        else Oklch.argb(l, c, h) to Oklch.argb(0.33, c * 1.15, h)
    }
}

/** The tint: a vault's colour as a pastel, for words that act and behind its rows. The same table as the
 * app's theme.css (`[data-tint]`) and AutofillTheme.swift's `Tint`. */
internal object Tint {
    private val pastels = mapOf(
        "berry" to Triple(0.78, 0.07, 325.0), "leaf" to Triple(0.82, 0.09, 135.0),
        "sky" to Triple(0.85, 0.065, 235.0), "honey" to Triple(0.85, 0.12, 85.0),
        "rust" to Triple(0.83, 0.12, 50.0), "teal" to Triple(0.87, 0.07, 180.0),
        "rose" to Triple(0.82, 0.11, 350.0), "slate" to Triple(0.82, 0.035, 240.0),
    )
    // Bramble's own, for a vault with no colour (or one this build doesn't know).
    private val oldRose = Triple(0.82, 0.075, 12.0)

    /** A deep shade on light (the pastel is too pale to read on white), the pastel itself on dark.
     * Black and white ("mono") is the text colour itself, theme.css's --foreground. */
    fun ink(color: String?, dark: Boolean): Int {
        if (color == "mono") {
            return if (dark) Oklch.argb(0.97, 0.0048, 255.0) else Oklch.argb(0.21, 0.0144, 255.0)
        }
        val (l, c, h) = pastels[color] ?: oldRose
        return if (dark) Oklch.argb(l, c, h) else Oklch.argb(0.43, c * 1.45, h)
    }

    /** What a vault's rows sit on where several vaults are listed: see-through, over the page. Black
     * and white gets a grey, a field's fill. */
    fun wash(color: String?, dark: Boolean): Int {
        if (color == "mono") return if (dark) 0x33959FAE else 0x21687380
        val (l, c, h) = pastels[color] ?: oldRose
        val alpha = ((if (dark) 0.14 else 0.34) * 255).roundToInt()
        return (Oklch.argb(l, c, h) and 0xFFFFFF) or (alpha shl 24)
    }

    /** The quiet text on a wash, where the page's own is too pale: the browser menu's mix, two parts
     * the text's colour to three of the muted one. */
    fun quiet(dark: Boolean): Int = if (dark) Oklch.argb(0.844, 0.01344, 255.0) else Oklch.argb(0.396, 0.01728, 255.0)
}

/** OKLCH to sRGB, as CSS Color 4 converts it (and AutofillTheme.swift's RGBA.oklch). */
internal object Oklch {
    fun argb(l: Double, c: Double, h: Double): Int {
        val hue = Math.toRadians(h)
        val a = c * cos(hue)
        val b = c * sin(hue)
        val l1 = l + 0.3963377774 * a + 0.2158037573 * b
        val m1 = l - 0.1055613458 * a - 0.0638541728 * b
        val s1 = l - 0.0894841775 * a - 1.2914855480 * b
        val lc = l1 * l1 * l1
        val mc = m1 * m1 * m1
        val sc = s1 * s1 * s1
        val r = 4.0767416621 * lc - 3.3077115913 * mc + 0.2309699292 * sc
        val g = -1.2684380046 * lc + 2.6097574011 * mc - 0.3413193965 * sc
        val bl = -0.0041960863 * lc - 0.7034186147 * mc + 1.7076147010 * sc
        fun encode(x: Double): Int {
            val v = if (x <= 0.0031308) 12.92 * x else 1.055 * x.pow(1 / 2.4) - 0.055
            return (v.coerceIn(0.0, 1.0) * 255).roundToInt()
        }
        return (0xFF shl 24) or (encode(r) shl 16) or (encode(g) shl 8) or encode(bl)
    }
}
