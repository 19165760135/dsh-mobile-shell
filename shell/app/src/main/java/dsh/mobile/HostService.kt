/**
 * HostService.kt -- owns the DSH host lifecycle: the Node process, the loopback bridge, the shell panel, the
 * memory UI, wake locks, boot autostart and the restart budget. The activity is UI-only on purpose.
 */
package dsh.mobile

import android.app.ActivityManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Binder
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicReference

/**
 * HostService -- owns the embedded DSH host for the whole app.
 *
 * Why a service and not the Activity: measured on the device, the Activity owned the node process, the phone
 * bridge and the WebView URL, and `onDestroy` stopped all three. A foreground notification kept the PROCESS at
 * priority, but nothing kept the host alive when the Activity went away -- and after START_STICKY recreated the
 * service, nothing started the node again. That is the "just a notification" failure the P30 notes describe.
 *
 * Now the service is the single owner: boot sequence, node process, phone bridge, URL, restart policy, wakelock.
 * The Activity only binds, shows state and hosts the WebView. Killing the Activity does not touch the host;
 * swapping the process (system kill, reboot) recreates the service and it boots itself from scratch.
 *
 * FGS type: `specialUse` on API 34+. `dataSync` is wrong twice -- semantically (this is a local node server) and
 * operationally: Android 15 gives dataSync a 6-hour budget per 24h, after which the service must stop. `specialUse`
 * is also one of the types a BOOT_COMPLETED receiver may start, which is what makes auto-start possible.
 */
class HostService : Service() {

    data class State(
        val stage: String = "starting",
        val url: String? = null,
        val bridgePort: Int = -1,
        val hostPid: Long = -1,
        val restarts: Int = 0,
        val failure: String? = null,
    )

    fun interface Listener { fun onState(state: State) }

    inner class LocalBinder : Binder() { val service: HostService get() = this@HostService }

    private val binder = LocalBinder()
    private val runtime by lazy { NodeRuntime(applicationContext) }
    private val stateRef = AtomicReference(State())
    private val listeners = CopyOnWriteArrayList<Listener>()
    private val dshUrlRe = Regex("dsh web:\\s*(http://127\\.0\\.0\\.1:\\d+/\\?token=[A-Za-z0-9_\\-]+)")

    @Volatile private var stopping = false
    private val bootExecutor = java.util.concurrent.Executors.newSingleThreadExecutor { r ->
        Thread(r, "host-boot").also { it.isDaemon = true }
    }
    private val bootQueued = java.util.concurrent.atomic.AtomicBoolean(false)
    @Volatile private var bootRunning = false
    @Volatile private var hostPid: Long = -1L
    @Volatile private var host: Process? = null
    @Volatile private var shellPanel: Process? = null
    @Volatile private var memoryUi: Process? = null
    @Volatile private var bridge: PhoneBridge? = null
    private val restartLock = Any()
    private var restarts = 0
    private var wakeLock: PowerManager.WakeLock? = null
    @Volatile private var watchdogStarted = false
    @Volatile private var lastStage: String = "service created"
    @Volatile private var bridgeOk: Boolean = false
    @Volatile private var bridgeWatchStarted = false
    @Volatile private var lastExitJson: org.json.JSONObject? = null
    private var hostStartedAt: Long = 0L

    override fun onBind(intent: Intent?): IBinder = binder

    fun state(): State = stateRef.get()
    fun addListener(listener: Listener) { listeners.addIfAbsent(listener) }
    fun removeListener(listener: Listener) { listeners.remove(listener) }

    override fun onCreate() {
        super.onCreate()
        ensureChannel()
        captureLastExit()
        startInForeground("正在启动宿主…")
        acquireWakeLock()
        publish(State(stage = "service created"))
        startHeartbeat()
    }

