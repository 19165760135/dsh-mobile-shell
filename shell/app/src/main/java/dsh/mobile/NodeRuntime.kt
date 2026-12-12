package dsh.mobile

import android.content.Context
import android.util.Log
import java.io.File
import java.io.FileOutputStream

/**
 * NodeRuntime -- brings the bundled Node up inside the app's private world.
 *
 * Everything here is a consequence of measurements taken on the target phone (2026-12-06):
 *   * The node binary must live in the extracted native lib dir to be executable (Android 10+ blocks exec
 *     from the app data dir). AGP puts it there as libnode.so; we exec that file directly.
 *   * Its 9 runtime libraries are copied out of assets into filesDir/usr/lib. That path matches the rpath that
 *     patch-prefix.mjs wrote into every binary and library, so no LD_LIBRARY_PATH juggling is needed -- but we
 *     set it anyway, because a missing rpath entry must never be the difference between working and not.
 *   * PREFIX / HOME / TMPDIR / OPENSSL_CONF point at our own private tree: the runtime's compiled-in defaults
 *     were rewritten to this path, and anything the rewrite missed is covered by the environment.
 */
class NodeRuntime(private val ctx: Context) {
    /** name -> installed, filled by [provisionFixtures] on every ensure; surfaced in diag so a device can prove it. */
    @Volatile private var provisionStatus: Map<String, Boolean> = emptyMap()


    private val TAG = "dsh-shell"

    /** filesDir/usr -- our private "prefix", mirroring the layout the Termux build expects. */
    val prefix: File get() = File(ctx.filesDir, "usr")

    val libDir: File get() = File(prefix, "lib")
    val binDir: File get() = File(prefix, "bin")
    val homeDir: File get() = File(prefix, "home")
    val tmpDir: File get() = File(prefix, "tmp")
    val etcDir: File get() = File(prefix, "etc")

    /** The executable Android extracted for us from jniLibs (nil if extraction is off / ABI mismatch). */
    fun nodeBinary(): File? {
        val f = File(ctx.applicationInfo.nativeLibraryDir, "libnode.so")
        return if (f.exists()) f else null
    }

    /** Create the private prefix and copy the bundled libraries + node's own files into it. Idempotent.
     *
     *  Measured deployment bug (2026-12-06): copying assets only when the destination is absent means an
     *  app UPDATE never refreshes them -- the old serve-web.mjs from a previous install kept being used,
     *  so a fixed route stayed broken on the phone while the same file was correct in the APK. Hence the
     *  revision marker: when the installed package's lastUpdateTime differs from the marker, every asset
     *  is re-copied (overwriting). That is the same class of problem module 6 (updater.mjs) exists for. */
    private fun assetsRevision(): String {
        return try {
            val pi = ctx.packageManager.getPackageInfo(ctx.packageName, 0)
            "v" + pi.versionCode + "-" + pi.lastUpdateTime
        } catch (e: Exception) { "v-unknown" }
    }

    fun ensure(force: Boolean = false): File {        for (d in listOf(prefix, libDir, binDir, homeDir, tmpDir, etcDir, File(etcDir, "tls"))) d.mkdirs()
        val revFile = File(prefix, ".assets-rev")
        val rev = assetsRevision()
        val stale = force || !revFile.exists() || revFile.readText().trim() != rev
        if (stale) android.util.Log.i("dsh-shell", "assets revision changed (" + (if (revFile.exists()) revFile.readText().trim() else "none") + " -> " + rev + "), re-copying")
        val forceCopy = stale

        // assets/runtime/* -> filesDir/usr/lib/
        val assets = ctx.assets
        val names = assets.list("runtime") ?: emptyArray()
        for (n in names) {
            val dst = File(libDir, n)
            if (!forceCopy && dst.exists() && dst.length() > 0) continue
            assets.open("runtime/$n").use { input ->
                FileOutputStream(dst).use { out -> input.copyTo(out) }
            }
            dst.setExecutable(true, false)
        }
        // assets/web/** -> filesDir/usr/web (the pre-built official front end, served by our node).
        // Both of these are OPTIONAL: assets/web is deferred, and a missing optional asset must not stop the
        // shell from starting (that crash is recorded in copyAssetDir's comment).
        val webDir = File(prefix, "web")
        webDir.mkdirs()
        runCatching { copyAssetDir("web", webDir, forceCopy) }.onFailure { android.util.Log.i("dsh-shell", "web assets unavailable: " + it.message) }
        // assets/app/** -> filesDir/usr/app (the six P3 modules; served and self-tested on the device).
        runCatching { copyAssetDir("app", File(prefix, "app"), forceCopy) }.onFailure { android.util.Log.i("dsh-shell", "app assets unavailable: " + it.message) }
        // Everything the shell must own at runtime comes from assets/runtime-provision.json: the bash symlink, the
        // memory UI, the rish wrapper. One manifest, one installer, one status map -- so a fixture can never again
        // exist only as an adb-pushed leftover on one phone.
        provisionStatus = provisionFixtures(forceCopy)
        // The two entry scripts live at the top of assets/ and must follow the same revision rule.
        copyAssetFile("serve-web.mjs", File(prefix, "serve-web.mjs"), forceCopy)
        copyAssetFile("acceptance.mjs", File(prefix, "acceptance.mjs"), forceCopy)
        // A minimal OpenSSL config, so a missing config file can never stop node from starting.
        val cnf = File(etcDir, "openssl.cnf")
        if (!cnf.exists()) {
            cnf.writeText(
                "# minimal config written by the shell\n" +
                    "openssl_conf = default_conf\n[ default_conf ]\nssl_conf = ssl_sect\n" +
                    "[ ssl_sect ]\nsystem_default = system_default_sect\n" +
                    "[ system_default_sect ]\nMinProtocol = TLSv1.2\nCipherString = DEFAULT@SECLEVEL=1\n"
            )
        }
        // A symlink-free copy of the shell node would use for child processes, if a script asks for one.
        val marker = File(binDir, "README.txt")
        if (!marker.exists()) marker.writeText("The runtime's shell (/bin/sh) is provided by Android.\n")
        revFile.writeText(rev)
        return prefix
    }

