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
import android.webkit.WebChromeClient
import android.webkit.ValueCallback
import android.net.Uri
import android.widget.Button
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
    private val SHELL_PANEL_URL = "http://127.0.0.1:8799/"

    private var service: HostService? = null
    private var bound = false
    /** URL the current WebView was last told to load. Null means "no page yet", which is different from a stale URL. */
    private var pageUrl: String? = null
    private var loadAttempts = 0
    private var pageLoading = false
    /** Pending WebView file chooser. Must be answered exactly once (value or null) or the page's picker stays stuck. */
    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private val FILE_CHOOSER_REQUEST = 7101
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
        webHost.postDelayed({ if (pageUrl == null) showUrl(SHELL_PANEL_URL) }, 1500)
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == FILE_CHOOSER_REQUEST) {
            val callback = filePathCallback
            filePathCallback = null
            if (callback != null) {
                val uris = ArrayList<Uri>()
                if (resultCode == RESULT_OK && data != null) {
                    val clip = data.clipData
                    if (clip != null) {
                        for (i in 0 until clip.itemCount) clip.getItemAt(i)?.uri?.let { uris.add(it) }
                    } else {
                        data.data?.let { uris.add(it) }
                    }
                }
                callback.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
            }
            return
        }
        super.onActivityResult(requestCode, resultCode, data)
    }

    override fun onStart() {
        super.onStart()
        ensureWeb()
        if (!bound) {
            bound = bindService(Intent(this, HostService::class.java), connection, Context.BIND_AUTO_CREATE)
        }
    }

    /** Back exits immediately: the shell is a viewport, the host keeps running as a foreground service. */
    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (event.keyCode == KeyEvent.KEYCODE_BACK && event.action == KeyEvent.ACTION_UP) {
            finish()
            return true
        }
        return super.dispatchKeyEvent(event)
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
            // A relaunch while the host is still unpacking must not sit on a dead URL from the previous process;
            // show the live diagnostics page instead of an empty renderer.
            if (pageUrl == null) showUrl(SHELL_PANEL_URL)
            return
        }
        status.text = "DSH web: " + state.url
        if (pageUrl != state.url) {
            showUrl(state.url)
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
                pageLoading = true
                injectBridgeUrl(view)
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                pageLoading = false
                injectBridgeUrl(view)
                installUiShims(view)
                loadAttempts = 0
                armPageWatchdog(9000)
                webHost.postDelayed({ installUiShims(web) }, 2500)
            }

            override fun onReceivedError(
                view: WebView?,
                request: android.webkit.WebResourceRequest?,
                error: android.webkit.WebResourceError?,
            ) {
                if (request?.isForMainFrame == true) retryPage()
            }

            override fun onReceivedHttpError(
                view: WebView?,
                request: android.webkit.WebResourceRequest?,
                response: android.webkit.WebResourceResponse?,
            ) {
                if (request?.isForMainFrame == true && (response?.statusCode ?: 0) >= 500) retryPage()
            }

            /** A crashed renderer leaves a real blank surface; the only recovery is a fresh WebView. */
            override fun onRenderProcessGone(
                view: WebView?,
                detail: android.webkit.RenderProcessGoneDetail?,
            ): Boolean {
                destroyWeb()
                ensureWeb()
                return true
            }
        }
        w.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView?,
                callback: ValueCallback<Array<Uri>>?,
                params: FileChooserParams?,
            ): Boolean {
                // The page is waiting for exactly one answer. A second chooser must cancel the first, otherwise the
                // earlier callback leaks and the composer stays stuck on "uploading".
                filePathCallback?.onReceiveValue(null)
                filePathCallback = callback
                val multiple = params?.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE
                val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "*/*"
                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple)
                }
                return try {
                    startActivityForResult(Intent.createChooser(intent, "选择文件"), FILE_CHOOSER_REQUEST)
                    true
                } catch (e: Throwable) {
                    filePathCallback = null
                    callback?.onReceiveValue(null)
                    false
                }
            }
        }
        webHost.addView(w, FrameLayout.LayoutParams(-1, -1))
        web = w
        showUrl(service?.state()?.url ?: SHELL_PANEL_URL)
    }

    /** Point the current WebView at a URL and arm the blank-page watchdog. */
    private fun showUrl(url: String) {
        pageUrl = url
        loadAttempts = 0
        web?.loadUrl(url)
        armPageWatchdog(9000)
    }

    private val pageWatchdog = object : Runnable {
        override fun run() = checkPageAlive()
    }

    private fun armPageWatchdog(delayMs: Long) {
        webHost.removeCallbacks(pageWatchdog)
        webHost.postDelayed(pageWatchdog, delayMs)
    }

    /**
     * A WebView can finish "loading" on an error page, a 401, or a half-booted host: the renderer stays white/black
     * with no visible error, and nothing retries because the URL never changed. Measure the rendered text instead of
     * trusting onPageFinished; reload the current target (or the diagnostics page while the host is booting).
     */
    private fun checkPageAlive() {
        val w = web ?: return
        // A slow first paint (host still booting on a loaded phone) must not be mistaken for a blank window: reloading
        // mid-load restarts the very load we are waiting for. Give it another window instead.
        if (pageLoading) {
            armPageWatchdog(6000)
            return
        }
        val target = service?.state()?.url
        w.evaluateJavascript(
            "(function(){try{return (document.body&&document.body.innerText||'').length}catch(e){return 0}})()",
        ) { value ->
            val textLength = value?.trim('"')?.toIntOrNull() ?: 0
            if (textLength >= 20) return@evaluateJavascript
            if (target != null && loadAttempts < 6) {
                loadAttempts += 1
                w.loadUrl(target)
                armPageWatchdog(minOf(4000L * loadAttempts, 15000L))
            } else if (target == null && pageUrl != SHELL_PANEL_URL) {
                showUrl(SHELL_PANEL_URL)
            }
        }
    }

    private fun retryPage() {
        val target = service?.state()?.url ?: pageUrl ?: return
        if (loadAttempts >= 6) return
        loadAttempts += 1
        web?.loadUrl(target)
        armPageWatchdog(minOf(4000L * loadAttempts, 15000L))
    }

    private fun destroyWeb() {
        val w = web ?: return
        web = null
        pageUrl = null
        loadAttempts = 0
        pageLoading = false
        webHost.removeCallbacks(pageWatchdog)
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
              function enterIsNewline() {
                if (window.__dshEnterShim) return;
                window.__dshEnterShim = true;
                document.addEventListener('keydown', function (e) {
                  if (e.key !== 'Enter' || e.isComposing) return;
                  var t = e.target;
                  if (!t || !t.getAttribute) return;
                  var editable = t.getAttribute('contenteditable') === 'true' || t.tagName === 'TEXTAREA';
                  if (!editable) return;
                  if (e.__dshNewline || e.shiftKey) return;
                  e.preventDefault();
                  e.stopImmediatePropagation();
                  // Re-dispatch as Shift+Enter: the editor (Lexical) inserts a line break itself, so its state stays
                  // consistent, while the composer's send handler sees Shift and does not send.
                  var ev = new KeyboardEvent('keydown', {
                    key: 'Enter', code: 'Enter', keyCode: 13, which: 13,
                    shiftKey: true, bubbles: true, cancelable: true,
                  });
                  ev.__dshNewline = true;
                  t.dispatchEvent(ev);
                }, true);
              }
              enterIsNewline();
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
