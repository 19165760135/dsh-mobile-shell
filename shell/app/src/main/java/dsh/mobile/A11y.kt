/**
 * A11y.kt -- optional accessibility service used by phone-tools for UI observation.
 * It reports only what the service can observe; it performs no privileged action by itself.
 */
package dsh.mobile

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityServiceInfo
import android.content.Context
import android.provider.Settings
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject

/**
 * The read-only accessibility half: what is on screen, as a tree of nodes.
 *
 * Why read-only: the six customisations need the shell to be able to LOOK at the phone (the user asked for
 * accessibility alongside notifications, files and screenshots). Acting -- tapping, swiping, injecting gestures --
 * is a much stronger capability and was never asked for, so this service declares no gesture capability at all and
 * the route below only ever reads. A capability that is not declared cannot be used by accident.
 *
 * Two measured facts shaped the shape of this file:
 *  1. An AccessibilityService is a RESIDENT component: it only runs after the user turns it on in system settings,
 *     and it is the user -- not the app -- who decides. So the bridge answers honestly ("not enabled" plus where to
 *     turn it on) instead of pretending, and nothing else in the app depends on it being on.
 *  2. The service and the bridge live in the SAME process, so a small snapshot object is enough to hand the tree
 *     over. No binder, no serialisation across processes, no extra permission.
 */
object A11ySnapshot {

    const val TAG = "dsh-shell"

    @Volatile
    private var live: A11yService? = null

    @Volatile
    private var lastEventMs: Long = 0L

    fun attach(service: A11yService) {
        live = service
        Log.i(TAG, "a11y: service connected; read-only tree available")
    }

    fun detach() {
        live = null
        Log.i(TAG, "a11y: service disconnected")
    }

    fun noteEvent() {
        lastEventMs = System.currentTimeMillis()
    }

    /** Whether the user has this service switched on, read from the system's own list rather than from our memory. */
    fun enabled(ctx: Context): Boolean = try {
        val setting = Settings.Secure.getString(ctx.contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES) ?: ""
        val expected = ctx.packageName + "/" + A11yService::class.java.name
        val short = ctx.packageName + "/.A11yService"
        setting.split(':').any { it.equals(expected, ignoreCase = true) || it.equals(short, ignoreCase = true) }
    } catch (e: Throwable) { false }

    /**
     * The tree, bounded on purpose: a large screen can hold thousands of nodes and a phone has better things to do
     * than serialise all of them. Depth and node count both stop, and the result says whether it had to stop.
     */
    fun tree(maxNodes: Int, maxDepth: Int): JSONObject {
        val service = live
            ?: return JSONObject().put("enabled", false)
                .put("error", "the read-only accessibility service is not running; turn it on in Settings > Accessibility, then ask again")
        val root = try { service.rootInActiveWindow } catch (e: Throwable) { null }
            ?: return JSONObject().put("enabled", true).put("nodes", JSONArray())
                .put("note", "the service is on but no window is reporting right now (the current screen may not expose a tree)")
        val out = JSONArray()
        var visited = 0
        var truncated = false
        fun walk(node: AccessibilityNodeInfo?, depth: Int) {
            if (node == null) return
            if (visited >= maxNodes || depth > maxDepth) { truncated = true; return }
            visited += 1
            val o = JSONObject()
            val text = node.text?.toString()?.trim().orEmpty()
            val desc = node.contentDescription?.toString()?.trim().orEmpty()
            if (text.isNotEmpty()) o.put("text", text.take(200))
            if (desc.isNotEmpty()) o.put("desc", desc.take(200))
            o.put("cls", (node.className?.toString() ?: "").substringAfterLast('.'))
            o.put("clickable", node.isClickable)
            o.put("scrollable", node.isScrollable)
            o.put("editable", node.isEditable)
            val r = android.graphics.Rect()
            try { node.getBoundsInScreen(r); o.put("bounds", "" + r.left + "," + r.top + "," + r.right + "," + r.bottom) } catch (e: Throwable) { }
            val kids = JSONArray()
            for (i in 0 until node.childCount) {
                val child = try { node.getChild(i) } catch (e: Throwable) { null } ?: continue
                walk(child, depth + 1)
                if (visited >= maxNodes) { truncated = true; break }
            }
            out.put(o)
        }
        walk(root, 0)
        return JSONObject()
            .put("enabled", true)
            .put("nodes", out)
            .put("count", visited)
            .put("truncated", truncated)
            .put("lastEventMs", lastEventMs)
            .put("caps", "read-only: this service declares no gesture capability")
    }
}

/**
 * The service itself. It asks for the minimum the tree needs: window content, and almost no event types -- it is
 * here to be asked, not to keep a stream of events alive.
 */
class A11yService : AccessibilityService() {

    override fun onServiceConnected() {
        try {
            val info = AccessibilityServiceInfo().apply {
                eventTypes = AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED or AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED
                feedbackType = AccessibilityServiceInfo.FEEDBACK_GENERIC
                flags = AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
                notificationTimeout = 300
            }
            serviceInfo = info
        } catch (e: Throwable) {
            Log.i(A11ySnapshot.TAG, "a11y: serviceInfo update failed: " + e.message)
        }
        A11ySnapshot.attach(this)
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        A11ySnapshot.noteEvent()
    }

    override fun onInterrupt() { }

    override fun onUnbind(intent: android.content.Intent?): Boolean {
        A11ySnapshot.detach()
        return super.onUnbind(intent)
    }
}
