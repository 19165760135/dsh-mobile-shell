/**
 * PhoneBridge.kt -- the loopback HTTP bridge that exposes Android capabilities to DSH plugins.
 * One handler per route, a bounded worker pool, and a Shizuku-backed tier for shell-uid operations.
 */
package dsh.mobile

import android.content.Context
import android.os.Build
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.io.OutputStream
import java.net.InetAddress
import java.net.HttpURLConnection
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.net.URLDecoder

/**
 * PhoneBridge -- the shell's half of the phone-tools contract.
 *
 * Why a loopback HTTP server: the tools live in a Node plugin, and the privileged tier is a Java binder, so Node
 * cannot reach Shizuku at all. The shell therefore owns the tier decision and answers four small endpoints; the
 * plugin is a thin, bounded client of them (@local/dsh-phone-tools, whose README-style contract this mirrors):
 *
 *   GET  /phone/status                      -> { tier, android, shizuku, bridge }
 *   GET  /phone/notifications?limit=N        -> { tier, count, items: [{ pkg, title, text }] }
 *   GET  /phone/read?path=...&maxBytes=N     -> { tier, path, bytes, text, truncated }
 *   POST /phone/screencap                    -> { tier, path, bytes }
 *
 * Every response carries `tier` ("shizuku" or "ordinary"), so a caller can always tell which layer answered.
 * The ordinary tier is real, not a stub: it reads what the app itself may read and says plainly what it cannot,
 * pointing at the privileged tier or the setting that would unlock it. Nothing here throws out of the loop --
 * the shell must never die because a tool asked for something the phone refused (NOTES rule 5).
 *
 * The port is chosen by the OS (0), then handed to the Node host through DSH_PHONE_BRIDGE, so two phone
 * processes can never fight over a fixed port.
 */