    /**
     * Why the previous process died, as Android itself recorded it. This is the difference between "it vanished"
     * and "SwipeUpClean / force stop / package update": the same fact as `dumpsys activity exit-info`, written
     * into diag.json so a reader does not need another command. API 30+ only.
     */
    private fun captureLastExit() {
        if (Build.VERSION.SDK_INT < 30) return
        runCatching {
            val am = getSystemService(ActivityManager::class.java) ?: return
            val info = am.getHistoricalProcessExitReasons(packageName, 0, 1).firstOrNull() ?: return
            lastExitJson = org.json.JSONObject()
                .put("at", info.timestamp)
                .put("reason", info.reason)
                .put("description", info.description ?: "")
        }.onFailure { Log.i(TAG, "exit-info capture failed: ${it.message}") }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_RESTART -> restartHost()
            ACTION_STOP -> { stopEverything(); stopSelf(); return START_NOT_STICKY }
            else -> bootOnce()
        }
        return START_STICKY
    }

    override fun onDestroy() {
        stopping = true
        stopHost()
        stopShellPanel()
        stopMemoryUi()
        bridge?.stop()
        bridge = null
        releaseWakeLock()
        super.onDestroy()
    }

    /** Public restart used by the settings page (`POST /phone/restart-node`) and the diagnostics panel. */
    fun restartHost() {
        Log.i(TAG, "restart requested")
        restarts = 0
        stopHost()
        Thread {
            try { Thread.sleep(1200) } catch (_: InterruptedException) { }
            bootOnce()
        }.also { it.isDaemon = true; it.start() }
    }

    private fun stopEverything() {
        stopping = true
        stopHost()
        stopMemoryUi()
        bridge?.stop()
        bridge = null
        releaseWakeLock()
    }

    /**
     * One boot at a time, serialized by a single-thread executor.
     *
     * Earlier this used a `booting` flag that several callers cleared before calling in; two boots then overlapped,
     * each `killStaleHosts()` killed the other's freshly started host, and the host-exit handler started another:
     * the "killing stale host pid" every two seconds storm. An executor makes overlap impossible, and a duplicate
     * request during a running boot is dropped because that boot is already going to produce a host.
     */
    private fun bootOnce() {
        if (stopping || bootRunning) return
        // A duplicate onStartCommand (system re-delivery, a notification action) must not spawn a second host on
        // port 3080. restartHost() clears `host` first, so a real restart still gets through.
        if (host?.isAlive == true) return
        if (!bootQueued.compareAndSet(false, true)) return
        bootExecutor.execute {
            bootQueued.set(false)
            if (stopping || bootRunning) return@execute
            bootRunning = true
            try {
                stage("boot() entered")
                watchdog()
                val binary = runtime.nodeBinary()
                    ?: throw IllegalStateException("no libnode.so in nativeLibraryDir (check extractNativeLibs and abiFilters)")
                runtime.ensure()
                stage("assets ensured")
                startShellPanel()
                stage("unpack start")
                runtime.unpackDshEmbed(false) { msg -> stage(msg) }
                stage("unpack done")

                val b = PhoneBridge(
                    applicationContext,
                    runtime.prefix,
                    ShizukuBridge(applicationContext, runtime.prefix),
                    onRestartHost = { restartHost(); "host restarting" },
                    onRequestShizuku = { requestShizuku(); "authorization requested; answer the dialog on the phone, then refresh" },
                )
                // A restart replaces the bridge; leaving the old accept loop bound would keep the old port alive and
                // make the new host talk to a socket nobody is accepting on.
                runCatching { bridge?.stop() }
                bridge = b
                val port = b.start()
                if (port > 0) Log.i(TAG, "phone bridge ready on 127.0.0.1:$port")
                stage("bridge up on $port")
                startBridgeWatch()
                startMemoryUi()
                startDshHost(binary, port)
            } catch (t: Throwable) {
                Log.i(TAG, "host boot failed: ${t.message}")
                publish(stateRef.get().copy(stage = "failed", failure = t.message ?: t.javaClass.simpleName))
            } finally {
                bootRunning = false
            }
        }
    }

    /** Request Shizuku authorization. The dialog is user-only; this only raises it off the main thread. */
    private fun requestShizuku() {
        Thread {
            try {
                ShizukuBridge(applicationContext, runtime.prefix).probeAndRecord(tryRequest = true)
            } catch (e: Exception) {
                Log.i(TAG, "shizuku request failed: ${e.message}")
            }
        }.start()
    }

    private fun startDshHost(node: File, bridgePort: Int) {
        // A node child can outlive the app process (force-stop, reinstall, a crash): it keeps port 3080 bound, the
        // next host fails with "webserver (required) did not activate", and the restart loop makes it look like the
        // host is broken. Kill same-uid stale hosts before starting one; 3080 is a fixed port, so there is no
        // "choose another" answer here.
        killStaleHosts()
        val bin = File(runtime.prefix, "dsh/node_modules/@deepseek-ai/dsh/lib/bin.js")
        if (!bin.exists()) {
            publish(stateRef.get().copy(stage = "failed", failure = "dsh host not unpacked (${bin.absolutePath})"))
            return
        }
        val home = File(runtime.prefix, "dsh-home").apply { mkdirs() }
        placeShippedProfile(home)
        try {
            val modulesDir = File(runtime.prefix, "dsh-modules")
            pruneTestModules(modulesDir)
            val n = applyModuleOverlay(home, modulesDir)
            Log.i(TAG, "module overlay result: $n bundle(s) merged from ${modulesDir.absolutePath}")
        } catch (e: Exception) {
            Log.i(TAG, "module overlay failed: ${e.message}")
        }
        try {
            installUserland(runtime.prefix, node.absolutePath)
        } catch (e: Exception) {
            Log.i(TAG, "userland install failed: ${e.message}")
        }

        val pb = ProcessBuilder(
            listOf(
                node.absolutePath, "--expose-internals",
                // Heap cap: the Host sat at ~205 MB RSS; a cap turns an OOM kill into a GC pause.
                "--max-old-space-size=256",
                // Memory profile for a 6 GB phone that also runs WeChat/WeCom/NetEase: a smaller young generation
                // and size-oriented optimisation trade some CPU for less resident heap. Measured before/after on P30.
                "--max-semi-space-size=8",
                "--optimize-for-size",
                bin.absolutePath,
                "--profile", "mobile", "--no-open",
            )
        )
        pb.directory(runtime.prefix)
        pb.redirectErrorStream(true)
        val env = mutableMapOf(
            "DSH_HOME" to home.absolutePath,
            // The terminal stays the app-uid shell: it must be able to enter the workspace under app data, which a
            // uid-2000 shell cannot read. rish is offered as a COMMAND instead (defined in ENV), so `rish pm ...`
            // runs that one command as uid 2000 without taking the whole session out of the workspace.
            "SHELL" to "/system/bin/sh",
            "ENV" to File(runtime.prefix, "rish/rish-env.sh").absolutePath,
            "TERM" to "xterm-256color",
            "PATH" to File(runtime.prefix, "bin").absolutePath + ":/system/bin:/system/xbin",
            "DSH_PHONE_SETTINGS" to File(runtime.prefix, "mobile-settings.json").absolutePath,
        )
        if (bridgePort > 0) env["DSH_PHONE_BRIDGE"] = "http://127.0.0.1:$bridgePort"
        pb.environment().putAll(runtime.environment(env))
        val proc = pb.start()
        host = proc
        childScanAt = 0
        hostStartedAt = android.os.SystemClock.elapsedRealtime()
        val pid = hostPidOf().takeIf { it > 0 } ?: pidOf(proc)
        hostPid = pid
        publish(stateRef.get().copy(hostPid = pid, stage = "host starting"))
        Thread {
            try {
                BufferedReader(InputStreamReader(proc.inputStream)).forEachLine { line ->
                    Log.i(TAG, "dsh: $line")
                    val url = dshUrlRe.find(line)?.groupValues?.get(1)
                    if (url != null) {
                        stage("host url seen")
                        restarts = 0
                        publish(stateRef.get().copy(url = url, hostPid = pid, stage = "running"))
                        // The shell panel on 8799 exists to show something before the host URL is ready. Once the
                        // WebView has the real page, that second node process is ~18 MB of PSS on a 6 GB phone
                        // already swapping; stop it after a grace period (the module self-test line is already logged).
                        android.os.Handler(mainLooper).postDelayed({
                            if (!stopping && stateRef.get().url != null) {
                                stopShellPanel()
                                Log.i(TAG, "shell panel stopped after host was ready")
                            }
                        }, 15000)
                    }
                }
            } catch (e: Exception) {
                Log.i(TAG, "dsh output ended: ${e.message}")
            } finally {
                // Only the CURRENT host's reader may ask for a restart. A stale reader (from a host that was replaced)
                // used to call scheduleRestart and start yet another boot on top of the live one.
                if (!stopping && host === proc) scheduleRestart()
            }
        }.also { it.isDaemon = true; it.start() }
    }

    /** `Process.pid()` is not part of every Android API level the compiler resolves against; reflection keeps this
     *  informational field without a compile-time dependency on it. */
    private fun pidOf(process: Process): Long = try {
        val value = process.javaClass.getMethod("pid").invoke(process)
        (value as Number).toLong()
    } catch (_: Throwable) {
        -1L
    }

    /**
     * Find a direct child of this process whose cmdline contains [needle], by scanning /proc.
     * `/proc/<pid>/task/<tid>/children` does not exist on Android (CONFIG_PROC_CHILDREN is off), so the parent
     * link is read from `/proc/<pid>/stat` instead. Cached for 10s: publish() runs on every stage and every
     * heartbeat, and scanning a few hundred /proc entries that often is pointless.
     */
    private var childScanAt: Long = 0L
    private val childScan = mutableMapOf<Long, String>()

    private fun refreshChildScan() {
        val now = android.os.SystemClock.elapsedRealtime()
        if (now - childScanAt < 10_000 && childScan.isNotEmpty()) return
        childScanAt = now
        childScan.clear()
        val my = android.os.Process.myPid()
        for (dir in File("/proc").listFiles() ?: return) {
            val pid = dir.name.toLongOrNull() ?: continue
            if (pid == my.toLong()) continue
            val stat = runCatching { File(dir, "stat").readText() }.getOrNull() ?: continue
            val close = stat.lastIndexOf(')')
            if (close < 0) continue
            val ppid = stat.substring(close + 1).trim().split(Regex("\\s+")).getOrNull(1)?.toLongOrNull() ?: continue
            if (ppid != my.toLong()) continue
            val cmd = runCatching { File(dir, "cmdline").readText() }.getOrDefault("")
            if (cmd.isNotEmpty()) childScan[pid] = cmd
        }
    }

    private fun childPidMatching(needle: String): Long {
        refreshChildScan()
        return childScan.entries.firstOrNull { it.value.contains(needle) }?.key ?: -1L
    }

    private fun hostPidOf(): Long = childPidMatching("bin.js")

    private fun panelPidOf(): Long = childPidMatching("serve-web.mjs")

    /**
     * Kill host processes of this app that are NOT our current child: force-stop/reinstall can leave them holding
     * port 3080, and then every new host fails on the required `webserver` plugin. Only same-uid processes whose
     * cmdline names our own `bin.js` are touched, and the panel (`serve-web.mjs`) is left alone.
     */
    private fun killStaleHosts() {
        val my = android.os.Process.myPid()
        val uid = android.os.Process.myUid().toString()
        val current = hostPid
        repeat(3) {
            var killed = 0
            for (dir in File("/proc").listFiles() ?: return) {
                val pid = dir.name.toLongOrNull() ?: continue
                if (pid == my.toLong() || pid == current) continue
                val status = runCatching { File(dir, "status").readText() }.getOrNull() ?: continue
                val uidLine = status.lineSequence().firstOrNull { it.startsWith("Uid:") } ?: continue
                if (!uidLine.contains(uid)) continue
                val cmd = runCatching { File(dir, "cmdline").readText() }.getOrDefault("")
                if (!cmd.contains("dsh/node_modules/@deepseek-ai/dsh/lib/bin.js")) continue
                Log.i(TAG, "killing stale host pid $pid")
                runCatching { android.os.Process.killProcess(pid.toInt()) }
                killed += 1
            }
            if (killed == 0) return
            try { Thread.sleep(300) } catch (_: InterruptedException) { return }
        }
        Log.i(TAG, "stale host processes may still be alive after three passes")
    }

    /** One-shot HTTP probe of the bridge; the watchdog uses it to tell "listening" from "answering". */
    private fun probeBridge(port: Int): Boolean = try {
        java.net.Socket().use { socket ->
            socket.connect(java.net.InetSocketAddress("127.0.0.1", port), 5000)
            socket.soTimeout = 5000
            socket.getOutputStream().write("GET /phone/status HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n".toByteArray())
            val status = socket.getInputStream().bufferedReader().readLine() ?: ""
            status.contains("200")
        }
    } catch (_: Throwable) {
        false
    }

    /**
     * The bridge is an accept loop in this process; a dead accept thread leaves the port bound but unanswered,
     * which looks exactly like a frozen app. This checks every 30 seconds and restarts the host (which rebuilds
     * the bridge and hands the new port to it) when the probe fails.
     */
    private fun startBridgeWatch() {
        if (bridgeWatchStarted) return
        bridgeWatchStarted = true
        Thread {
            var failures = 0
            while (!stopping) {
                try { Thread.sleep(30_000) } catch (_: InterruptedException) { return@Thread }
                val b = bridge ?: continue
                val port = b.port
                val ok = port > 0 && probeBridge(port)
                if (ok != bridgeOk) Log.i(TAG, "bridge self-check: " + (if (ok) "ok" else "FAILED") + " on $port")
                bridgeOk = ok
                if (ok) {
                    failures = 0
                } else {
                    failures += 1
                    // Two consecutive failures before acting: one slow probe under CPU throttling must not restart
                    // a healthy host.
                    if (failures in 2..4) {
                        Log.i(TAG, "bridge stopped answering; restarting host (attempt $failures)")
                        restartHost()
                    } else if (failures > 4) {
                        publish(stateRef.get().copy(stage = "failed", failure = "bridge not answering after repeated restarts"))
                    }
                }
            }
        }.also { it.isDaemon = true; it.start() }
    }

    private fun scheduleRestart() {
        synchronized(restartLock) {
            if (stopping) return
            // A host that ran for ten minutes was not in a crash loop; give the next failure a fresh budget.
            if (hostStartedAt > 0 && android.os.SystemClock.elapsedRealtime() - hostStartedAt > 10 * 60 * 1000) {
                restarts = 0
            }
            if (restarts >= MAX_RESTARTS) {
                publish(stateRef.get().copy(stage = "failed", failure = "host exited; restart budget exhausted ($MAX_RESTARTS)"))
                return
            }
            restarts += 1
            val wait = minOf(2000L * restarts, 60000L)
            publish(stateRef.get().copy(stage = "host exited; restart #$restarts in ${wait}ms", restarts = restarts))
            android.os.Handler(mainLooper).postDelayed({
                if (!stopping) {
                    bootOnce()
                }
            }, wait)
        }
    }

    /**
     * The shell's own diagnostics page (`serve-web.mjs`) on 8799: node version, platform probes and the module
     * self-test line. The refactor that moved the host into this service had dropped it, and the acceptance gate
     * caught it by the missing "module self-tests on device: … passed" line -- the panel must exist even when the
     * DSH host is still unpacking, because it is the only readable UI before the host URL appears.
     */
    private fun startShellPanel() {
        if (shellPanel != null) return
        val script = File(runtime.prefix, "serve-web.mjs")
        if (!script.exists()) {
            Log.i(TAG, "serve-web.mjs missing; shell panel not started")
            return
        }
        val proc = runtime.start(listOf(script.absolutePath, SHELL_PORT.toString()))
        if (proc == null) {
            Log.i(TAG, "shell panel could not start")
            return
        }
        shellPanel = proc
        Log.i(TAG, "shell panel starting on http://127.0.0.1:$SHELL_PORT/")
        Thread {
            try {
                BufferedReader(InputStreamReader(proc.inputStream)).forEachLine { line ->
                    Log.i(TAG, "node: $line")
                }
            } catch (e: Exception) {
                Log.i(TAG, "shell panel output ended: ${e.message}")
            }
        }.also { it.isDaemon = true; it.start() }
    }

    private fun stopShellPanel() {
        val p = shellPanel
        shellPanel = null
        runCatching { p?.destroy() }
    }

    /**
     * The memory store UI built by the Creator agent (phone-memory/start.sh -> libnode on 8899). It lives in the app's
     * private dir and is deployed from assets, so the service is what keeps it alive across host restarts. If 8899 is
     * already bound (e.g. started by hand), leave that process alone rather than stacking a second one.
     */
    private fun startMemoryUi() {
        if (memoryUi?.isAlive == true) return
        val dir = File(runtime.prefix, "dsh-home/phone-memory")
        val script = File(dir, "start.sh")
        if (!script.exists()) {
            Log.i(TAG, "phone-memory/start.sh missing; memory UI not started")
            return
        }
        val free = runCatching {
            java.net.ServerSocket().use { s ->
                s.reuseAddress = true
                s.bind(java.net.InetSocketAddress("127.0.0.1", 8899))
            }
            true
        }.getOrElse { false }
        if (!free) {
            Log.i(TAG, "memory UI port 8899 already in use; leaving it alone")
            return
        }
        try {
            val pb = ProcessBuilder("sh", script.absolutePath)
            pb.directory(dir)
            pb.redirectErrorStream(true)
            pb.redirectOutput(ProcessBuilder.Redirect.appendTo(File(dir, "server.log")))
            // The libnode path changes on every install (/data/app/~~.../dsh.mobile-.../lib/arm64), so resolve it here
            // where we already know it and hand it to the script. No pm/glob guessing from inside the app uid.
            runtime.nodeBinary()?.let { pb.environment()["DSH_NODE"] = it.absolutePath }
            val p = pb.start()
            memoryUi = p
            Log.i(TAG, "memory UI starting on http://127.0.0.1:8899/ (process ${p.hashCode()})")
        } catch (t: Throwable) {
            Log.i(TAG, "memory UI failed to start: ${t.message}")
        }
    }

    private fun stopMemoryUi() {
        val p = memoryUi
        memoryUi = null
        runCatching { p?.destroy() }
    }

    private fun stopHost() {
        val p = host
        host = null
        hostPid = -1L
        runCatching { p?.destroy() }
    }

    private fun placeShippedProfile(home: File) {
        val shipped = File(runtime.prefix, "dsh/phone-profile")
        val profileDir = File(home, "profiles/mobile")
        try {
            if (shipped.exists()) {
                java.nio.file.Files.walk(shipped.toPath()).use { stream ->
                    stream.forEach { p ->
                        val rel = shipped.toPath().relativize(p).toString()
                        val dest = File(profileDir, rel)
                        if (java.nio.file.Files.isDirectory(p)) {
                            dest.mkdirs()
                        } else {
                            dest.parentFile?.mkdirs()
                            java.nio.file.Files.copy(p, dest.toPath(), java.nio.file.StandardCopyOption.REPLACE_EXISTING)
                        }
                    }
                }
                Log.i(TAG, "shipped profile placed at ${profileDir.absolutePath}")
            } else {
                Log.i(TAG, "no shipped profile in the embed; booting with the default template")
            }
        } catch (e: Exception) {
            Log.i(TAG, "placing the shipped profile failed: ${e.message}")
        }
    }

    /**
     * Remove the verification probes that `device-acceptance` / `verify-hot-update` push into dsh-modules.
     * They deliberately leave one behind to prove the hot-update path; without this, every acceptance run adds
     * another `@local/dsh-acceptance-<ts>`, and the next boot prints one "declares no dsh.bundle" line per stale
     * probe. Boot is the only place that can clean them without breaking the run that is currently verifying one.
     */
    private fun pruneTestModules(modulesDir: File) {
        if (!modulesDir.isDirectory) return
        var removed = 0
        fun isProbe(name: String) = name.startsWith("dsh-acceptance-") || name.startsWith("dsh-probe")
        for (entry in modulesDir.listFiles() ?: return) {
            if (entry.isDirectory && entry.name == "@local") {
                for (pkg in entry.listFiles() ?: continue) {
                    if (pkg.isDirectory && isProbe(pkg.name)) {
                        if (pkg.deleteRecursively()) removed += 1
                    }
                }
                if (entry.listFiles()?.isEmpty() == true) entry.delete()
            } else if (entry.isDirectory && isProbe(entry.name)) {
                if (entry.deleteRecursively()) removed += 1
            }
        }
        if (removed > 0) Log.i(TAG, "pruned $removed stale verification module(s) from dsh-modules")
    }

    /** Merge user-dropped bundles from files/usr/dsh-modules into the profile (the modular-update path). */
    private fun applyModuleOverlay(home: File, modulesDir: File): Int {
        val profileDir = File(home, "profiles/mobile")
        val pj = File(profileDir, "package.json")
        if (!pj.exists()) return -1
        val added = mutableListOf<String>()
        if (modulesDir.isDirectory) {
            for (manifest in modulesDir.walkTopDown().filter { it.isFile && it.name == "package.json" }) {
                val d = manifest.parentFile ?: continue
                val name = try { org.json.JSONObject(manifest.readText()).optString("name") } catch (e: Exception) { "" }
                if (name.isEmpty() || !name.contains("/")) continue
                val dest = File(profileDir, "node_modules/$name")
                dest.deleteRecursively()
                dest.parentFile?.mkdirs()
                d.copyRecursively(dest, overwrite = true)
                added += name
            }
        }
        if (added.isEmpty()) return 0
        val root = try { org.json.JSONObject(pj.readText()) } catch (e: Exception) { return -2 }
        val dsh = root.optJSONObject("dsh") ?: org.json.JSONObject()
        val profile = dsh.optJSONObject("profile") ?: org.json.JSONObject()
        val bundles = profile.optJSONArray("bundles") ?: org.json.JSONArray()
        val have = (0 until bundles.length()).map { bundles.getString(it) }.toMutableList()
        for (n in added) if (!have.contains(n)) { bundles.put(n); have += n }
        profile.put("bundles", bundles)
        dsh.put("profile", profile)
        root.put("dsh", dsh)
        pj.writeText(root.toString(2))
        Log.i(TAG, "module overlay: added ${added.joinToString(",")} -> bundles now ${have.joinToString(",")}")
        return added.size
    }

    /** Write the shipped userland tools into files/usr/{bin,lib}. Idempotent. */
    private fun installUserland(prefix: File, nodePath: String) {
        val binDir = File(prefix, "bin").apply { mkdirs() }
        val libDir = File(prefix, "lib").apply { mkdirs() }

        fun put(name: String, dest: File, transform: (String) -> String = { it }) {
            val text = assets.open(name).bufferedReader().use { it.readText() }
            val out = transform(text)
            if (!dest.exists() || dest.readText() != out) dest.writeText(out)
        }

        put("usr-bin/curl.mjs", File(libDir, "curl.mjs"))
        put("usr-bin/curl.template", File(binDir, "curl")) { it.replace("__DSH_NODE__", nodePath) }

        val shim = "#!/system/bin/sh\n" + "exec \"" + nodePath + "\" \"$@\"" + "\n"
        val nodeFile = File(binDir, "node")
        if (!nodeFile.exists() || nodeFile.readText() != shim) nodeFile.writeText(shim)

        val prebuildDir = File(prefix, "dsh/node_modules/node-pty/prebuilds/android-arm64").apply { mkdirs() }
        val ptyDest = File(prebuildDir, "pty.node")
        if (!ptyDest.exists() || ptyDest.length() < 1000000L) {
            assets.open("usr-bin/pty.node").use { ins -> ptyDest.outputStream().use { outs -> ins.copyTo(outs) } }
        }

        val etcDir = File(prefix, "etc").apply { mkdirs() }
        val caDest = File(etcDir, "cacert.pem")
        val caSize = runCatching { assets.open("usr-etc/cacert.pem").use { it.available().toLong() } }.getOrDefault(0L)
        if (!caDest.exists() || caDest.length() != caSize) {
            runCatching {
                assets.open("usr-etc/cacert.pem").use { ins -> caDest.outputStream().use { outs -> ins.copyTo(outs) } }
            }
        }

        for (f in listOf(File(binDir, "curl"), nodeFile)) {
            runCatching { f.setExecutable(true, false) }
        }
    }

    private fun stage(name: String) {
        lastStage = name
        Log.i(TAG, "boot stage: $name")
        publish(stateRef.get().copy(stage = name))
    }

    private fun watchdog() {
        if (watchdogStarted) return
        watchdogStarted = true
        Thread {
            for (i in 1..12) {
                try { Thread.sleep(15000) } catch (_: InterruptedException) { return@Thread }
                if (stateRef.get().url != null) return@Thread
                Log.i(TAG, "boot watchdog: still at [$lastStage] after ${i * 15}s")
            }
        }.also { it.isDaemon = true; it.start() }
    }

    private fun publish(next: State) {
        stateRef.set(next)
        for (l in listeners) runCatching { l.onState(next) }
        writeDiag(next)
        val text = when {
            next.url != null -> "宿主已在 ${next.url.substringAfter("://").substringBefore("/")} 运行"
            next.failure != null -> "启动失败：${next.failure}"
            else -> next.stage
        }
        updateNotification(text)
    }

    /**
     * Machine-readable state on disk, so `adb shell run-as dsh.mobile cat files/usr/diag.json` answers
     * "where is it stuck / is the host up" without a screenshot or a UI tap. The heartbeat is the freeze detector:
     * if `hb` stops advancing, the process is not running even though the port may still be bound.
     */
    private fun writeDiag(state: State) {
        runCatching {
            val dir = runtime.prefix
            if (!dir.exists()) return
            val tmp = File(dir, "diag.json.tmp")
            val dst = File(dir, "diag.json")
            val json = org.json.JSONObject()
                .put("hb", System.currentTimeMillis())
                .put("uptimeMs", android.os.SystemClock.elapsedRealtime())
                .put("stage", state.stage)
                .put("url", state.url ?: org.json.JSONObject.NULL)
                .put("bridgePort", bridge?.port ?: state.bridgePort)
                .put("hostPid", hostPidOf().takeIf { it > 0 } ?: state.hostPid)
                .put("bridgeOk", bridgeOk)
                .put("shellPanelPid", panelPidOf())
                .put("restarts", state.restarts)
                .put("failure", state.failure ?: org.json.JSONObject.NULL)
                .put("wakelock", wakeLock?.isHeld ?: false)
                .put("locked", keyguardLocked())
                .put("fgsType", if (Build.VERSION.SDK_INT >= 34) "specialUse" else if (Build.VERSION.SDK_INT >= 29) "dataSync" else "none")
                .put("lastExit", lastExitJson ?: org.json.JSONObject.NULL)
                .put("provision", runtime.provisionReport())
                .put("pid", android.os.Process.myPid())
            tmp.writeText(json.toString(), Charsets.UTF_8)
            java.nio.file.Files.move(
                tmp.toPath(), dst.toPath(),
                java.nio.file.StandardCopyOption.REPLACE_EXISTING,
            )
        }
    }

    private fun startHeartbeat() {
        // A background thread, not the main looper: when the UI/WebView blocks, the heartbeat must KEEP WRITING so
        // diag.json still answers "is the process alive". A main-looper heartbeat goes silent with the UI and looks
        // exactly like a dead process.
        Thread {
            while (!stopping) {
                // The wakelock is the one setting that can silently stop being held (OEM cleanup, a crash inside the
                // power service, or a restart path that forgot to reacquire). Re-check it here instead of assuming
                // "we acquired it once, so it is still ours".
                if (wakeLock?.isHeld != true) {
                    Log.i(TAG, "partial wakelock is not held; re-acquiring")
                    acquireWakeLock()
                }
                val s = stateRef.get()
                writeDiag(s.copy(bridgePort = bridge?.port ?: s.bridgePort))
                try { Thread.sleep(5000) } catch (_: InterruptedException) { return@Thread }
            }
        }.also { it.isDaemon = true; it.start() }
    }

    /** True while the keyguard is showing. Written into diag.json so a loop that must pause on lock can read it
     *  from adb rather than infer it from a screenshot. */
    private fun keyguardLocked(): Boolean = try {
        (getSystemService(Context.KEYGUARD_SERVICE) as android.app.KeyguardManager).isKeyguardLocked
    } catch (e: Throwable) {
        false
    }

    // ---- foreground notification / wakelock ------------------------------------------------

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (mgr.getNotificationChannel(CHANNEL) == null) {
            val ch = NotificationChannel(CHANNEL, "DSH 常驻", NotificationManager.IMPORTANCE_LOW)
            ch.description = "保持 DSH 宿主与本地网关运行（不推送任何内容）"
            mgr.createNotificationChannel(ch)
        }
    }

    private fun buildNotification(text: String): Notification {
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        // One-tap recovery while the process is alive but the host is wedged. A force-stop removes the whole
        // notification, so this is not a force-stop recovery; that one needs the app to be opened again.
        val restart = PendingIntent.getService(
            this, 1, Intent(this, HostService::class.java).setAction(ACTION_RESTART),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, CHANNEL)
        } else {
            @Suppress("DEPRECATION") Notification.Builder(this)
        }
        return builder
            .setContentTitle("DSH 手机壳")
            .setContentText(text)
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setOngoing(true)
            .setShowWhen(false)
            .setContentIntent(open)
            .addAction(android.R.drawable.ic_menu_rotate, "重启宿主", restart)
            .build()
    }

    private fun startInForeground(text: String) {
        val n = buildNotification(text)
        when {
            Build.VERSION.SDK_INT >= 34 -> startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
            Build.VERSION.SDK_INT >= 29 -> startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
            else -> startForeground(NOTIF_ID, n)
        }
    }

    private fun updateNotification(text: String) {
        runCatching {
            val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            mgr.notify(NOTIF_ID, buildNotification(text))
        }
    }

    private fun acquireWakeLock() {
        runCatching {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            val lock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "dsh:host")
            lock.setReferenceCounted(false)
            lock.acquire()
            wakeLock = lock
            Log.i(TAG, "partial wakelock acquired")
        }.onFailure { Log.i(TAG, "wakelock failed: ${it.message}") }
    }

    private fun releaseWakeLock() {
        runCatching { wakeLock?.let { if (it.isHeld) it.release() } }
        wakeLock = null
    }

    companion object {
        const val TAG = "dsh-shell"
        private const val CHANNEL = "dsh-keepalive"
        private const val NOTIF_ID = 4211
        private const val MAX_RESTARTS = 10
        private const val SHELL_PORT = 8799
        const val ACTION_RESTART = "dsh.mobile.action.RESTART_HOST"
        const val ACTION_STOP = "dsh.mobile.action.STOP_HOST"

        fun start(ctx: Context) {
            val i = Intent(ctx, HostService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(i) else ctx.startService(i)
        }

        fun restart(ctx: Context) {
            val i = Intent(ctx, HostService::class.java).setAction(ACTION_RESTART)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(i) else ctx.startService(i)
        }

        fun stop(ctx: Context) {
            val i = Intent(ctx, HostService::class.java).setAction(ACTION_STOP)
            runCatching { ctx.startService(i) }
        }
    }
}
