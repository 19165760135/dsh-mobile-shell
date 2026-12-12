/**
 * MainActivity.kt -- the WebView shell UI: exit confirmation, preview-notice dismissal, token-footer compaction,
 * and the entry points to settings and the native pipeline editor.
 */
package dsh.mobile

import android.app.Activity
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.Bundle
import android.os.IBinder
import android.provider.Settings
import android.util.Log
import android.view.KeyEvent
import android.view.View
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.CheckBox
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView

/**
 * MainActivity -- the UI half of the shell.
 *
 * It no longer owns the host. [HostService] owns the node process, the phone bridge and the URL; this Activity
 * binds to it, shows the boot stage, and points the WebView at the URL when it appears. That split is what makes
 * "leave the app, host keeps running" true: closing this Activity only unbinds.
 */
class MainActivity : Activity() {

    private val runtime by lazy { NodeRuntime(applicationContext) }
    private lateinit var status: TextView
    private var web: WebView? = null
    private lateinit var webHost: FrameLayout
    private lateinit var panel: LinearLayout

    private var service: HostService? = null
    private var bound = false
    private var loadedUrl: String? = null
    private var exitAsked = false
    @Volatile private var batteryAsked = false

    private val listener = HostService.Listener { state -> runOnUiThread { render(state) } }

