package app.bramble.mobile

import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import okhttp3.CookieJar
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

/**
 * The relay socket for a relay at a Yggdrasil address, opened from here instead of the WebView.
 *
 * Some WebViews (CalyxOS, after Bromite) refuse `new WebSocket` to any IP literal from a page
 * whose own address is not one, so a relay reached by an address alone is out of the page's reach.
 * Text frames only: that is all the signalling client speaks. Events carry the handle `connect`
 * returned; see src/relay-socket.ts.
 */
@CapacitorPlugin(name = "NativeWebSocket")
class NativeWebSocketPlugin : Plugin() {
    // The signalling client pings on its own schedule, so OkHttp adds none.
    private val client = OkHttpClient.Builder()
        .cookieJar(CookieJar.NO_COOKIES)
        // A redirect would leave for a host YggdrasilCleartext never judged.
        .followRedirects(false)
        .followSslRedirects(false)
        .connectTimeout(20, TimeUnit.SECONDS)
        .build()

    private val sockets = ConcurrentHashMap<Int, WebSocket>()
    private val nextId = AtomicInteger(1)

    @PluginMethod
    fun connect(call: PluginCall) {
        val url = call.getString("url") ?: return call.reject("Missing url")
        val permitted = try {
            YggdrasilCleartext.clientFor(context, client, url)
        } catch (e: CleartextRefused) {
            return call.reject(e.message, e.code)
        }
        val request = try {
            Request.Builder().url(url).build()
        } catch (e: IllegalArgumentException) {
            return call.reject("Bad relay URL: ${e.message}")
        }
        val id = nextId.getAndIncrement()
        sockets[id] = permitted.newWebSocket(request, Listener(id))
        call.resolve(JSObject().put("id", id))
    }

    @PluginMethod
    fun send(call: PluginCall) {
        val id = call.getInt("id") ?: return call.reject("Missing id")
        val data = call.getString("data") ?: return call.reject("Missing data")
        val socket = sockets[id] ?: return call.reject("Socket closed")
        if (!socket.send(data)) return call.reject("Socket closed")
        call.resolve()
    }

    @PluginMethod
    fun close(call: PluginCall) {
        val id = call.getInt("id") ?: return call.reject("Missing id")
        sockets[id]?.let { if (!it.close(1000, null)) it.cancel() }
        call.resolve()
    }

    override fun handleOnDestroy() {
        for (socket in sockets.values) socket.cancel()
        sockets.clear()
    }

    private inner class Listener(private val id: Int) : WebSocketListener() {
        private fun emit(kind: String, extra: JSObject.() -> Unit = {}) =
            notifyListeners(kind, JSObject().put("id", id).apply(extra))

        override fun onOpen(webSocket: WebSocket, response: Response) = emit("open")

        override fun onMessage(webSocket: WebSocket, text: String) = emit("message") { put("data", text) }

        // Answer the relay's close so onClosed follows, as a browser does.
        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(code, null)
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            sockets.remove(id)
            emit("close") { put("code", code) }
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            sockets.remove(id)
            emit("error") { put("message", t.message ?: t.javaClass.simpleName) }
            emit("close") { put("code", 1006) }
        }
    }
}
