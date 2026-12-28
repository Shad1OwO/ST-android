package io.github.sanitised.st

import android.annotation.SuppressLint
import android.app.Activity
import android.content.ContentValues
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL

class StWebViewActivity : ComponentActivity() {
    companion object {
        const val EXTRA_PORT = "io.github.sanitised.st.extra.WEBVIEW_PORT"
        private const val BACK_EXIT_WINDOW_MS = 2_000L
        private const val BRIDGE_NAME = "STAndroidBridge"

        /**
         * Hooks `<a download href="blob:...">` and `data:` downloads so SillyTavern exports
         * (character cards, chats, presets, World Info, backups) save cleanly via native Android storage.
         */
        private val BLOB_DOWNLOAD_HOOK_JS = """
            (function() {
                if (window.__stAndroidDownloadHooked) return;
                window.__stAndroidDownloadHooked = true;
                var origClick = HTMLAnchorElement.prototype.click;
                HTMLAnchorElement.prototype.click = function() {
                    try {
                        var href = this.getAttribute('href') || this.href || '';
                        var hasDownload = this.hasAttribute('download');
                        if (hasDownload && (href.startsWith('blob:') || href.startsWith('data:'))) {
                            var filename = this.getAttribute('download') || 'sillytavern-export';
                            if (href.startsWith('data:')) {
                                var commaIdx = href.indexOf(',');
                                if (commaIdx > 0) {
                                    var meta = href.slice(5, commaIdx);
                                    var mime = meta.split(';')[0] || 'application/octet-stream';
                                    var payload = href.slice(commaIdx + 1);
                                    var b64 = meta.indexOf(';base64') >= 0 ? payload : btoa(unescape(decodeURIComponent(payload)));
                                    window.$BRIDGE_NAME.saveBase64File(filename, mime, b64);
                                    return;
                                }
                            } else {
                                fetch(href).then(function(r) { return r.blob(); }).then(function(blob) {
                                    var reader = new FileReader();
                                    reader.onloadend = function() {
                                        var dataUrl = String(reader.result || '');
                                        var idx = dataUrl.indexOf(',');
                                        if (idx > 0) {
                                            var b64 = dataUrl.slice(idx + 1);
                                            window.$BRIDGE_NAME.saveBase64File(filename, blob.type || 'application/octet-stream', b64);
                                        }
                                    };
                                    reader.readAsDataURL(blob);
                                }).catch(function(err) {
                                    console.error('STAndroid blob download error:', err);
                                });
                                return;
                            }
                        }
                    } catch (e) {
                        console.error('STAndroid download hook error:', e);
                    }
                    return origClick.apply(this, arguments);
                };
            })();
        """.trimIndent()
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private lateinit var webView: WebView
    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private var lastBackPressedMs: Long = 0L

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val callback = filePathCallback
        filePathCallback = null
        if (callback == null) return@registerForActivityResult
        if (result.resultCode != Activity.RESULT_OK) {
            callback.onReceiveValue(null)
            return@registerForActivityResult
        }
        val data = result.data
        val uris = extractSelectedUris(data)
        callback.onReceiveValue(uris)
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = Color.TRANSPARENT
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }

        val port = intent.getIntExtra(EXTRA_PORT, DEFAULT_PORT).takeIf { it in 1..65535 } ?: DEFAULT_PORT
        val targetUrl = "http://127.0.0.1:$port/"