    private val connection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, binder: IBinder?) {
            val b = binder as? HostService.LocalBinder ?: return
            service = b.service
            service?.addListener(listener)
            render(b.service.state())
        }

        override fun onServiceDisconnected(name: ComponentName?) {
            service?.removeListener(listener)
            service = null
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Test hook that does not require exporting the editor: adb can start this exported activity with
        // --ez open_pipeline true, and it forwards once.
        if (intent?.getBooleanExtra("open_pipeline", false) == true) {
            startActivity(Intent(this, PipelineActivity::class.java))
        }

        val root = FrameLayout(this).apply { setBackgroundColor(0xFF0F0F12.toInt()) }
        window.statusBarColor = 0xFF111114.toInt()
        window.navigationBarColor = 0xFF111114.toInt()
        val panel = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        val restart = Button(this).apply {
            text = "重启宿主"
            styleButton(this)
            setOnClickListener {
                status.text = "正在重启宿主…"
                HostService.restart(this@MainActivity)
            }
        }
        val pipelineBtn = Button(this).apply {
            text = "模型编排"
            styleButton(this)
            setOnClickListener { startActivity(Intent(this@MainActivity, PipelineActivity::class.java)) }
        }
        // Shizuku authorization is a deliberate user action: the dialog must be answered on the phone, so it gets
        // a button rather than being raised automatically at startup (measured: an automatic request was dismissed
        // before a person could answer it).
        val grant = Button(this).apply {
            text = "请求 Shizuku 授权"
            styleButton(this)
            setOnClickListener {
                status.text = "asking Shizuku…"
                Thread {
                    val o = runCatching { ShizukuBridge(applicationContext, runtime.prefix).probeAndRecord(tryRequest = true) }.getOrNull()
                    runOnUiThread {
                        status.text = if (o == null) "Shizuku probe failed (see logcat tag dsh-shell)"
                        else "installed=" + o.optBoolean("installed") + " binder=" + o.optBoolean("binder") +
                            " permission=" + o.optString("permission") + " usable=" + o.optBoolean("usable") +
                            (if (o.optBoolean("usable")) "\nproof: " + o.optString("proof").replace("\n", " ")
                             else "\n（若弹出授权框请点“允许”，然后再点一次这个按钮）")
                    }
                }.start()
            }
        }
        status = TextView(this).apply { textSize = 12f; setTextColor(0xFFB8B8C2.toInt()); text = "正在启动宿主…" }
        webHost = FrameLayout(this)
        // Debug builds expose the WebView to Chrome DevTools over adb. This is deliberate observability, not a
        // convenience: the last blocker was a modal inside the page that uiautomator could not see and tap
        // automation could not hit. With CDP we can read the real DOM text and click by label over adb, with no
        // screenshot and no coordinate guessing. Release builds keep the platform default (disabled).
        if ((applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            WebView.setWebContentsDebuggingEnabled(true)
        }

        panel.addView(status, LinearLayout.LayoutParams(-1, -2))
        panel.addView(restart, LinearLayout.LayoutParams(-1, -2))
        panel.addView(pipelineBtn, LinearLayout.LayoutParams(-1, -2))
        panel.addView(grant, LinearLayout.LayoutParams(-1, -2))
        this.panel = panel

        val column = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        column.addView(panel, LinearLayout.LayoutParams(-1, -2))
        column.addView(webHost, LinearLayout.LayoutParams(-1, 0, 1f))

        val toggle = TextView(this).apply {
            text = "⋯"
            textSize = 16f
            alpha = 0.3f
            setPadding(28, 6, 28, 6)
            setOnClickListener {
                panel.visibility = if (panel.visibility == View.VISIBLE) View.GONE else View.VISIBLE
            }
        }
        root.addView(column, FrameLayout.LayoutParams(-1, -1))
        val toggleLp = FrameLayout.LayoutParams(-2, -2, android.view.Gravity.BOTTOM or android.view.Gravity.START)
        toggleLp.bottomMargin = 10
        toggleLp.leftMargin = 10
        root.addView(toggle, toggleLp)
        setContentView(root)

        // Edge-to-edge is the default for newer targets; reserve the system-bar insets so the shell header is not
        // drawn under the clock (measured from the user's screenshot).
        if (android.os.Build.VERSION.SDK_INT >= 30) window.setDecorFitsSystemWindows(false)
        root.setOnApplyWindowInsetsListener { v, insets ->
            if (android.os.Build.VERSION.SDK_INT >= 30) {
                val bars = insets.getInsets(android.view.WindowInsets.Type.systemBars() or android.view.WindowInsets.Type.displayCutout())
                v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            } else {
                @Suppress("DEPRECATION")
                v.setPadding(insets.systemWindowInsetLeft, insets.systemWindowInsetTop, insets.systemWindowInsetRight, insets.systemWindowInsetBottom)
            }
            insets
        }
        root.requestApplyInsets()

        // API 33+: without this the ongoing notice is suppressed and ROMs may downgrade the service.
        if (android.os.Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission("android.permission.POST_NOTIFICATIONS") != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf("android.permission.POST_NOTIFICATIONS"), 9001)
        }

        HostService.start(this)
        // Before the DSH host finishes unpacking, show the shell's own diagnostics page; it also carries the module
        // self-test line the acceptance gate reads. Replaced as soon as HostService reports the real URL.
        webHost.postDelayed({ if (loadedUrl == null) web?.loadUrl("http://127.0.0.1:8799/") }, 1500)
    }

    override fun onStart() {
        super.onStart()
        ensureWeb()
        if (!bound) {
            bound = bindService(Intent(this, HostService::class.java), connection, Context.BIND_AUTO_CREATE)
        }
    }

    /** One exit reminder per launch, then Back exits.
     *
     *  Overriding onBackPressed alone was not enough: with a focused WebView the key event is consumed by the page
     *  before the Activity sees it (measured: the dialog never appeared). dispatchKeyEvent sees it first.
     *  The dialog says the host keeps running, because leaving this screen does not stop the node process. */
    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (event.keyCode == KeyEvent.KEYCODE_BACK && event.action == KeyEvent.ACTION_UP) {
            val prefs = getSharedPreferences("dsh-shell", MODE_PRIVATE)
            if (prefs.getBoolean("skipExitConfirm", false)) {
                finish()
                return true
            }
            Log.i(HostService.TAG, "back pressed (exitAsked=$exitAsked)")
            if (!exitAsked) {
                exitAsked = true
                showExitDialog()
                return true
            }
            finish()
            return true
        }
        return super.dispatchKeyEvent(event)
    }

    /** One reminder, with a "do not remind again" switch. Back while the dialog is open dismisses it and stays in
     *  the app (the platform dialog's own behaviour); the next Back exits, so the dialog never traps the user. */
    private fun showExitDialog() {
        val prefs = getSharedPreferences("dsh-shell", MODE_PRIVATE)
        val check = CheckBox(this).apply {
            text = "下次不再提醒"
            setTextColor(0xFFB8B8C2.toInt())
            setPadding(0, 8, 0, 0)
        }
        val holder = FrameLayout(this).apply {
            setPadding(56, 8, 56, 0)
            addView(check)
        }
        android.app.AlertDialog.Builder(this)
            .setTitle("退出 DSH 界面？")
            .setMessage("宿主和终端仍在后台运行，正在跑的任务不会停。")
            .setView(holder)
            .setPositiveButton("退出界面") { _, _ ->
                prefs.edit().putBoolean("skipExitConfirm", check.isChecked).apply()
                finish()
            }
            .setNegativeButton("留在应用") { _, _ ->
                prefs.edit().putBoolean("skipExitConfirm", check.isChecked).apply()
            }
            .show()
    }

    override fun onStop() {
        if (bound) {
            runCatching { unbindService(connection) }
            bound = false
        }
        service?.removeListener(listener)
        service = null
        // The host lives in HostService; the WebView is pure UI and it is the biggest single memory item in this
        // process (measured on P30: ~75 MB of PSS with WebViews=1 even while backgrounded). On a 6 GB phone that
        // also holds WeChat/WeCom/NetEase and has swap nearly full, keeping that renderer alive buys nothing.
        // Recreating it on return costs a page load; localStorage and the server session make that acceptable.
        destroyWeb()
        super.onStop()
    }

    override fun onResume() {
        super.onResume()
        // Re-probe the privileged tier: after Shizuku is restarted the cached tier.json would otherwise keep saying
        // "ordinary" until a cold start, making a successful restore look like a failure. Binder work off the UI thread.
        Thread {
            try {
                ShizukuBridge(applicationContext, runtime.prefix).probeAndRecord(tryRequest = false)
            } catch (e: Exception) {
                Log.i(HostService.TAG, "shizuku re-probe on resume failed: ${e.message}")
            }
        }.start()
    }

    private fun render(state: HostService.State) {
        if (state.failure != null) {
            status.text = "启动失败：" + state.failure
            if (::panel.isInitialized) panel.visibility = View.VISIBLE
            return
        }
        if (state.url == null) {
            status.text = "启动中：" + state.stage
            return
        }
        status.text = "DSH web: " + state.url
        if (loadedUrl != state.url) {
            loadedUrl = state.url
            web?.loadUrl(state.url)
            if (::panel.isInitialized) panel.visibility = View.GONE
            askToIgnoreBatteryOptimizations()
        }
    }

    /** Create the WebView on demand. It is destroyed in onStop, so a backgrounded app holds no renderer at all. */
    private fun ensureWeb() {
        if (web != null) return
        val w = WebView(this)
        w.settings.javaScriptEnabled = true
        // DSH's web app keeps its UI state in localStorage. The platform default is OFF, which made every snapshot
        // store fail with "Cannot read properties of null (reading 'getItem')" and made the preview modal reappear.
        w.settings.domStorageEnabled = true
        w.settings.databaseEnabled = true
        w.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
                injectBridgeUrl(view)
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                injectBridgeUrl(view)
                installUiShims(view)
                webHost.postDelayed({ installUiShims(web) }, 2500)
            }
        }
        webHost.addView(w, FrameLayout.LayoutParams(-1, -1))
        web = w
        val target = loadedUrl ?: "http://127.0.0.1:8799/"
        w.loadUrl(target)
    }

    private fun destroyWeb() {
        val w = web ?: return
        web = null
        runCatching {
            w.stopLoading()
            (w.parent as? android.view.ViewGroup)?.removeView(w)
            w.removeAllViews()
            w.loadUrl("about:blank")
            w.clearHistory()
            w.clearCache(true)
            w.destroy()
        }
        webHost.removeAllViews()
    }

    private fun injectBridgeUrl(view: WebView?) {
        val port = service?.state()?.bridgePort ?: -1
        if (view == null || port <= 0) return
        val js = "window.__DSH_PHONE_BRIDGE__='http://127.0.0.1:" + port + "'"
        runCatching { view.evaluateJavascript(js, null) }
    }

    /** Small page shims that belong to the shell, not to DSH:
     *
     *   * close the preview-version notice automatically (it reappears after a storage clear because its ack lives
     *     in the profile patch, which is restored on every boot);
     *   * compact the token footer from "11.5K tok·cache hit 97%" to "11.5K·97%" in portrait.
     *  Both are text/DOM level, so they survive DSH upgrades that keep the same wording. */
    /** DSH-ish native chrome: dark pill buttons instead of the platform's default raised light buttons. */
    private fun styleButton(b: Button) {
        b.setTextColor(0xFFEDEDF2.toInt())
        b.textSize = 13f
        b.background = android.graphics.drawable.GradientDrawable().apply {
            cornerRadius = 28f
            setColor(0xFF26262C.toInt())
            setStroke(2, 0xFF3A3A44.toInt())
        }
        b.setPadding(28, 0, 28, 0)
        b.minHeight = 0
        b.minimumHeight = 0
    }

    private fun installUiShims(view: WebView?) {
        val w = view ?: return
        val js = """
            (function () {
              if (window.__dshUiShim) return 'already';
              window.__dshUiShim = true;
              function closeNotice() {
                try {
                  if (document.body && document.body.innerText.indexOf('预览版说明') >= 0) {
                    var bs = document.querySelectorAll('button');
                    for (var i = 0; i < bs.length; i++) {
                      if ((bs[i].textContent || '').trim() === '继续') { bs[i].click(); break; }
                    }
                  }
                } catch (e) {}
              }
              function compactTokens() {
                try {
                  var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null, false);
                  var re = /(\d[\d.]*[KM]?)\s*tok\s*[·•]\s*缓存命中\s*(\d+)%/;
                  var n;
                  while ((n = walker.nextNode())) {
                    var s = n.nodeValue;
                    if (s && s.indexOf('tok') >= 0) {
                      var t = s.replace(re, function (_, a, b) { return a + '·' + b + '%'; });
                      if (t !== s) n.nodeValue = t;
                    }
                  }
                } catch (e) {}
              }
              function compactFooterElements() {
                try {
                  var els = document.querySelectorAll('[class*="_label"]');
                  for (var i = 0; i < els.length; i++) {
                    var el = els[i];
                    var txt = el.textContent || '';
                    if (txt.indexOf('tok') < 0 || txt.indexOf('缓存命中') < 0) continue;
                    var w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, null, false);
                    var n;
                    while ((n = w.nextNode())) {
                      var s = n.nodeValue || '';
                      var t = s.replace(/(\d[\d.]*[KM]?)\s*tok/g, function (_, a) { return a; })
                        .replace(/缓存命中\s*(\d+)%/g, function (_, b) { return b + '%'; });
                      if (t !== s) n.nodeValue = t;
                    }
                  }
                } catch (e) {}
              }
              closeNotice(); compactTokens(); compactFooterElements();
              if (!window.__dshUiTimer) {
                window.__dshUiTimer = setInterval(function () { closeNotice(); compactTokens(); compactFooterElements(); }, 1500);
              }
              return 'ok';
            })()
        """.trimIndent()
        runCatching { w.evaluateJavascript(js, null) }
    }

    private fun askToIgnoreBatteryOptimizations() {
        if (batteryAsked) return
        batteryAsked = true
        try {
            val pm = getSystemService(POWER_SERVICE) as android.os.PowerManager
            if (pm.isIgnoringBatteryOptimizations(packageName)) return
            val i = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)
            i.data = android.net.Uri.parse("package:" + packageName)
            startActivity(i)
        } catch (e: Exception) {
            Log.i(HostService.TAG, "battery exemption not offered: ${e.message}")
        }
    }
}
