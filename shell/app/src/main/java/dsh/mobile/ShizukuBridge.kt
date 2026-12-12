/**
 * ShizukuBridge.kt -- the privileged tier: user-authorized Shizuku binder calls for system commands and
 * notifications. When Shizuku is absent or unauthorized, callers degrade to the app uid.
 */
package dsh.mobile

import android.content.Context
import android.os.ParcelFileDescriptor
import android.util.Log
import moe.shizuku.server.IShizukuService
import org.json.JSONObject
import rikka.shizuku.Shizuku
import rikka.shizuku.ShizukuBinderWrapper
import rikka.shizuku.SystemServiceHelper
import java.io.File

/**
 * ShizukuBridge -- the privileged tier, and the evidence for it.
 *
 * Everything here follows the REAL 13.1.5 API surface, measured with javap against the published artifacts:
 *   rikka.shizuku.Shizuku            getBinder(), pingBinder(), checkSelfPermission(), requestPermission(int),
 *                                    addRequestPermissionResultListener(...), getVersion()
 *   rikka.shizuku.SystemServiceHelper getSystemService(String)
 *   rikka.shizuku.ShizukuBinderWrapper (android.os.IBinder)
 *   moe.shizuku.server.IShizukuService newProcess(String[], String[], String) -> IRemoteProcess
 * It does NOT call anything named Shizuku.newProcess: no such method exists, and guessing it was a wasted
 * attempt earlier.
 *
 * The point is not "we asked for permission" but "we proved the channel works": when the channel is usable the
 * bridge runs `id` as the shell user and records its output. `uid=2000(shell)` in that output is the evidence
 * that the privileged tier is real on this device. Everything is wrapped in catches -- a missing Shizuku, a
 * missing permission or a dead binder must degrade the tier, never crash the shell.
 */
class ShizukuBridge(private val ctx: Context, private val prefix: File) {

    companion object {
        const val TAG = "dsh-shell"
        const val SHIZUKU_PACKAGE = "moe.shizuku.privileged.api"
        const val REQUEST_CODE = 4321
    }

    private val tierFile: File get() = File(prefix, "tier.json")

    fun installed(): Boolean = try {
        ctx.packageManager.getPackageInfo(SHIZUKU_PACKAGE, 0)
        true
    } catch (e: Exception) { false }

    private fun binderAlive(): Boolean = try { Shizuku.pingBinder() } catch (e: Throwable) { false }

    private fun permission(): String = try {
        val c = Shizuku.checkSelfPermission()
        if (c == android.content.pm.PackageManager.PERMISSION_GRANTED) "granted" else "denied"
    } catch (e: Throwable) { "unknown" }

    /** The service interface, reached the documented way. Both routes are tried: the system-service wrapper
     *  first (what recent Shizuku versions expose), then the raw binder. */
    private fun service(): IShizukuService? = try {
        val raw = Shizuku.getBinder() ?: return null
        val wrapped = try { SystemServiceHelper.getSystemService("shizuku") } catch (e: Throwable) { null }
        val binder = if (wrapped != null) ShizukuBinderWrapper(wrapped) else raw
        IShizukuService.Stub.asInterface(binder)
    } catch (e: Throwable) {
        Log.i(TAG, "shizuku service不available: " + e.message)
        null
    }

    /** Run one command as the shell user. Returns its stdout, or null when the channel is not usable. */
    fun runAsShell(cmd: Array<String>): String? = try {
        val svc = service() ?: return null
        val proc = svc.newProcess(cmd, null, null)
        val text = ParcelFileDescriptor.AutoCloseInputStream(proc.inputStream).bufferedReader().readText().trim()
        try { proc.waitFor() } catch (e: Throwable) { }
        text
    } catch (e: Throwable) {
        Log.i(TAG, "shizuku runAsShell failed: " + e.message)
        null
    }

    /**
     * Probe, optionally ask for permission, prove the channel, and write tier.json.
     * Called from a background thread: binder calls must not run on the UI thread.
     */
    fun probeAndRecord(tryRequest: Boolean): JSONObject {
        if (tryRequest && binderAlive() && permission() == "denied") {
            try { Shizuku.requestPermission(REQUEST_CODE) } catch (e: Throwable) { Log.i(TAG, "requestPermission: " + e.message) }
        }
        val o = JSONObject()
        val inst = installed()
        val alive = binderAlive()
        val perm = permission()
        var version = -1
        try { version = Shizuku.getVersion() } catch (e: Throwable) { }
        // The proof: `id` as the shell user. Only attempted when the channel claims to be usable.
        var proof: String? = null
        if (alive && perm == "granted") proof = runAsShell(arrayOf("id"))
        val usable = proof != null && proof.contains("uid=2000")
        o.put("at", System.currentTimeMillis())
        o.put("installed", inst)
        o.put("binder", alive)
        o.put("permission", perm)
        o.put("serviceVersion", version)
        o.put("usable", usable)
        o.put("proof", proof ?: "")
        try { tierFile.writeText(o.toString(2)) } catch (e: Exception) { Log.i(TAG, "tier.json write failed: " + e.message) }
        Log.i(TAG, "shizuku tier: installed=" + inst + " binder=" + alive + " permission=" + perm + " usable=" + usable + (proof?.let { " proof=" + it.replace("\n", " ") } ?: ""))
        return o
    }
}
