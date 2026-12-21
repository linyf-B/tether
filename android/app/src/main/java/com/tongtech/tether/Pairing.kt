package com.tongtech.tether

import android.net.Uri

object Pairing {
    /**
     * Accepts:
     * - https://host/?token=xxx&pair=TTH-1234
     * - http://192.168.x.x:8787/?token=xxx
     * - tether://pair?u=https%3A%2F%2Fhost&t=token&c=TTH-1234
     */
    fun parseToConsoleUrl(raw: String): String? {
        val text = raw.trim()
        if (text.isEmpty()) return null

        if (text.startsWith("tether://", ignoreCase = true)) {
            val uri = Uri.parse(text)
            val base = uri.getQueryParameter("u") ?: return null
            val token = uri.getQueryParameter("t") ?: return null
            val pair = uri.getQueryParameter("c")
            return buildUrl(base, token, pair)
        }

        if (text.startsWith("http://", ignoreCase = true) || text.startsWith("https://", ignoreCase = true)) {
            val uri = Uri.parse(text)
            val token = uri.getQueryParameter("token") ?: return null
            val pair = uri.getQueryParameter("pair")
            val path = uri.path?.trimEnd('/') ?: ""
            val base = "${uri.scheme}://${uri.authority}" + (if (path.isNotEmpty()) path else "")
            return buildUrl(base, token, pair)
        }

        return null
    }

    private fun buildUrl(base: String, token: String, pair: String?): String {
        val b = base.trimEnd('/')
        val p = if (!pair.isNullOrBlank()) "&pair=${Uri.encode(pair)}" else ""
        return "$b/?token=${Uri.encode(token)}$p"
    }
}
