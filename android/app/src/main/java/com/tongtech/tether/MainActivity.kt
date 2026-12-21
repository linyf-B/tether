package com.tongtech.tether

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import com.tongtech.tether.databinding.ActivityMainBinding
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity() {
    private lateinit var binding: ActivityMainBinding
    private lateinit var web: WebView

    private var speechBridge: SpeechBridge? = null
    private var pendingSpeechStart = false
    private var audioPermissionDeniedOnce = false
    private var lastBackPress = 0L
    private var pendingFileCallback: ValueCallback<Array<Uri>>? = null

    private val resolverExec = Executors.newSingleThreadExecutor()
    private val mainHandler = Handler(Looper.getMainLooper())

    private var currentBase: String? = null
    private var loadingUrl: String? = null
    private var retryDelayMs = 2000
    private var reloadScheduled = false
    private var mainFrameFailed = false
    private var errorToastShown = false

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val cb = pendingFileCallback
        pendingFileCallback = null
        if (cb == null) return@registerForActivityResult
        if (result.resultCode != RESULT_OK) {
            cb.onReceiveValue(null)
            return@registerForActivityResult
        }
        val data = result.data
        val uris = mutableListOf<Uri>()
        if (data?.clipData != null) {
            for (i in 0 until data.clipData!!.itemCount) {
                uris.add(data.clipData!!.getItemAt(i).uri)
            }
        } else if (data?.data != null) {
            uris.add(data.data!!)
        }
        cb.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
    }

    private val audioPermission = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) permissionCallback@{ granted ->
        if (!pendingSpeechStart) return@permissionCallback
        pendingSpeechStart = false
        if (granted) speechBridge?.start()
        else {
            audioPermissionDeniedOnce = true
            Toast.makeText(this, R.string.need_mic, Toast.LENGTH_LONG).show()
        }
    }

    /** WebView `TetherSpeech` 桥：命名内部类 + [JavascriptInterface]，与 PairActivity 写法一致。 */
    private inner class TetherSpeechJs(private val speech: SpeechBridge) {
        @JavascriptInterface
        fun available(): Boolean = speech.available()

        @JavascriptInterface
        fun start() {
            val act = this@MainActivity
            when {
                ContextCompat.checkSelfPermission(
                    act,
                    Manifest.permission.RECORD_AUDIO
                ) == PackageManager.PERMISSION_GRANTED -> speech.start()

                ActivityCompat.shouldShowRequestPermissionRationale(
                    act,
                    Manifest.permission.RECORD_AUDIO
                ) -> {
                    pendingSpeechStart = true
                    runOnUiThread { audioPermission.launch(Manifest.permission.RECORD_AUDIO) }
                }

                audioPermissionDeniedOnce -> runOnUiThread {
                    Toast.makeText(act, R.string.need_mic_settings, Toast.LENGTH_LONG).show()
                    act.openAppSettings()
                }

                else -> {
                    pendingSpeechStart = true
                    runOnUiThread { audioPermission.launch(Manifest.permission.RECORD_AUDIO) }
                }
            }
        }

        @JavascriptInterface
        fun stop() = speech.stop()
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)

        val url = Prefs.getConsoleUrl(this)
        if (url.isNullOrBlank()) {
            startActivity(Intent(this, PairActivity::class.java))
            finish()
            return
        }

        web = binding.webView
        val settings = web.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.databaseEnabled = true
        settings.mediaPlaybackRequiresUserGesture = false
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
        settings.cacheMode = WebSettings.LOAD_DEFAULT
        settings.userAgentString = settings.userAgentString + " TetherAndroid/0.1"

        // 原生语音识别桥（比 WebView 的 Web Speech API 可靠）
        val speech = SpeechBridge(this) { json ->
            runOnUiThread {
                web.evaluateJavascript(
                    "window.__tetherSpeech && window.__tetherSpeech($json)",
                    null
                )
            }
        }
        speechBridge = speech
        web.addJavascriptInterface(TetherSpeechJs(speech), "TetherSpeech")

        web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val u = request.url ?: return false
                return if (u.scheme == "http" || u.scheme == "https") {
                    false
                } else {
                    true
                }
            }

            override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                binding.progress.visibility = View.VISIBLE
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                binding.progress.visibility = View.GONE
                retryDelayMs = 2000
                mainFrameFailed = false
                errorToastShown = false
            }

            override fun onReceivedError(
                view: WebView,
                request: WebResourceRequest,
                error: WebResourceError
            ) {
                if (!request.isForMainFrame) return
                if (error.errorCode == -11) return // WebViewClient.ERROR_CANCELED (not public in SDK)
                mainFrameFailed = true
                if (!errorToastShown) {
                    errorToastShown = true
                    Toast.makeText(
                        this@MainActivity,
                        "连接中断，正在自动查找新地址…",
                        Toast.LENGTH_SHORT
                    ).show()
                }
                scheduleResolveReload()
            }

            override fun onReceivedHttpError(
                view: WebView,
                request: WebResourceRequest,
                errorResponse: WebResourceResponse
            ) {
                if (!request.isForMainFrame) return
                if (errorResponse.statusCode < 400) return
                mainFrameFailed = true
                if (!errorToastShown) {
                    errorToastShown = true
                    Toast.makeText(
                        this@MainActivity,
                        "连接中断，正在自动查找新地址…",
                        Toast.LENGTH_SHORT
                    ).show()
                }
                scheduleResolveReload()
            }
        }
        web.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                binding.progress.visibility = if (newProgress in 1..99) View.VISIBLE else View.GONE
            }

            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                pendingFileCallback?.onReceiveValue(null)
                pendingFileCallback = filePathCallback
                val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "*/*"
                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                    val accept = fileChooserParams?.acceptTypes?.firstOrNull { it.isNotBlank() }
                    if (!accept.isNullOrBlank() && accept != "*/*") type = accept
                }
                fileChooserLauncher.launch(Intent.createChooser(intent, getString(R.string.app_name)))
                return true
            }
        }

        resolveAndLoad(first = true)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (web.canGoBack()) {
                    web.goBack()
                    return
                }
                web.evaluateJavascript(
                    "(window.__tetherOnBack && window.__tetherOnBack()) === true"
                ) { raw ->
                    runOnUiThread {
                        val handled = raw?.trim()?.removeSurrounding("\"")
                            ?.equals("true", ignoreCase = true) == true
                        if (handled) return@runOnUiThread
                        val now = System.currentTimeMillis()
                        if (now - lastBackPress > 2000) {
                            lastBackPress = now
                            Toast.makeText(
                                this@MainActivity,
                                R.string.press_back_again,
                                Toast.LENGTH_SHORT
                            ).show()
                        } else {
                            finish()
                        }
                    }
                }
            }
        })
    }

    override fun onResume() {
        super.onResume()
        if (mainFrameFailed) scheduleResolveReload()
        Thread {
            try {
                val token = Prefs.getToken(this@MainActivity) ?: return@Thread
                if (token.isBlank()) return@Thread
                val latest = AddrSync.fetchLatestBase(token)
                val saved = Prefs.getBase(this@MainActivity)
                if (latest != null && latest != saved && AddrSync.probe(latest, token)) {
                    runOnUiThread {
                        Prefs.saveResolved(this@MainActivity, latest, token)
                    }
                }
            } catch (_: Exception) { /* */ }
        }.start()
    }

    override fun onDestroy() {
        resolverExec.shutdown()
        super.onDestroy()
    }

    private fun scheduleResolveReload() {
        if (reloadScheduled) return
        reloadScheduled = true
        val delay = retryDelayMs
        retryDelayMs = minOf(retryDelayMs * 2, 30000)
        mainHandler.postDelayed({
            reloadScheduled = false
            resolveAndLoad(first = false)
        }, delay.toLong())
    }

    private fun resolveAndLoad(first: Boolean) {
        resolverExec.execute {
            val token = Prefs.getToken(this) ?: ""
            if (token.isBlank()) {
                runOnUiThread {
                    val fallback = Prefs.getConsoleUrl(this) ?: return@runOnUiThread
                    loadUrlIfNeeded(fallback, first)
                }
                return@execute
            }

            val cands = listOfNotNull(Prefs.getBase(this)) + Prefs.getCandidates(this)
            val latest = AddrSync.fetchLatestBase(token)
            val ordered = (listOfNotNull(latest) + cands).distinct()

            var base: String? = null
            for (c in ordered) {
                if (AddrSync.probe(c, token)) {
                    base = c.trimEnd('/')
                    break
                }
            }

            if (base != null) {
                Prefs.saveResolved(this, base, token)
                val fromPair = AddrSync.fetchPairCandidates(base, token)
                Prefs.addCandidates(this, fromPair)
            }

            runOnUiThread {
                if (base != null && token.isNotBlank()) {
                    val loadUrl = "${base}/?token=${Uri.encode(token)}"
                    loadUrlIfNeeded(loadUrl, first)
                } else {
                    Toast.makeText(this, "正在查找新地址…", Toast.LENGTH_SHORT).show()
                    val fallback = Prefs.getConsoleUrl(this) ?: return@runOnUiThread
                    loadUrlIfNeeded(fallback, first)
                }
            }
        }
    }

    private fun loadUrlIfNeeded(url: String, first: Boolean) {
        if (!first && url == loadingUrl) return
        val uri = Uri.parse(url)
        currentBase = uri.scheme?.let { "${it}://${uri.authority}" }?.trimEnd('/')
        loadingUrl = url
        web.loadUrl(url)
    }

    private fun openAppSettings() {
        startActivity(
            Intent(
                Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.fromParts("package", packageName, null)
            )
        )
    }

}