    /** Copy one file out of the assets root, honouring the same force rule as the trees above. */
    /** What the last ensure() actually installed, as a JSON object for diag.json. */
    fun provisionReport(): org.json.JSONObject {
        val o = org.json.JSONObject()
        provisionStatus.forEach { (k, v) -> o.put(k, v) }
        return o
    }

    /**
     * Install every fixture declared in assets/runtime-provision.json. Kinds: `symlink` (create if missing) and
     * `asset-dir` (copy the whole asset tree, then apply `exec` and `perms`). Each result goes into one status map,
     * so "did this phone really get the fixture?" is answerable from diag instead of from an adb shell.
     */
    private fun provisionFixtures(forceCopy: Boolean): Map<String, Boolean> {
        val result = linkedMapOf<String, Boolean>()
        val doc = try {
            ctx.assets.open("runtime-provision.json").use { org.json.JSONObject(it.bufferedReader().readText()) }
        } catch (e: Throwable) {
            Log.i("dsh-shell", "runtime-provision.json unreadable: " + e.message)
            return result
        }
        val fixtures = doc.optJSONArray("fixtures") ?: return result
        for (i in 0 until fixtures.length()) {
            val f = fixtures.optJSONObject(i) ?: continue
            val name = f.optString("name")
            val ok = try {
                when (f.optString("kind")) {
                    "symlink" -> {
                        val link = File(prefix, f.optString("path"))
                        if (!link.exists()) {
                            java.nio.file.Files.createSymbolicLink(link.toPath(), java.nio.file.Paths.get(f.optString("target")))
                        }
                        link.exists()
                    }
                    "asset-dir" -> {
                        val dir = File(prefix, f.optString("path"))
                        dir.mkdirs()
                        runCatching { copyAssetDir(f.optString("asset"), dir, forceCopy) }
                        f.optJSONArray("exec")?.let { arr ->
                            for (j in 0 until arr.length()) File(dir, arr.optString(j)).setExecutable(true, false)
                        }
                        f.optJSONArray("perms")?.let { arr ->
                            for (j in 0 until arr.length()) {
                                val p = arr.optJSONObject(j) ?: continue
                                val file = File(dir, p.optString("file"))
                                if (p.has("readable")) file.setReadable(p.optBoolean("readable"), false)
                                if (p.has("writable")) file.setWritable(p.optBoolean("writable"), false)
                                if (p.has("executable")) file.setExecutable(p.optBoolean("executable"), false)
                            }
                        }
                        val exec = f.optJSONArray("exec")
                        dir.isDirectory && (exec == null || (0 until exec.length()).all { File(dir, exec.optString(it)).exists() })
                    }
                    else -> false
                }
            } catch (e: Throwable) {
                Log.i("dsh-shell", "provision $name failed: " + e.message)
                false
            }
            result[name] = ok
            Log.i("dsh-shell", "provision: $name=" + (if (ok) "ok" else "FAIL"))
        }
        return result
    }

    fun copyAssetFile(name: String, dst: File, force: Boolean = false) {
        if (!force && dst.exists() && dst.length() > 0) return
        try {
            ctx.assets.open(name).use { input -> FileOutputStream(dst).use { out -> input.copyTo(out) } }
        } catch (e: java.io.IOException) {
            android.util.Log.i("dsh-shell", "asset not present, skipped: " + name)
        }
    }

