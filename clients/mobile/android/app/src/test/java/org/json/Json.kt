package org.json

/**
 * Stands in for Android's org.json in host-JVM tests, where the real one throws "not mocked". Only
 * what the tests and the code they run call; a wrong type throws instead of being coerced.
 */
class JSONObject() {
    internal val values = LinkedHashMap<String, Any>()

    constructor(json: String) : this() {
        values.putAll((Parser(json).document() as JSONObject).values)
    }

    // As Android does: null removes the name.
    fun put(name: String, value: Any?): JSONObject = apply {
        if (value == null) values.remove(name) else values[name] = value
    }

    fun put(name: String, value: Boolean): JSONObject = put(name, value as Any)

    fun put(name: String, value: Int): JSONObject = put(name, value as Any)

    fun opt(name: String): Any? = values[name]

    fun has(name: String): Boolean = name in values

    fun keys(): Iterator<String> = values.keys.iterator()

    fun optJSONObject(name: String): JSONObject? = values[name] as? JSONObject

    fun optJSONArray(name: String): JSONArray? = values[name] as? JSONArray

    fun getJSONObject(name: String): JSONObject = values.getValue(name) as JSONObject

    fun getJSONArray(name: String): JSONArray = values.getValue(name) as JSONArray

    fun getString(name: String): String = values.getValue(name) as String

    fun getLong(name: String): Long = values.getValue(name) as Long

    override fun toString(): String = write(this)

    companion object {
        @JvmField
        val NULL: Any = object {
            override fun toString() = "null"
        }
    }
}

class JSONArray() {
    internal val values = ArrayList<Any>()

    constructor(from: Collection<*>) : this() {
        from.forEach { values.add(it!!) }
    }

    fun length(): Int = values.size

    fun opt(i: Int): Any? = values.getOrNull(i)

    fun optJSONObject(i: Int): JSONObject? = opt(i) as? JSONObject

    fun getJSONObject(i: Int): JSONObject = values[i] as JSONObject

    fun getString(i: Int): String = values[i] as String

    override fun toString(): String = write(this)
}

private fun write(v: Any): String = when (v) {
    is JSONObject -> v.values.entries.joinToString(",", "{", "}") { (name, value) -> "${write(name)}:${write(value)}" }
    is JSONArray -> v.values.joinToString(",", "[", "]") { write(it) }
    is String -> v.map { c ->
        when {
            // Android escapes the slash too.
            c == '"' || c == '\\' || c == '/' -> "\\$c"
            c < ' ' -> "\\u%04x".format(c.code)
            else -> c.toString()
        }
    }.joinToString("", "\"", "\"")
    JSONObject.NULL, is Boolean, is Int, is Long -> v.toString()
    else -> throw IllegalArgumentException("can't write $v")
}

private class Parser(private val text: String) {
    private var at = 0

    fun document(): Any = value().also {
        space()
        require(at == text.length) { "trailing text at $at" }
    }

    private fun value(): Any {
        space()
        return when (text[at]) {
            '{' -> JSONObject().also { o ->
                items('{', '}') {
                    space()
                    val name = string()
                    expect(':')
                    o.values[name] = value()
                }
            }
            '[' -> JSONArray().also { a -> items('[', ']') { a.values.add(value()) } }
            '"' -> string()
            else -> {
                val word = text.substring(at).takeWhile { it.isLetterOrDigit() || it in "+-." }
                at += word.length
                when (word) {
                    "true" -> true
                    "false" -> false
                    "null" -> JSONObject.NULL
                    else -> word.toLong()
                }
            }
        }
    }

    private fun items(open: Char, close: Char, item: () -> Unit) {
        expect(open)
        if (skip(close)) return
        do item() while (skip(','))
        expect(close)
    }

    private fun string(): String {
        expect('"')
        val out = StringBuilder()
        while (true) {
            val c = text[at++]
            if (c == '"') return out.toString()
            if (c != '\\') {
                out.append(c)
                continue
            }
            when (val e = text[at++]) {
                'n' -> out.append('\n')
                't' -> out.append('\t')
                'r' -> out.append('\r')
                'b' -> out.append('\b')
                'f' -> out.append('\u000c')
                'u' -> {
                    out.append(text.substring(at, at + 4).toInt(16).toChar())
                    at += 4
                }
                else -> out.append(e)
            }
        }
    }

    private fun space() {
        while (at < text.length && text[at].isWhitespace()) at++
    }

    private fun skip(c: Char): Boolean {
        space()
        return (at < text.length && text[at] == c).also { if (it) at++ }
    }

    private fun expect(c: Char) = require(skip(c)) { "expected $c at $at" }
}