        val container = FrameLayout(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.parseColor("#111318"))
        }

        webView = WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.parseColor("#111318"))
            isFocusable = true
            isFocusableInTouchMode = true
        }

        // Respect system bars, display cutouts, and software keyboard (IME) so mobile chat input stays visible.
        ViewCompat.setOnApplyWindowInsetsListener(container) { view, windowInsets ->
            val barsAndCutout = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            val ime = windowInsets.getInsets(WindowInsetsCompat.Type.ime())
            view.setPadding(
                barsAndCutout.left,
                barsAndCutout.top,
                barsAndCutout.right,
                maxOf(barsAndCutout.bottom, ime.bottom)
            )
            WindowInsetsCompat.CONSUMED
        }

        configureWebView(webView)
        container.addView(webView)
        setContentView(container)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) {
                    webView.goBack()
                    return
                }
                val now = System.currentTimeMillis()
                if (now - lastBackPressedMs <= BACK_EXIT_WINDOW_MS) {
                    finish()
                } else {
                    lastBackPressedMs = now
                    Toast.makeText(
                        this@StWebViewActivity,
                        getString(R.string.webview_press_back_again),
                        Toast.LENGTH_SHORT
                    ).show()
                }
            }
        })

        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState)
        } else {
            webView.loadUrl(targetUrl)
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView(view: WebView) {
        val cookieManager = CookieManager.getInstance()
        cookieManager.setAcceptCookie(true)
        cookieManager.setAcceptThirdPartyCookies(view, true)

        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            allowFileAccess = true
            allowContentAccess = true
            javaScriptCanOpenWindowsAutomatically = true
            mediaPlaybackRequiresUserGesture = false
            useWideViewPort = true
            loadWithOverviewMode = true
            builtInZoomControls = false
            displayZoomControls = false
            mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            cacheMode = WebSettings.LOAD_DEFAULT
        }

        view.addJavascriptInterface(AndroidDownloadBridge(), BRIDGE_NAME)

        view.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val uri = request?.url ?: return false
                val host = uri.host?.lowercase().orEmpty()
                // Keep all local SillyTavern URLs inside WebView; send external http(s) links to browser.
                if (host == "127.0.0.1" || host == "localhost" || host == "::1") {
                    return false
                }
                val scheme = uri.scheme?.lowercase().orEmpty()
                if (scheme == "http" || scheme == "https") {
                    runCatching {
                        startActivity(Intent(Intent.ACTION_VIEW, uri))
                    }
                    return true
                }
                return false
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                view?.evaluateJavascript(BLOB_DOWNLOAD_HOOK_JS, null)
            }
        }

        view.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                this@StWebViewActivity.filePathCallback?.onReceiveValue(null)
                this@StWebViewActivity.filePathCallback = filePathCallback

                val allowMultiple = fileChooserParams?.mode == FileChooserParams.MODE_OPEN_MULTIPLE
                val rawAcceptTokens = fileChooserParams?.acceptTypes
                    .orEmpty()
                    .flatMap { it.split(',') }
                    .map { it.trim() }
                    .filter { it.isNotEmpty() }

                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "*/*"
                    if (allowMultiple) {
                        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                    }
                    // Only narrow MIME types when every token is an explicit MIME type;
                    // mixed lists like "image/png,.json,.charx" stay "*/*" so all formats stay pickable.
                    if (rawAcceptTokens.isNotEmpty() && rawAcceptTokens.all { it.contains('/') }) {
                        if (rawAcceptTokens.size == 1) {
                            type = rawAcceptTokens.first()
                        } else {
                            putExtra(Intent.EXTRA_MIME_TYPES, rawAcceptTokens.toTypedArray())
                        }
                    }
                }

                return try {
                    fileChooserLauncher.launch(intent)
                    true
                } catch (_: Exception) {
                    this@StWebViewActivity.filePathCallback?.onReceiveValue(null)
                    this@StWebViewActivity.filePathCallback = null
                    false
                }
            }

            override fun onPermissionRequest(request: PermissionRequest?) {
                // Only grant audio/media capture requests originating from local SillyTavern.
                val originHost = request?.origin?.host?.lowercase().orEmpty()
                if (originHost == "127.0.0.1" || originHost == "localhost") {
                    request?.grant(request.resources)
                } else {
                    request?.deny()
                }
            }
        }

        view.setDownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
            if (url.isNullOrBlank()) return@setDownloadListener
            val filename = sanitizeFilename(
                URLUtil.guessFileName(url, contentDisposition, mimeType)
            )
            if (url.startsWith("http://") || url.startsWith("https://")) {
                val cookies = CookieManager.getInstance().getCookie(url)
                downloadHttpFileToDownloads(
                    url = url,
                    filename = filename,
                    mimeType = mimeType ?: "application/octet-stream",
                    userAgent = userAgent,
                    cookies = cookies
                )
            }
        }
    }

    private fun extractSelectedUris(data: Intent?): Array<Uri>? {
        if (data == null) return null
        val clipData = data.clipData
        if (clipData != null && clipData.itemCount > 0) {
            val list = mutableListOf<Uri>()
            for (i in 0 until clipData.itemCount) {
                clipData.getItemAt(i)?.uri?.let { list += it }
            }
            if (list.isNotEmpty()) return list.toTypedArray()
        }
        val single = data.data
        return if (single != null) arrayOf(single) else null
    }

    private fun downloadHttpFileToDownloads(
        url: String,
        filename: String,
        mimeType: String,
        userAgent: String?,
        cookies: String?
    ) {
        scope.launch {
            val result = runCatching {
                val connection = (URL(url).openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    connectTimeout = 20_000
                    readTimeout = 60_000
                    if (!userAgent.isNullOrBlank()) setRequestProperty("User-Agent", userAgent)
                    if (!cookies.isNullOrBlank()) setRequestProperty("Cookie", cookies)
                }
                try {
                    val code = connection.responseCode
                    if (code !in 200..299) {
                        throw IllegalStateException("HTTP $code")
                    }
                    val bytes = connection.inputStream.use { it.readBytes() }
                    saveBytesToDownloads(filename, mimeType, bytes)
                } finally {
                    connection.disconnect()
                }
            }
            notifyDownloadResult(filename, result)
        }
    }

    private inner class AndroidDownloadBridge {
        @JavascriptInterface
        fun saveBase64File(filename: String?, mimeType: String?, base64Data: String?) {
            if (base64Data.isNullOrBlank()) return
            val safeName = sanitizeFilename(filename?.takeIf { it.isNotBlank() } ?: "sillytavern-export")
            val safeMime = mimeType?.takeIf { it.isNotBlank() } ?: "application/octet-stream"
            scope.launch {
                val result = runCatching {
                    val bytes = Base64.decode(base64Data, Base64.DEFAULT)
                    saveBytesToDownloads(safeName, safeMime, bytes)
                }
                notifyDownloadResult(safeName, result)
            }
        }
    }

    private suspend fun notifyDownloadResult(filename: String, result: Result<Unit>) {
        withContext(Dispatchers.Main) {
            val msg = result.fold(
                onSuccess = { getString(R.string.webview_download_saved, filename) },
                onFailure = { getString(R.string.webview_download_failed, it.message ?: getString(R.string.unknown_error)) }
            )
            Toast.makeText(this@StWebViewActivity, msg, Toast.LENGTH_SHORT).show()
        }
    }

    private fun saveBytesToDownloads(filename: String, mimeType: String, bytes: ByteArray) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, filename)
                put(MediaStore.Downloads.MIME_TYPE, mimeType)
                put(MediaStore.Downloads.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/SillyTavern")
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val resolver = contentResolver
            val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: throw IllegalStateException("Unable to create download entry")
            try {
                resolver.openOutputStream(uri)?.use { out ->
                    out.write(bytes)
                } ?: throw IllegalStateException("Unable to write download stream")
                values.clear()
                values.put(MediaStore.Downloads.IS_PENDING, 0)
                resolver.update(uri, values, null, null)
            } catch (e: Exception) {
                resolver.delete(uri, null, null)
                throw e
            }
        } else {
            val dir = File(
                Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS),
                "SillyTavern"
            ).also { it.mkdirs() }
            val outFile = uniqueFile(dir, filename)
            FileOutputStream(outFile).use { it.write(bytes) }
        }
    }

    private fun uniqueFile(dir: File, filename: String): File {
        var candidate = File(dir, filename)
        if (!candidate.exists()) return candidate
        val dot = filename.lastIndexOf('.')
        val stem = if (dot > 0) filename.substring(0, dot) else filename
        val ext = if (dot > 0) filename.substring(dot) else ""
        var counter = 1
        while (candidate.exists()) {
            candidate = File(dir, "$stem ($counter)$ext")
            counter += 1
        }
        return candidate
    }

    private fun sanitizeFilename(raw: String): String {
        val trimmed = raw.trim().ifBlank { "sillytavern-export" }
        return trimmed.replace(Regex("[/\\\\:*?\"<>|]"), "_").take(120)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        if (::webView.isInitialized) {
            webView.saveState(outState)
        }
    }

    override fun onDestroy() {
        scope.cancel()
        filePathCallback?.onReceiveValue(null)
        filePathCallback = null
        if (::webView.isInitialized) {
            webView.removeJavascriptInterface(BRIDGE_NAME)
            webView.destroy()
        }
        super.onDestroy()
    }
}
