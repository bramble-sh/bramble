package app.bramble.mobile

import org.json.JSONArray
import org.json.JSONObject
import java.io.File

// Cases other apps' tests run too, read from the repository (app/build.gradle lists them as inputs).
object Vectors {
    fun load(path: String) = JSONObject(File("../../../../$path").readText())

    /** What Android should give for a case: its own entry under `except` where it has one. */
    fun expected(case: JSONObject, name: String): Any? {
        val except = case.optJSONObject("except")
        val want = if (except?.has("android") == true) except.opt("android") else case.opt(name)
        return want.takeIf { it != JSONObject.NULL }
    }
}

fun JSONArray.objects(): List<JSONObject> = (0 until length()).map { getJSONObject(it) }