    /** What the embed looks like, independent of when the APK was installed.
     *
     *  Measured: keying the unpack on `versionCode-lastUpdateTime` meant EVERY install re-unpacked all 20020 files,
     *  even when the payload was byte-identical, and that took 12m25s on this phone. `assets/dsh-embed-rev.txt` is
     *  written by tools/pack-dsh-embed.ps1 with the zip's own sha256, so "re-unpack" now happens only when the
     *  payload changed. Falls back to the install-time revision if the marker is missing, which is the old
     *  (slow but correct) behaviour rather than a silent skip. */
    private fun embedRevision(): String {
        return try {
            ctx.assets.open("dsh-embed-rev.txt").use { it.bufferedReader().readText().trim() }
        } catch (e: Exception) {
            "install:" + assetsRevision()
        }
    }

    /** Unzip the bundled DSH embed (assets/dsh-embed.zip, ~58 MB) into filesDir/usr/dsh.
     *  Revision-aware exactly like the other assets: an app update re-unpacks it, otherwise it is skipped.
     *  MUST be called off the UI thread -- 19981 entries take tens of seconds on a phone.
     *  Entry names in the zip use forward slashes (guaranteed by tools/pack-dsh-embed.ps1; the .NET helper that
     *  writes backslashes would not create directories here at all). */
    fun unpackDshEmbed(force: Boolean = false, onProgress: (String) -> Unit = {}): Int {
        val dstRoot = File(prefix, "dsh")
        val stamp = File(prefix, ".dsh-embed-rev")
        val rev = embedRevision()
        if (!force && stamp.exists() && stamp.readText().trim() == rev && File(dstRoot, "node_modules").exists()) {
            onProgress("dsh embed already unpacked")
            return 0
        }
        onProgress("unpacking dsh embed (first run only)")
        var written = 0
        var skipped = 0
        try {
            // Observation points. The earlier note here guessed "blocked, not slow" from a directory that stopped
            // growing; the measurement later corrected that: all of the process's threads sat in do_freezer_trap with
            // its I/O counters flat, so part of the wait was the OS freezing a backgrounded app, and the rest was the
            // inflate-every-entry cost of a stream. These lines are still the answer to "where", which is how this was
            // found at all -- keep them.
            Log.i(TAG, "dsh embed: opening assets/dsh-embed.zip (rev " + rev + ")")
            Log.i(TAG, "dsh embed: unpacking into " + dstRoot.absolutePath)
            // Copy the archive to a real file FIRST, then read it with ZipFile.
            //
            // Measured, with numbers: a full re-unpack took 6m6s while writing only 651 files, because a
            // ZipInputStream over the asset has to INFLATE every entry just to reach the next header -- 19370 entries
            // were "kept" but their bytes were still decompressed. The same boot also sat frozen for minutes when the
            // app went to the background (all threads parked in do_freezer_trap with the process I/O counters flat),
            // which is a property of the OS, not of this loop. ZipFile gives random access, so kept entries cost
            // nothing to skip; the one-off copy costs a few seconds and is logged with its size.
            val archive = File(ctx.cacheDir, "dsh-embed.zip")
            val assetLength = try { ctx.assets.openFd("dsh-embed.zip").use { it.length } } catch (e: Exception) { -1L }
            if (!archive.exists() || (assetLength > 0 && archive.length() != assetLength)) {
                val copyStarted = System.currentTimeMillis()
                ctx.assets.open("dsh-embed.zip").use { ins ->
                    FileOutputStream(archive).use { fo -> ins.copyTo(fo, 1 shl 16) }
                }
                Log.i(TAG, "dsh embed: copied archive to " + archive.absolutePath + " (" + (archive.length() / 1048576) +
                    " MB in " + (System.currentTimeMillis() - copyStarted) + " ms)")
            }
            java.util.zip.ZipFile(archive).use { z ->
                val entries = z.entries()
                while (entries.hasMoreElements()) {
                    val e = entries.nextElement()
                    val rel = e.name.replace('\\', '/')
                    if (rel.contains("..")) continue
                    val out = File(dstRoot, rel)
                    if (e.isDirectory) {
                        out.mkdirs()
                    } else {
                        out.parentFile?.mkdirs()
                        // Skip a file whose size already matches, EXCEPT package.json. Measured reason for the
                        // exception: keeping a stale profile package.json was the bug that made "skip if exists"
                        // wrong in the first place (its bundles list never gained the new bundle). With the unpack
                        // keyed on the embed's content hash, a re-unpack only happens when the payload changed, so
                        // "same size means same file" is a safe shortcut -- and with ZipFile a skipped entry is
                        // genuinely not read, which is what turns minutes into seconds.
                        val ours = rel.startsWith("node_modules/@local/")
                        val sameSize = out.exists() && out.length() == e.size && !out.name.equals("package.json", true) && !ours
                        if (sameSize) {
                            skipped += 1
                        } else {
                            z.getInputStream(e).use { ins -> FileOutputStream(out).use { fo -> ins.copyTo(fo, 1 shl 16) } }
                            written += 1
                            if (written % 200 == 0) Log.i(TAG, "dsh embed: " + written + " entries written")
                            if (written % 2000 == 0) onProgress("dsh embed: " + written + " files")
                        }
                    }
                }
            }
            stamp.writeText(rev)
            Log.i(TAG, "dsh embed unpacked: " + written + " written, " + skipped + " kept")
            onProgress("dsh embed ready (" + written + " written)")
            return written
        } catch (e: Exception) {
            Log.i(TAG, "dsh embed unpack failed: " + e.message)
            onProgress("dsh embed unpack FAILED: " + e.message)
            throw e
        }
    }

