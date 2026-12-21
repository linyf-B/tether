package com.tongtech.tether

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.webkit.JavascriptInterface
import java.util.Locale

/**
 * 暴露给 WebView 的语音识别桥：
 *   window.TetherSpeech.available() -> boolean
 *   window.TetherSpeech.start()     -> 开始听写（结果通过回调 JSON 回给页面）
 *   window.TetherSpeech.stop()      -> 停止
 *
 * 结果回调：
 *   window.__tetherSpeech({type:'result', text:'…', partial:false})
 *   window.__tetherSpeech({type:'partial', text:'…'})
 *   window.__tetherSpeech({type:'error', message:'…'})
 *   window.__tetherSpeech({type:'end'})
 *
 * 用系统 SpeechRecognizer（离线/在线均可，取决于设备语音服务），比浏览器 Web Speech API 在
 * Android WebView 里更可靠（WebView 的 webkitSpeechRecognition 常不可用）。
 */
class SpeechBridge(
    private val context: Context,
    private val onResult: (String) -> Unit
) {
    private var recognizer: SpeechRecognizer? = null
    private var listening = false

    @JavascriptInterface
    fun available(): Boolean = SpeechRecognizer.isRecognitionAvailable(context)

    @JavascriptInterface
    fun start() {
        if (!available()) {
            onResult(jsonError("本机没有可用的语音识别服务"))
            return
        }
        if (listening) return

        context.runOnUi {
            val sr = SpeechRecognizer.createSpeechRecognizer(context)
            recognizer = sr
            listening = true

            sr.setRecognitionListener(object : RecognitionListener {
                override fun onReadyForSpeech(params: Bundle?) {}
                override fun onBeginningOfSpeech() {}
                override fun onRmsChanged(rmsdB: Float) {}
                override fun onBufferReceived(buffer: ByteArray?) {}
                override fun onEndOfSpeech() {
                    listening = false
                }

                override fun onError(error: Int) {
                    listening = false
                    val msg = when (error) {
                        SpeechRecognizer.ERROR_NO_MATCH -> "没有听清，请再说一次"
                        SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "没检测到说话"
                        SpeechRecognizer.ERROR_AUDIO -> "录音出错"
                        SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "缺少麦克风权限"
                        SpeechRecognizer.ERROR_NETWORK -> "语音服务网络错误"
                        SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> "识别器忙"
                        else -> "识别失败（code=$error）"
                    }
                    onResult(jsonError(msg))
                    cleanup()
                }

                override fun onResults(results: Bundle?) {
                    listening = false
                    val list = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                    val text = list?.firstOrNull()?.trim().orEmpty()
                    if (text.isNotEmpty()) {
                        onResult(jsonResult(text))
                    } else {
                        onResult(jsonError("没有识别到内容"))
                    }
                    cleanup()
                }

                override fun onPartialResults(partialResults: Bundle?) {
                    val list = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                    val text = list?.firstOrNull()?.trim().orEmpty()
                    if (text.isNotEmpty()) onResult(jsonPartial(text))
                }

                override fun onEvent(eventType: Int, params: Bundle?) {}
            })

            val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                putExtra(RecognizerIntent.EXTRA_LANGUAGE, Locale.getDefault().toLanguageTag())
                putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
                putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
            }
            try {
                sr.startListening(intent)
            } catch (e: Exception) {
                listening = false
                onResult(jsonError("启动识别失败：${e.message}"))
                cleanup()
            }
        }
    }

    @JavascriptInterface
    fun stop() {
        if (!listening) return
        listening = false
        context.runOnUi {
            try { recognizer?.stopListening() } catch (_: Exception) {}
        }
    }

    private fun cleanup() {
        context.runOnUi {
            try { recognizer?.destroy() } catch (_: Exception) {}
            recognizer = null
        }
    }

    private fun jsonResult(text: String): String =
        "{\"type\":\"result\",\"text\":${jsonStr(text)},\"partial\":false}"

    private fun jsonPartial(text: String): String =
        "{\"type\":\"partial\",\"text\":${jsonStr(text)},\"partial\":true}"

    private fun jsonError(message: String): String =
        "{\"type\":\"error\",\"message\":${jsonStr(message)}}"

    private fun jsonStr(s: String): String {
        val sb = StringBuilder("\"")
        for (ch in s) {
            when (ch) {
                '"' -> sb.append("\\\"")
                '\\' -> sb.append("\\\\")
                '\n' -> sb.append("\\n")
                '\r' -> sb.append("\\r")
                '\t' -> sb.append("\\t")
                else -> if (ch.code < 0x20) sb.append("\\u%04x".format(ch.code)) else sb.append(ch)
            }
        }
        sb.append("\"")
        return sb.toString()
    }
}

/** Context 上跑主线程 */
private fun Context.runOnUi(block: () -> Unit) {
    val handler = android.os.Handler(android.os.Looper.getMainLooper())
    if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) block()
    else handler.post(block)
}