class PhoneBridge(
    private val ctx: Context,
    private val prefix: File,
    private val shizuku: ShizukuBridge,
    /** Restart the embedded DSH host. Wired to MainActivity, which owns that process. */
    private val onRestartHost: (() -> String)? = null,
    /** Ask the user for Shizuku authorization. A user-only action: it exists here because the settings page is a
     *  user surface, and deliberately has no agent tool. */
    private val onRequestShizuku: (() -> String)? = null,
) {

    companion object {
        const val TAG = "dsh-shell"
        const val SHOT_DIR = "/sdcard/Download"
        const val MAX_READ = 1048576
        const val DEFAULT_READ = 65536
        /** Preferred port, so the settings page can find the bridge without being told. Falls back to an
         *  OS-chosen port if it is taken; the chosen one is always logged. */
        const val PREFERRED_PORT = 8798
    }

    private var server: ServerSocket? = null
    private var thread: Thread? = null
    /** Handlers run here, never on the accept thread (see start(): one slow handler used to block every request). */
    private val workers = java.util.concurrent.Executors.newFixedThreadPool(4) { r ->
        Thread(r, "phone-bridge-worker").also { it.isDaemon = true }
    }

    @Volatile
    var port: Int = -1
        private set

    private val tierFile: File get() = File(prefix, "tier.json")

    /** Start listening on 127.0.0.1, preferring a known port. Returns the port, or -1 when it could not start. */
    fun start(): Int {
        // Retry the preferred port for a few seconds before falling back to an ephemeral one. Measured on the K80:
        // a host restart can race the previous bridge's listener (its accepted sockets are still draining), so the
        // very next bind sees 8798 busy and the shell silently moves to 33985 -- every fixed forward then goes stale.
        val attempts = (0 until 8).map { PREFERRED_PORT } + 0
        for ((index, candidate) in attempts.withIndex()) {
            try {
                // SO_REUSEADDR before bind: after a host restart the previous bridge can still be in TIME_WAIT,
                // and without this the new bridge silently falls back to a random port (measured 8798 -> 35625),
                // which makes the settings page's injected port stale until the next navigation.
                val s = ServerSocket()
                s.reuseAddress = true
                s.bind(java.net.InetSocketAddress(InetAddress.getByName("127.0.0.1"), candidate), 16)
                server = s
                port = s.localPort
                thread = Thread {
                    while (!s.isClosed) {
                        try {
                            val client = s.accept()
                            // Each connection on its own worker. Measured defect this fixes: the loop used to call
                            // handle() inline, so ONE slow handler blocked every later request -- a single read that
                            // waited on a Shizuku call made /phone/status time out afterwards, which looked like the
                            // whole bridge had died. Four workers are plenty for a loopback bridge with ten routes,
                            // and a bounded pool means a flood cannot spawn threads without limit.
                            workers.execute {
                                try {
                                    handle(client)
                                } catch (e: Throwable) {
                                    Log.i(TAG, "phone bridge handler failed: " + e.message)
                                }
                            }
                        } catch (e: Throwable) {
                            if (!s.isClosed) Log.i(TAG, "phone bridge accept failed: " + e.message)
                        }
                    }
                }.also { it.isDaemon = true; it.start() }
                Log.i(TAG, "phone bridge listening on http://127.0.0.1:" + port + " (requested " + candidate + ")")
                return port
            } catch (e: Throwable) {
                Log.i(TAG, "phone bridge could not bind port " + candidate + " (attempt " + (index + 1) + "): " + e.message)
                if (candidate == PREFERRED_PORT) runCatching { Thread.sleep(400) }
            }
        }
        Log.i(TAG, "phone bridge could not start at all")
        return -1
    }

    fun stop() {
        try { server?.close() } catch (e: Throwable) { }
        server = null
        port = -1
        // Workers are daemons, but a restart should not leave a pool per instance behind.
        try { workers.shutdownNow() } catch (e: Throwable) { }
    }

    /* ------------------------------------------------------------------ request handling */

    private fun handle(client: Socket) {
        client.use { c ->
            c.soTimeout = 20000
            // ONE reader for the request line, the headers and (for the module upload) the body. Writing this
            // taught it the hard way: a second BufferedReader over the same socket can miss bytes the first one
            // already buffered, so line, headers and body must share a reader.
            val reader = BufferedReader(InputStreamReader(c.getInputStream(), Charsets.ISO_8859_1))
            val line = reader.readLine() ?: return
            var contentLength = 0
            while (true) {
                val h = reader.readLine() ?: break
                if (h.isEmpty()) break
                if (h.lowercase().startsWith("content-length:")) contentLength = h.substringAfter(':').trim().toIntOrNull() ?: 0
            }
            val parts = line.split(' ')
            val method = parts.getOrElse(0) { "" }
            val target = parts.getOrElse(1) { "/" }
            val path = target.substringBefore('?')
            val query = target.substringAfter('?', "")
            val out = c.getOutputStream()
            try {
                val body = when {
                    path == "/phone/status" -> status()
                    path == "/phone/notifications" -> notifications(qInt(query, "limit", 10, 1, 50))
                    path == "/phone/read" -> read(qStr(query, "path") ?: "", qInt(query, "maxBytes", DEFAULT_READ, 1, MAX_READ))
                    path == "/phone/screencap" -> screencap()
                    // Read-only on purpose. The ordinary tier can answer this too: an accessibility service is granted
                    // by the user in system settings and does not need Shizuku, so there is no privileged/oridinary
                    // split here -- only "the user turned it on" or "the user did not".
                    path == "/phone/a11y" -> {
                        val maxNodes = qInt(query, "maxNodes", 400, 20, 2000)
                        val maxDepth = qInt(query, "maxDepth", 24, 2, 60)
                        val body = A11ySnapshot.tree(maxNodes, maxDepth)
                        if (!A11ySnapshot.enabled(ctx)) {
                            body.put("enabled", false)
                            body.put("error", "the read-only accessibility service is not enabled; turn it on in Settings > Accessibility for this app")
                            body.put("hint", "it reads the screen tree; it declares no gesture capability, so it cannot tap or swipe")
                        }
                        body.put("tier", tier())
                    }
                    path == "/phone/module" -> module(reader, contentLength)
                    path == "/phone/modules" -> modules()
                    path == "/phone/trace" -> trace(reader, contentLength, method, query)
                    path == "/phone/settings" -> settings(reader, contentLength, method)
                    path == "/phone/model-test" -> modelTest(reader, contentLength)
                    path == "/phone/pipeline" -> pipelineRead()
                    path == "/phone/pipeline/run" -> pipelineRun(reader, contentLength)
                    path == "/phone/restart-node" -> JSONObject()
                        .put("tier", tier())
                        .put("result", onRestartHost?.invoke() ?: "this build has no restart hook")
                    path == "/phone/shizuku" -> JSONObject()
                        .put("tier", tier())
                        .put("result", onRequestShizuku?.invoke() ?: "this build has no shizuku hook")
                    else -> JSONObject().put("error", "no such phone endpoint: " + path)
                }
                respond(out, 200, body)
            } catch (e: Throwable) {
                // A tool asked for something that failed. Say so; do not die.
                respond(out, 200, JSONObject().put("error", e.message ?: e.toString()).put("tier", tier()))
            }
        }
    }

    /**
     * Request bodies are read through an ISO-8859-1 reader, so one char is exactly one byte; decode the accumulated
     * bytes as UTF-8 afterwards. Measured bug: a settings POST containing Chinese pipeline titles made the byte
     * `Content-Length` larger than the number of chars read, so the handler waited for bytes that never came until
     * the 20 s socket timeout answered `{"error":"Read timed out"}`.
     */
    private fun bodyString(buf: CharArray, read: Int): String =
        String(buf, 0, read).toByteArray(Charsets.ISO_8859_1).toString(Charsets.UTF_8)

    private fun module(reader: BufferedReader, contentLength: Int): JSONObject {
        if (contentLength <= 0) throw IllegalArgumentException("Content-Length is required")
        if (contentLength > 262144) throw IllegalArgumentException("module body too large: " + contentLength + " bytes (limit 262144)")
        val buf = CharArray(contentLength)
        var read = 0
        while (read < contentLength) {
            val n = reader.read(buf, read, contentLength - read)
            if (n <= 0) break
            read += n
        }
        val req = JSONObject(bodyString(buf, read))
        val name = req.optString("name")
        if (name.isEmpty() || !name.contains("/") || name.contains("..")) {
            throw IllegalArgumentException("name must look like a package, for example @local/dsh-probe")
        }
        val files = req.optJSONObject("files") ?: JSONObject()
        val root = File(prefix, "dsh-modules")            // prefix is files/usr
        val dest = File(root, name)
        dest.mkdirs()
        var wrote = 0
        val names = files.keys()
        while (names.hasNext()) {
            val rel = names.next()
            if (rel.contains("..") || rel.startsWith("/")) throw IllegalArgumentException("unsafe path in files: " + rel)
            val f = File(dest, rel)
            f.parentFile?.mkdirs()
            f.writeText(files.getString(rel))              // Kotlin writeText: UTF-8, no BOM
            wrote += 1
        }
        Log.i(TAG, "module uploaded: " + name + " (" + wrote + " files) -> " + dest.absolutePath)
        val o = JSONObject()
        o.put("ok", true)
        o.put("name", name)
        o.put("wrote", wrote)
        o.put("dir", dest.absolutePath)
        o.put("next", "restart the app: the next host start merges dsh-modules into the profile")
        return o
    }

    /** What is currently in the overlay -- so a caller can see the state without shell access. */
    private fun modules(): JSONObject {
        val o = JSONObject()
        val root = File(prefix, "dsh-modules")
        val arr = JSONArray()
        if (root.isDirectory) {
            // Measured defect this fixes: the writer puts the package name's slash into the path, so a scoped module
            // lands at dsh-modules/@local/<pkg>. The first version of this listing looked only at immediate children,
            // so it reported a single entry called "@local" whose name was "?" -- a pushed module was unrecognisable,
            // and the hot-update verify step therefore could never confirm anything. Enumerate PACKAGES instead: a
            // directory holding its own manifest is one, and a scope directory (@... without a manifest) contributes
            // each of its children.
            fun addPackage(dir: File, fallbackName: String) {
                val manifest = File(dir, "package.json")
                val declared = if (manifest.exists()) {
                    try { JSONObject(manifest.readText()).optString("name") } catch (e: Throwable) { "" }
                } else ""
                arr.put(JSONObject()
                    .put("dir", dir.absolutePath.substring(root.absolutePath.length + 1))
                    .put("name", if (declared.isNotEmpty()) declared else fallbackName)
                    .put("manifest", manifest.exists())
                    .put("files", dir.walkTopDown().count { it.isFile }))
            }
            for (d in root.listFiles().orEmpty()) {
                if (!d.isDirectory) continue
                if (File(d, "package.json").exists() || !d.name.startsWith("@")) {
                    addPackage(d, d.name)
                } else {
                    for (child in d.listFiles().orEmpty()) if (child.isDirectory) addPackage(child, d.name + "/" + child.name)
                }
            }
        }
        o.put("dir", root.absolutePath)
        o.put("count", arr.length())
        o.put("modules", arr)
        return o
    }

    /** The shell's own settings file, written by the settings page: role -> model assignments for the
     *  model-division block, and room for whatever else the page needs to keep. Written with Kotlin's writeText
     *  (UTF-8, no BOM) because DSH's strict JSON reader rejects a BOM, as measured when a PowerShell-written
     *  profile failed to load. */
    private fun settings(reader: BufferedReader, contentLength: Int, method: String): JSONObject {
        val f = File(prefix, "mobile-settings.json")
        val current = try { if (f.exists()) JSONObject(f.readText()) else JSONObject() } catch (e: Throwable) { JSONObject() }
        if (method == "POST") {
            if (contentLength <= 0) throw IllegalArgumentException("Content-Length is required")
            if (contentLength > 262144) throw IllegalArgumentException("settings body too large: " + contentLength)
            val buf = CharArray(contentLength)
            var read = 0
            while (read < contentLength) {
                val n = reader.read(buf, read, contentLength - read)
                if (n <= 0) break
                read += n
            }
            val incoming = JSONObject(bodyString(buf, read))
            val merged = JSONObject(current.toString())
            val keys = incoming.keys()
            while (keys.hasNext()) {
                val k = keys.next()
                merged.put(k, incoming.get(k))
            }
            f.parentFile?.mkdirs()
            f.writeText(merged.toString(2))
            Log.i(TAG, "settings written: " + f.absolutePath + " (" + merged.length() + " keys)")
            return JSONObject().put("ok", true).put("path", f.absolutePath).also { o ->
                val ks = merged.keys()
                while (ks.hasNext()) { val k = ks.next(); o.put(k, merged.get(k)) }
            }
        }
        val o = JSONObject().put("path", f.absolutePath).put("exists", f.exists())
        val ks = current.keys()
        while (ks.hasNext()) { val k = ks.next(); o.put(k, current.get(k)) }
        return o
    }

    /**
     * One fixed admission probe for a candidate model. The answer decides whether a pipeline node may use it:
     * native tool call, XML-style tool text, or plain text. The main conversation model never makes this call,
     * and the key is never written to a log -- only used for this request.
     */
    private fun modelTest(reader: BufferedReader, contentLength: Int): JSONObject {
        if (contentLength <= 0) throw IllegalArgumentException("Content-Length is required")
        if (contentLength > 16384) throw IllegalArgumentException("model-test body too large: " + contentLength)
        val buf = CharArray(contentLength)
        var read = 0
        while (read < contentLength) {
            val n = reader.read(buf, read, contentLength - read)
            if (n <= 0) break
            read += n
        }
        val req = JSONObject(bodyString(buf, read))
        val base = req.optString("baseUrl").trim().trimEnd('/')
        val model = req.optString("model").trim()
        if (base.isEmpty() || model.isEmpty()) {
            return JSONObject().put("ok", false).put("error", "baseUrl and model are required")
        }
        val key = req.optString("apiKey").ifEmpty {
            val ref = req.optString("keyRef")
            if (ref.isEmpty()) "" else (System.getenv(ref) ?: "")
        }
        val tools = JSONArray().put(JSONObject()
            .put("type", "function")
            .put("function", JSONObject()
                .put("name", "get_time")
                .put("description", "Return the current time")
                .put("parameters", JSONObject().put("type", "object").put("properties", JSONObject()).put("required", JSONArray()))))
        val messages = JSONArray().put(JSONObject()
            .put("role", "user")
            .put("content", "Call the get_time tool. Do not answer in prose."))
        val payload = JSONObject()
            .put("model", model)
            .put("messages", messages)
            .put("tools", tools)
            .put("tool_choice", "auto")
            .put("temperature", 0)
            .put("max_tokens", 300)
        val url = if (base.endsWith("/chat/completions")) base else base + "/chat/completions"
        val started = System.currentTimeMillis()
        val conn = (URL(url).openConnection() as HttpURLConnection)
        conn.requestMethod = "POST"
        conn.connectTimeout = 20000
        conn.readTimeout = 20000
        conn.doOutput = true
        conn.setRequestProperty("Content-Type", "application/json")
        if (key.isNotEmpty()) conn.setRequestProperty("Authorization", "Bearer " + key)
        conn.outputStream.use { it.write(payload.toString().toByteArray(Charsets.UTF_8)) }
        val code = conn.responseCode
        val stream = if (code in 200..299) conn.inputStream else conn.errorStream
        val text = stream?.bufferedReader()?.readText() ?: ""
        val elapsed = System.currentTimeMillis() - started
        val o = JSONObject()
            .put("ok", code in 200..299)
            .put("httpStatus", code)
            .put("latencyMs", elapsed)
            .put("model", model)
            .put("nativeTools", false)
            .put("xmlTools", false)
            .put("textOnly", false)
        if (code !in 200..299) return o.put("error", text.take(300))
        val json = JSONObject(text)
        val msg = json.optJSONArray("choices")?.optJSONObject(0)?.optJSONObject("message")
        val content = msg?.optString("content") ?: ""
        val calls = msg?.optJSONArray("tool_calls")
        var native = false
        if (calls != null) {
            for (i in 0 until calls.length()) {
                val fn = calls.optJSONObject(i)?.optJSONObject("function")?.optString("name") ?: ""
                if (fn == "get_time") native = true
            }
        }
        val xml = !native && (content.contains("<tool_call") || content.contains("<function="))
        return o
            .put("nativeTools", native)
            .put("xmlTools", xml)
            .put("textOnly", !native && !xml)
            .put("sample", content.take(300))
    }

    /** Read back the configured pipeline (nodes array, including user-created children). */
    private fun pipelineRead(): JSONObject {
        val f = File(prefix, "mobile-settings.json")
        val doc = try { if (f.exists()) JSONObject(f.readText()) else JSONObject() } catch (e: Throwable) { JSONObject() }
        val p = doc.optJSONObject("pipeline") ?: JSONObject()
        return JSONObject().put("ok", true).put("pipeline", p)
    }

    /**
     * Run the user-confirmed pipeline: nodes in array order, each one a separate model call.
     *
     * Refusal is the feature, not an edge case: an enabled node that is unconfirmed, has no selected candidate, or
     * whose admission probe failed blocks the whole run with the node named. Nothing silently falls back to the
     * conversation model.
     */
    private fun pipelineRun(reader: BufferedReader, contentLength: Int): JSONObject {
        if (contentLength <= 0) throw IllegalArgumentException("Content-Length is required")
        if (contentLength > 32768) throw IllegalArgumentException("pipeline body too large: " + contentLength)
        val buf = CharArray(contentLength)
        var read = 0
        while (read < contentLength) {
            val n = reader.read(buf, read, contentLength - read)
            if (n <= 0) break
            read += n
        }
        val req = JSONObject(bodyString(buf, read))
        val goal = req.optString("goal").trim()
        if (goal.isEmpty()) return JSONObject().put("ok", false).put("error", "goal is required")
        val doc = try { JSONObject(File(prefix, "mobile-settings.json").readText()) } catch (e: Throwable) { JSONObject() }
        val nodes = doc.optJSONObject("pipeline")?.optJSONArray("nodes")
            ?: return JSONObject().put("ok", false).put("error", "no pipeline nodes configured")
        // Validate everything before spending a single model call.
        val runnable = JSONArray()
        for (i in 0 until nodes.length()) {
            val n = nodes.optJSONObject(i) ?: continue
            if (!n.optBoolean("enabled", true)) continue
            val title = n.optString("title").ifEmpty { n.optString("id") }
            if (!n.optBoolean("confirmed")) {
                return JSONObject().put("ok", false).put("error", "node not confirmed: " + title)
            }
            val sel = n.optString("selected")
            if (sel.isEmpty()) return JSONObject().put("ok", false).put("error", "node has no selected candidate: " + title)
            val adm = n.optJSONObject("admission")?.optJSONObject(sel)
            if (adm == null || !adm.optBoolean("ok")) {
                return JSONObject().put("ok", false).put("error", "node candidate has no passing admission test: " + title)
            }
            val cands = n.optJSONArray("candidates") ?: JSONArray()
            var cand: JSONObject? = null
            for (j in 0 until cands.length()) if (cands.optJSONObject(j)?.optString("id") == sel) cand = cands.optJSONObject(j)
            if (cand == null || cand.optString("baseUrl").isEmpty() || cand.optString("model").isEmpty()) {
                return JSONObject().put("ok", false).put("error", "node candidate is incomplete: " + title)
            }
            runnable.put(JSONObject().put("node", n).put("candidate", cand))
        }
        if (runnable.length() == 0) return JSONObject().put("ok", false).put("error", "no enabled node to run")

        val outputs = JSONArray()
        val results = JSONArray()
        val started = System.currentTimeMillis()
        for (i in 0 until runnable.length()) {
            val item = runnable.optJSONObject(i) ?: continue
            val n = item.optJSONObject("node")!!
            val c = item.optJSONObject("candidate")!!
            val title = n.optString("title").ifEmpty { n.optString("id") }
            val stagePrompt = n.optString("prompt").ifEmpty {
                "You are the \"" + title + "\" stage of a multi-stage pipeline. Do only this stage's job."
            }
            val context = "Goal:\n" + goal + "\n\nPrevious stage outputs:\n" + outputs.toString()
            val one = chatOnce(
                c.optString("baseUrl"), c.optString("model"),
                c.optString("apiKey").ifEmpty { c.optString("keyRef").let { ref -> if (ref.isEmpty()) "" else System.getenv(ref) ?: "" } },
                stagePrompt, context, 120000,
            )
            results.put(JSONObject()
                .put("node", n.optString("id"))
                .put("title", title)
                .put("ok", one.optBoolean("ok"))
                .put("latencyMs", one.optInt("latencyMs"))
                .put("output", one.optString("content").take(4000))
                .put("error", one.optString("error")))
            if (!one.optBoolean("ok")) {
                return JSONObject().put("ok", false).put("runCode", "")
                    .put("error", "node failed: " + title + " — " + one.optString("error"))
                    .put("results", results)
            }
            outputs.put(JSONObject().put("title", title).put("content", one.optString("content")))
        }
        return JSONObject().put("ok", true).put("results", results)
            .put("elapsedMs", System.currentTimeMillis() - started)
    }

    /** One OpenAI-compatible chat call. Text content only; tool-call text is returned as content when present. */
    private fun chatOnce(baseUrl: String, model: String, key: String, system: String, user: String, timeoutMs: Int): JSONObject {
        val base = baseUrl.trim().trimEnd('/')
        val url = if (base.endsWith("/chat/completions")) base else base + "/chat/completions"
        val started = System.currentTimeMillis()
        return try {
            val messages = JSONArray()
                .put(JSONObject().put("role", "system").put("content", system))
                .put(JSONObject().put("role", "user").put("content", user))
            val payload = JSONObject().put("model", model).put("messages", messages)
                .put("temperature", 0.2).put("max_tokens", 1200)
            val conn = (URL(url).openConnection() as HttpURLConnection)
            conn.requestMethod = "POST"
            conn.connectTimeout = 15000
            conn.readTimeout = timeoutMs
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            if (key.isNotEmpty()) conn.setRequestProperty("Authorization", "Bearer " + key)
            conn.outputStream.use { it.write(payload.toString().toByteArray(Charsets.UTF_8)) }
            val code = conn.responseCode
            val text = (if (code in 200..299) conn.inputStream else conn.errorStream)?.bufferedReader()?.readText() ?: ""
            val latency = System.currentTimeMillis() - started
            if (code !in 200..299) return JSONObject().put("ok", false).put("error", "HTTP " + code + ": " + text.take(300)).put("latencyMs", latency)
            val json = JSONObject(text)
            val msg = json.optJSONArray("choices")?.optJSONObject(0)?.optJSONObject("message")
            val content = if (msg == null || msg.isNull("content")) "" else msg.optString("content")
            JSONObject().put("ok", true).put("content", content).put("latencyMs", latency)
        } catch (e: Throwable) {
            JSONObject().put("ok", false).put("error", e.message ?: e.toString()).put("latencyMs", System.currentTimeMillis() - started)
        }
    }

    /** The run-code trail: one JSON line per multi-step run, appended to files/usr/run-codes.jsonl.
     *
     *  Append-only on purpose. A trace you can search for must not be rewritten by the next run, and the point of
     *  the code is that a later grep finds that one run's whole story. POST writes a line (bounded); GET reads the
     *  last few back, optionally narrowed to one code -- which is what the task's "find it again by code" needs.
     */
    private fun trace(reader: BufferedReader, contentLength: Int, method: String, query: String): JSONObject {
        val f = File(prefix, "run-codes.jsonl")
        if (method == "POST") {
            if (contentLength <= 0) throw IllegalArgumentException("Content-Length is required")
            if (contentLength > 8192) throw IllegalArgumentException("trace body too large: " + contentLength + " (limit 8192)")
            val buf = CharArray(contentLength)
            var read = 0
            while (read < contentLength) {
                val n = reader.read(buf, read, contentLength - read)
                if (n <= 0) break
                read += n
            }
            val incoming = JSONObject(bodyString(buf, read))
            // The timestamp belongs HERE, in a log line that exists to be searched -- unlike the embed manifest,
            // where a wall clock made two identical builds differ and had to be moved out of the shipped zip.
            incoming.put("at", System.currentTimeMillis())
            f.parentFile?.mkdirs()
            f.appendText(incoming.toString() + "\n")      // appendText: UTF-8, no BOM
            Log.i(TAG, "trace appended: runCode=" + incoming.optString("runCode") + " -> " + f.absolutePath)
            return JSONObject().put("ok", true).put("path", f.absolutePath).put("bytes", f.length())
        }
        val code = qStr(query, "code")
        val limit = qInt(query, "limit", 10, 1, 100)
        val lines = if (f.exists()) f.readLines() else emptyList()
        val picked = (if (code.isNullOrEmpty()) lines else lines.filter { it.contains("\"runCode\":\"" + code + "\"") }).takeLast(limit)
        val arr = JSONArray()
        for (l in picked) arr.put(l)
        return JSONObject().put("ok", true).put("path", f.absolutePath).put("count", arr.length()).put("items", arr)
    }

    private fun respond(out: OutputStream, code: Int, body: JSONObject) {
        val bytes = body.toString().toByteArray(Charsets.UTF_8)
        val head = "HTTP/1.1 $code OK\r\nContent-Type: application/json; charset=utf-8\r\n" +
            "Content-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
        out.write(head.toByteArray(Charsets.UTF_8))
        out.write(bytes)
        out.flush()
    }

    /** Strip dumpsys' presentation wrapper. Measured on the device: values came back as
     *  `String ("Portal is running")` -- the dump wraps a CharSequence in a class name and parentheses, which is not
     *  what a reader wants to see. */
    private fun unwrap(raw: String?): String? {
        var s = raw?.trim() ?: return null
        if (s.startsWith("String (")) s = s.removePrefix("String (").removeSuffix(")")
        if (s.startsWith("(") && s.endsWith(")")) s = s.substring(1, s.length - 1)
        return s.trim()
    }

    private fun qStr(query: String, key: String): String? {        for (pair in query.split('&')) {
            val k = pair.substringBefore('=')
            if (k == key) return try { URLDecoder.decode(pair.substringAfter('=', ""), "UTF-8") } catch (e: Throwable) { pair.substringAfter('=', "") }
        }
        return null
    }

    private fun qInt(query: String, key: String, fallback: Int, min: Int, max: Int): Int {
        val raw = qStr(query, key) ?: return fallback
        val n = raw.toIntOrNull() ?: return fallback
        return n.coerceIn(min, max)
    }

    /* ------------------------------------------------------------------ tier */

    /** "shizuku" only when the channel was PROVEN usable; otherwise the ordinary tier answers. */
    private fun tier(): String = if (shizukuUsable()) "shizuku" else "ordinary"

    private fun shizukuUsable(): Boolean = try {
        if (!tierFile.exists()) false
        else JSONObject(tierFile.readText()).optBoolean("usable", false)
    } catch (e: Throwable) { false }

    /** Run as the shell user when the privileged tier is proven; otherwise null (caller decides what to say). */
    private fun shell(cmd: Array<String>): String? = if (shizukuUsable()) shizuku.runAsShell(cmd) else null

    /* ------------------------------------------------------------------ endpoints */

    private fun status(): JSONObject {
        val o = JSONObject()
        o.put("tier", tier())
        o.put("android", Build.VERSION.RELEASE + " (sdk " + Build.VERSION.SDK_INT + ")")
        o.put("device", Build.MANUFACTURER + " " + Build.MODEL)
        o.put("bridge", "http://127.0.0.1:" + port)
        // The same machine-readable state HostService writes, exposed over HTTP so the PC side does not need
        // `run-as` to answer "where is it stuck / is the bridge answering".
        runCatching {
            val diag = File(prefix, "diag.json")
            if (diag.exists()) o.put("diag", JSONObject(diag.readText()))
        }
        o.put("shizuku", try {
            if (!tierFile.exists()) "no probe recorded yet" else {
                val t = JSONObject(tierFile.readText())
                "installed=" + t.optBoolean("installed") + " binder=" + t.optBoolean("binder") +
                    " permission=" + t.optString("permission") + " usable=" + t.optBoolean("usable")
            }
        } catch (e: Throwable) { "unreadable" })
        return o
    }

    private fun read(path: String, maxBytes: Int): JSONObject {
        if (path.isEmpty()) throw IllegalArgumentException("path is required, for example /sdcard/Download/notes.txt")
        val o = JSONObject()
        o.put("tier", tier())
        o.put("path", path)
        // A directory is answered honestly. Measured on the phone: reading /sdcard/Download came back as
        // { bytes: 24576, returned: 0, text: "", truncated: true } -- the directory's own size plus an empty read,
        // which is indistinguishable from an empty file and looks like the feature is broken. Say what it is, and
        // list a few entries so a caller can pick one.
        // ONE stat answers both questions (is it a directory, and how big is it). Measured reason: the directory check
        // was originally a SECOND toybox call, and every extra shell round trip is another chance to wait on Shizuku
        // -- and with the old serial accept loop, one such wait blocked every later request. The normal read path now
        // costs exactly what it did before the directory message existed.
        var measuredSize: Long? = null
        val isDir: Boolean
        if (shizukuUsable()) {
            val statText = (shell(arrayOf("/system/bin/toybox", "stat", "-c", "%F|%s", path)) ?: "").trim()
            if (statText.isEmpty()) throw IllegalStateException("the privileged tier could not stat $path")
            val parts = statText.split("|")
            isDir = parts.getOrNull(0)?.contains("directory") == true
            measuredSize = parts.getOrNull(1)?.trim()?.toLongOrNull()
        } else {
            isDir = File(path).isDirectory
        }
        if (isDir) {
            val listing = if (shizukuUsable()) {
                shell(arrayOf("/system/bin/toybox", "ls", "-1", path)) ?: ""
            } else {
                File(path).listFiles().orEmpty().joinToString("\n") { it.name }
            }
            val names = listing.split("\n").map { it.trim() }.filter { it.isNotEmpty() }.take(20).joinToString(", ")
            throw IllegalArgumentException(path + " is a directory, not a file" +
                (if (names.isEmpty()) "" else "; first entries: " + names))
        }
        // Privileged tier: read it bounded.
        if (shizukuUsable()) {
            // Measured defect this fixes: `toybox head` on an unreadable path returns EMPTY OUTPUT, so a
            // missing or forbidden file used to come back as { bytes: 0, text: "" } -- indistinguishable from
            // a genuinely empty file. Failures must be reported as failures, not as emptiness.
            val size = measuredSize
                ?: throw IllegalArgumentException("cannot read $path: the privileged tier reported no size")
            val text = shell(arrayOf("/system/bin/toybox", "head", "-c", maxBytes.toString(), path)) ?: ""
            o.put("bytes", size)
            o.put("returned", text.length)
            o.put("text", text)
            o.put("truncated", size > text.length)
            return o
        }
        // Ordinary tier: read what this app may read, and say plainly when the platform refuses.
        val f = File(path)
        if (!f.exists() || !f.canRead()) throw IllegalArgumentException(
            "the ordinary tier cannot read $path (missing, or this app may not see it); " +
                "grant file access or use the privileged tier"
        )
        val text = f.readText()
        val cut = text.length.coerceAtMost(maxBytes)
        o.put("bytes", f.length())
        o.put("returned", cut)
        o.put("text", text.substring(0, cut))
        o.put("truncated", text.length > cut)
        return o
    }

    private fun screencap(): JSONObject {
        val o = JSONObject()
        o.put("tier", tier())
        if (!shizukuUsable()) throw IllegalStateException(
            "screencap needs the privileged tier: the ordinary tier has no screen-capture grant on this device"
        )
        val stamp = System.currentTimeMillis()
        val target = SHOT_DIR + "/dsh-shot-" + stamp + ".png"
        shell(arrayOf("/system/bin/screencap", "-p", target))
            ?: throw IllegalStateException("screencap produced no answer from the privileged tier")
        val size = shell(arrayOf("/system/bin/toybox", "stat", "-c", "%s", target))?.trim()?.toLongOrNull() ?: 0L
        o.put("path", target)
        o.put("bytes", size)
        return o
    }

    private fun notifications(limit: Int): JSONObject {
        val o = JSONObject()
        o.put("tier", tier())
        val dump = shell(arrayOf("/system/bin/dumpsys", "notification", "--noredact"))
            ?: throw IllegalStateException(
                "the ordinary tier cannot read notifications yet: enable the notification listener for this app " +
                    "in system settings, or use the privileged tier"
            )
        val items = JSONArray()
        // Best-effort parse of a human-oriented dump: NotificationRecord blocks separated by a `pkg=` line, with
        // title/text nearby. It is deliberately tolerant -- it takes what it can see and caps itself at `limit`.
        var pkg: String? = null
        var title: String? = null
        var text: String? = null
        var seen = 0
        for (raw in dump.split('\n')) {
            val l = raw.trim()
            val p = Regex("""(?:^|\s)pkg=([\w.]+)""").find(l)?.groupValues?.get(1)
            if (p != null && p != "android") { pkg = p; title = null; text = null }
            Regex("""android\.title=(.*)$""").find(l)?.let { title = unwrap(it.groupValues[1]) }
            Regex("""android\.text=(.*)$""").find(l)?.let { text = unwrap(it.groupValues[1]) }
            if (pkg != null && title != null && text != null && seen < limit) {
                items.put(JSONObject().put("pkg", pkg).put("title", title).put("text", text))
                seen += 1
                pkg = null; title = null; text = null
            }
            // Stop early: the dump continues for hundreds of lines after the recent records.
            if (seen >= limit) break
        }
        o.put("count", items.length())
        o.put("items", items)
        if (items.length() == 0) o.put("note", "the dump produced no records this parser could read")
        return o
    }
}