    /** Recursively copy an asset tree. Skips files that are already there with a non-zero size.
     *  A MISSING asset tree must never take the app down: measured crash on 2026-12-06 was
     *  `FileNotFoundException: web` from here, because AssetManager.list() returned an EMPTY ARRAY (not null)
     *  for the absent, deliberately deferred assets/web, and the leaf branch below then tried to open("web").
     *  So: every open is guarded, and a miss logs and moves on. Optional assets degrade, they do not crash. */
    private fun copyAssetDir(assetRel: String, dst: File, force: Boolean = false) {
        val entries = try { ctx.assets.list(assetRel) } catch (e: java.io.IOException) { null } ?: return
        if (entries.isEmpty()) {
            dst.parentFile?.mkdirs()
            if (!force && dst.exists() && dst.length() > 0) return
            try {
                ctx.assets.open(assetRel).use { input -> FileOutputStream(dst).use { out -> input.copyTo(out) } }
            } catch (e: java.io.IOException) {
                android.util.Log.i("dsh-shell", "asset not present, skipped: " + assetRel)
            }
            return
        }
        dst.mkdirs()
        for (e in entries) {
            val child = assetRel + "/" + e
            val childDst = File(dst, e)
            val sub = try { ctx.assets.list(child) } catch (x: java.io.IOException) { null } ?: emptyArray()
            if (sub.isEmpty()) {
                if (!force && childDst.exists() && childDst.length() > 0) continue
                try {
                    ctx.assets.open(child).use { input -> FileOutputStream(childDst).use { out -> input.copyTo(out) } }
                } catch (x: java.io.IOException) {
                    android.util.Log.i("dsh-shell", "asset not present, skipped: " + child)
                }
            } else {
                copyAssetDir(child, childDst, force)
            }
        }
    }

    /** Environment for node: our prefix first, then the rest as-is.
     *  Also carries the two device facts the permission layer needs, measured on the device rather than
     *  assumed: whether Shizuku is installed, and which accessibility services are enabled. The shell has no
     *  Shizuku bridge yet, so it can only report INSTALLED; whether the service is running is that bridge's
     *  business and is deliberately not guessed here. */
    fun environment(extra: Map<String, String> = emptyMap()): Map<String, String> {
        val env = HashMap<String, String>()
        env["PREFIX"] = prefix.absolutePath
        env["HOME"] = homeDir.absolutePath
        env["TMPDIR"] = tmpDir.absolutePath
        env["LD_LIBRARY_PATH"] = libDir.absolutePath
        env["OPENSSL_CONF"] = File(etcDir, "openssl.cnf").absolutePath
        env["PATH"] = binDir.absolutePath + ":/system/bin:/system/xbin"
        env["SSL_CERT_FILE"] = File(etcDir, "ca-bundle.pem").absolutePath
        env["DSH_PROBE_SHIZUKU"] = if (isPackageInstalled("moe.shizuku.privileged.api")) "installed" else "absent"
        env["DSH_PROBE_A11Y"] = enabledAccessibilityServices()
        env.putAll(extra)
        return env
    }

    private fun isPackageInstalled(pkg: String): Boolean {
        return try {
            ctx.packageManager.getPackageInfo(pkg, 0)
            true
        } catch (e: Exception) { false }
    }

    /** Read the enabled accessibility services straight from settings -- no permission needed, and it is the
     *  authoritative answer rather than our own guess about what the user has switched on. */
    private fun enabledAccessibilityServices(): String {
        return try {
            android.provider.Settings.Secure.getString(ctx.contentResolver, "enabled_accessibility_services") ?: ""
        } catch (e: Exception) { "" }
    }

    /** Start node with the given argv. Returns the live Process, or null when the binary is missing. */
    fun start(argv: List<String>): Process? {
        val node = nodeBinary() ?: return null
        ensure()
        val pb = ProcessBuilder(listOf(node.absolutePath) + argv)
        pb.directory(prefix)
        pb.redirectErrorStream(true)
        pb.environment().putAll(environment())
        return pb.start()
    }
}
