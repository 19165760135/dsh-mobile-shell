/**
 * PipelineActivity.kt -- native editor for the four-stage model pipeline (understand, plan, execute, answer).
 * Nodes carry candidates, an admission probe and an explicit confirmation; edits clear the confirmation.
 */
package dsh.mobile

import android.app.Activity
import android.app.AlertDialog
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Switch
import android.widget.TextView
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

/**
 * Native pipeline editor -- four default nodes, plus any number of user-created child nodes.
 *
 * Why native instead of the DSH settings slot: the client-half registration for `settings.section` loaded but never
 * appeared in the live Slot tree (bundle present, loader live, no page error, occupants unchanged). A native screen
 * is verifiable with adb and does not depend on that loader.
 *
 * Hard rule kept from the design doc: a node is runnable only after (1) its selected candidate passed the code
 * admission probe and (2) the user pressed confirm. Editing any field clears confirm; editing is never blocked.
 */
class PipelineActivity : Activity() {

    private lateinit var list: LinearLayout
    private lateinit var summary: TextView
    private val settingsFile by lazy { File(filesDir, "usr/mobile-settings.json") }
    private var pipeline: JSONObject = JSONObject()

    private val bg = Color.rgb(15, 15, 18)
    private val card = Color.rgb(30, 30, 36)
    private val ink = Color.rgb(237, 237, 242)
    private val muted = Color.rgb(184, 184, 194)
    private val accent = Color.rgb(124, 108, 255)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = Color.rgb(17, 17, 20)
        window.navigationBarColor = Color.rgb(17, 17, 20)
        pipeline = loadPipeline()

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(bg)
            setPadding(dp(16), dp(14), dp(16), dp(24))
        }
        val header = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        header.addView(TextView(this).apply {
            text = "模型编排"
            setTextColor(ink)
            textSize = 20f
        }, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        header.addView(button("关闭") { finish() })
        root.addView(header)
        summary = TextView(this).apply {
            setTextColor(muted)
            textSize = 12f
            setPadding(0, dp(6), 0, dp(10))
        }
        root.addView(summary)

        val actions = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        actions.addView(button("加根节点") { addNode(null) })
        actions.addView(button("加子节点") {
            val a = nodes()
            val last = a.optJSONObject(a.length() - 1)?.optString("id") ?: ""
            addNode(last)
        })
        actions.addView(button("运行") { askGoal() })
        root.addView(actions)

        list = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        root.addView(list)

        setContentView(ScrollView(this).apply { addView(root) })
        render()
    }

    // ---- data ----

    private fun loadPipeline(): JSONObject {
        val doc = try { JSONObject(settingsFile.readText()) } catch (e: Throwable) { JSONObject() }
        val p = doc.optJSONObject("pipeline") ?: JSONObject()
        if (p.optJSONArray("nodes") == null) {
            val nodes = JSONArray()
            nodes.put(node("understand", "① 理解与思考", ""))
            nodes.put(node("plan", "② 计划", ""))
            nodes.put(node("execute", "③ 多样化子执行", ""))
            nodes.put(node("answer", "④ 回答", ""))
            p.put("nodes", nodes)
        }
        return p
    }

    private fun node(id: String, title: String, parent: String): JSONObject = JSONObject()
        .put("id", id).put("title", title).put("parent", parent)
        .put("enabled", true).put("prompt", "")
        .put("candidates", JSONArray()).put("selected", "")
        .put("admission", JSONObject()).put("confirmed", false)

    private fun nodes(): JSONArray = pipeline.optJSONArray("nodes") ?: JSONArray().also { pipeline.put("nodes", it) }

    private fun save() {
        try {
            settingsFile.parentFile?.mkdirs()
            val doc = try { JSONObject(settingsFile.readText()) } catch (e: Throwable) { JSONObject() }
            doc.put("pipeline", pipeline)
            settingsFile.writeText(doc.toString(2))
        } catch (e: Throwable) {
            summary.text = "保存失败：" + (e.message ?: e.toString())
        }
    }

    private fun findNode(id: String): JSONObject? {
        val a = nodes()
        for (i in 0 until a.length()) if (a.optJSONObject(i)?.optString("id") == id) return a.optJSONObject(i)
        return null
    }

    private fun addNode(parent: String?) {
        val id = "n" + System.currentTimeMillis().toString().takeLast(6)
        nodes().put(node(id, if (parent.isNullOrEmpty()) "新节点" else "子节点", parent ?: ""))
        save()
        render()
    }

    private fun removeNode(id: String) {
        val a = nodes()
        val keep = JSONArray()
        for (i in 0 until a.length()) {
            val n = a.optJSONObject(i) ?: continue
            if (n.optString("id") == id || n.optString("parent") == id) continue
            keep.put(n)
        }
        pipeline.put("nodes", keep)
        save()
        render()
    }

    // ---- render ----

    private fun render() {
        list.removeAllViews()
        val a = nodes()
        var confirmed = 0
        for (i in 0 until a.length()) {
            val n = a.optJSONObject(i) ?: continue
            if (n.optBoolean("confirmed")) confirmed += 1
            list.addView(card(n))
        }
        summary.text = "节点 " + a.length() + " 个，已确认 " + confirmed + " 个。每个节点必须先测试准入再确认；改动会清除确认。"
    }

    /** Depth of a node under its parent chain; used only for visual indentation. Cycles are cut at the first repeat. */
    private fun depthOf(parentId: String, seen: MutableSet<String> = mutableSetOf()): Int {
        if (parentId.isEmpty() || !seen.add(parentId)) return 0
        val p = findNode(parentId) ?: return 1
        return 1 + depthOf(p.optString("parent"), seen)
    }

    private fun card(n: JSONObject): View {
        val id = n.optString("id")
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            val depth = depthOf(n.optString("parent"))
            setPadding(dp(12 + depth * 16), dp(10), dp(12), dp(10))
            background = GradientDrawable().apply {
                cornerRadius = dp(12).toFloat()
                setColor(card)
                setStroke(2, if (n.optBoolean("confirmed")) Color.rgb(60, 140, 100) else Color.rgb(60, 60, 70))
            }
        }
        val head = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        head.addView(EditText(this).apply {
            setText(n.optString("title"))
            setTextColor(ink)
            textSize = 15f
            setBackgroundColor(Color.TRANSPARENT)
            setOnFocusChangeListener { _, has -> if (!has) { n.put("title", text.toString()); save() } }
        }, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        head.addView(Switch(this).apply {
            isChecked = n.optBoolean("enabled", true)
            thumbTintList = android.content.res.ColorStateList.valueOf(accent)
            trackTintList = android.content.res.ColorStateList.valueOf(Color.rgb(56, 56, 66))
            setOnCheckedChangeListener { _, v -> n.put("enabled", v); touch(n) }
        })
        box.addView(head)
        box.addView(label("id=" + id + "  parent=" + n.optString("parent") + (if (n.optBoolean("confirmed")) "  · 已确认" else "  · 未确认"), if (n.optBoolean("confirmed")) Color.rgb(110, 210, 160) else Color.rgb(230, 140, 140)))
        box.addView(edit(n.optString("parent"), "parent id（留空为根节点，可改成任意已有节点的 id）") { n.put("parent", it); touch(n) })
        box.addView(edit(n.optString("prompt"), "该节点的提示词（可改）") { n.put("prompt", it); touch(n) })

        val cands = n.optJSONArray("candidates") ?: JSONArray()
        val adm = n.optJSONObject("admission") ?: JSONObject()
        for (j in 0 until cands.length()) {
            val c = cands.optJSONObject(j) ?: continue
            val cid = c.optString("id")
            val a = adm.optJSONObject(cid)
            val row = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
            row.addView(edit(c.optString("baseUrl"), "baseUrl（OpenAI 兼容）") { c.put("baseUrl", it); n.put("candidates", cands); touch(n) })
            row.addView(edit(c.optString("model"), "模型 id") { c.put("model", it); n.put("candidates", cands); touch(n) })
            row.addView(edit(c.optString("keyRef"), "keyRef（环境变量名）") { c.put("keyRef", it); n.put("candidates", cands); touch(n) })
            val line = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
            line.addView(TextView(this).apply {
                text = badge(a)
                setTextColor(if (a?.optBoolean("ok") == true) Color.rgb(110, 210, 160) else muted)
                textSize = 12f
            }, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
            line.addView(button(if (n.optString("selected") == cid) "已选" else "选它") {
                n.put("selected", cid); touch(n)
            })
            line.addView(button("测试") { test(n, c) })
            line.addView(button("移除") {
                val keep = JSONArray()
                for (k in 0 until cands.length()) if (k != j) keep.put(cands.optJSONObject(k))
                n.put("candidates", keep); touch(n)
            })
            row.addView(line)
            box.addView(row)
        }
        val foot = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        foot.addView(button("加候选") {
            cands.put(JSONObject().put("id", "c" + System.currentTimeMillis().toString().takeLast(5))
                .put("baseUrl", "").put("model", "").put("keyRef", ""))
            n.put("candidates", cands); touch(n)
        })
        foot.addView(button("确认此节点") {
            val sel = n.optString("selected")
            val ok = sel.isNotEmpty() && (n.optJSONObject("admission")?.optJSONObject(sel)?.optBoolean("ok") == true)
            if (!ok) { summary.text = "先测试选中的候选，再确认"; return@button }
            n.put("confirmed", true); save(); render()
        })
        foot.addView(button("删除") {
            AlertDialog.Builder(this).setTitle("删除节点？").setMessage(n.optString("title"))
                .setPositiveButton("删除") { _, _ -> removeNode(id) }
                .setNegativeButton("取消", null).show()
        })
        box.addView(foot)
        return box
    }

    private fun badge(a: JSONObject?): String {
        if (a == null) return "未测试"
        if (!a.optBoolean("ok")) return "失败：" + a.optString("error").take(40)
        return when {
            a.optBoolean("nativeTools") -> "原生工具 · " + a.optInt("latencyMs") + "ms"
            a.optBoolean("xmlTools") -> "XML 工具 · " + a.optInt("latencyMs") + "ms"
            else -> "纯文本 · " + a.optInt("latencyMs") + "ms"
        }
    }

    private fun touch(n: JSONObject) {
        n.put("confirmed", false)
        save()
        render()
    }

    // ---- admission test ----

    private fun test(n: JSONObject, c: JSONObject) {
        val base = c.optString("baseUrl")
        val model = c.optString("model")
        if (base.isEmpty() || model.isEmpty()) { summary.text = "先填 baseUrl 和模型 id"; return }
        val sel = n.optString("selected")
        summary.text = "测试中：" + model
        Thread {
            val result = postModelTest(base, model, c.optString("keyRef"))
            runOnUiThread {
                try {
                    val adm = n.optJSONObject("admission") ?: JSONObject().also { n.put("admission", it) }
                    adm.put(c.optString("id"), result)
                    if (n.optString("selected").isEmpty()) n.put("selected", c.optString("id"))
                    n.put("confirmed", false)
                    save(); render()
                    summary.text = model + " → " + badge(result)
                } catch (e: Throwable) {
                    summary.text = "测试结果写入失败：" + (e.message ?: e.toString())
                }
            }
        }.start()
    }

    private fun askGoal() {
        val input = EditText(this).apply {
            hint = "这次要完成什么"
            setTextColor(ink)
            setHintTextColor(muted)
            setPadding(dp(12), dp(8), dp(12), dp(8))
        }
        AlertDialog.Builder(this)
            .setTitle("运行编排")
            .setView(input)
            .setPositiveButton("运行") { _, _ -> runPipeline(input.text.toString()) }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun runPipeline(goal: String) {
        if (goal.isBlank()) return
        summary.text = "运行中…（未确认节点会被拒绝）"
        Thread {
            val r = postJson("/phone/pipeline/run", JSONObject().put("goal", goal))
            runOnUiThread {
                summary.text = if (r.optBoolean("ok")) "运行完成" else "运行失败：" + r.optString("error")
                val sb = StringBuilder()
                val arr = r.optJSONArray("results")
                if (arr != null) for (i in 0 until arr.length()) {
                    val x = arr.optJSONObject(i) ?: continue
                    sb.append(x.optString("title")).append(" · ").append(if (x.optBoolean("ok")) "成功" else "失败")
                        .append(" · ").append(x.optInt("latencyMs")).append("ms\n")
                        .append(x.optString("output").take(260)).append("\n\n")
                }
                if (sb.isEmpty()) sb.append(r.optString("error"))
                AlertDialog.Builder(this).setTitle("编排结果").setMessage(sb.toString())
                    .setPositiveButton("好", null).show()
            }
        }.start()
    }

    private fun postJson(path: String, body: JSONObject): JSONObject {
        return try {
            val conn = URL("http://127.0.0.1:" + bridgePort() + path).openConnection() as HttpURLConnection
            conn.requestMethod = "POST"
            conn.connectTimeout = 15000
            conn.readTimeout = 120000
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            conn.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            val code = conn.responseCode
            val text = (if (code in 200..299) conn.inputStream else conn.errorStream)?.bufferedReader()?.readText() ?: ""
            JSONObject(text)
        } catch (e: Throwable) {
            JSONObject().put("ok", false).put("error", e.message ?: e.toString())
        }
    }

    private fun postModelTest(baseUrl: String, model: String, keyRef: String): JSONObject {
        return try {
            val port = bridgePort()
            val conn = URL("http://127.0.0.1:" + port + "/phone/model-test").openConnection() as HttpURLConnection
            conn.requestMethod = "POST"
            conn.connectTimeout = 25000
            conn.readTimeout = 25000
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            val body = JSONObject().put("baseUrl", baseUrl).put("model", model).put("keyRef", keyRef).toString()
            conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            val code = conn.responseCode
            val text = (if (code in 200..299) conn.inputStream else conn.errorStream)?.bufferedReader()?.readText() ?: ""
            JSONObject(text)
        } catch (e: Throwable) {
            JSONObject().put("ok", false).put("error", e.message ?: e.toString())
        }
    }

    private fun bridgePort(): Int {
        return try {
            val diag = File(filesDir, "usr/diag.json")
            val j = JSONObject(diag.readText())
            if (j.optInt("bridgePort") > 0) j.optInt("bridgePort") else 8798
        } catch (e: Throwable) { 8798 }
    }

    // ---- small view helpers ----

    private fun dp(v: Int): Int = (v * resources.displayMetrics.density).toInt()

    private fun label(text: String, color: Int) = TextView(this).apply {
        this.text = text
        setTextColor(color)
        textSize = 12f
        setPadding(0, dp(4), 0, dp(2))
    }

    private fun edit(value: String, hint: String, onChange: (String) -> Unit) = EditText(this).apply {
        setText(value)
        this.hint = hint
        setTextColor(ink)
        textSize = 13f
        setHintTextColor(muted)
        setInputType(InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS)
        setBackgroundColor(Color.rgb(22, 22, 27))
        setPadding(dp(8), dp(6), dp(8), dp(6))
        setOnFocusChangeListener { _, has -> if (!has) onChange(text.toString()) }
    }

    private fun button(text: String, onClick: () -> Unit) = Button(this).apply {
        this.text = text
        setTextColor(ink)
        textSize = 12f
        background = GradientDrawable().apply {
            cornerRadius = dp(18).toFloat()
            setColor(Color.rgb(38, 38, 44))
            setStroke(2, Color.rgb(58, 58, 68))
        }
        setPadding(dp(12), 0, dp(12), 0)
        minHeight = 0
        minimumHeight = 0
        setOnClickListener { onClick() }
    }
}
