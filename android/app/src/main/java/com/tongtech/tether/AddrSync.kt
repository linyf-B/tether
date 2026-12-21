package com.tongtech.tether

import android.net.Uri
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

object AddrSync {
    private const val RENDEZVOUS_BASE = "https://ntfy.sh"

    fun topic(token: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(token.toByteArray(Charsets.UTF_8))
        val hex = digest.joinToString("") { "%02x".format(it) }
        return "tether-${hex.take(32)}"
    }

    fun fetchLatestBase(token: String): String? {
        return try {
            val url = URL("$RENDEZVOUS_BASE/${topic(token)}/json?poll=1&since=all")
            val conn = url.openConnection() as HttpURLConnection
            conn.connectTimeout = 6000
            conn.readTimeout = 6000
            conn.requestMethod = "GET"
            try {
                if (conn.responseCode != 200) return null
                val stream = conn.inputStream
                var last: String? = null
                BufferedReader(InputStreamReader(stream)).use { reader ->
                    var line: String?
                    while (reader.readLine().also { line = it } != null) {
                        val row = line!!.trim()
                        if (row.isEmpty()) continue
                        val obj = JSONObject(row)
                        if (obj.optString("event") != "message") continue
                        val msgRaw = obj.optString("message")
                        if (msgRaw.isEmpty()) continue
                        val msg = JSONObject(msgRaw)
                        val publicUrl = msg.optString("publicUrl", "").trimEnd('/')
                        if (publicUrl.startsWith("http")) last = publicUrl
                    }
                }
                last
            } finally {
                conn.disconnect()
            }
        } catch (_: Exception) {
            null
        }
    }

    fun probe(base: String, token: String?): Boolean {
        return try {
            val url = URL("${base.trimEnd('/')}/api/ping")
            val conn = url.openConnection() as HttpURLConnection
            conn.connectTimeout = 4000
            conn.readTimeout = 4000
            conn.requestMethod = "GET"
            if (!token.isNullOrBlank()) {
                conn.setRequestProperty("Authorization", "Bearer $token")
            }
            try {
                conn.responseCode in 200..299
            } finally {
                conn.disconnect()
            }
        } catch (_: Exception) {
            false
        }
    }

    fun fetchPairCandidates(base: String, token: String): List<String> {
        return try {
            val url = URL("${base.trimEnd('/')}/api/pair")
            val conn = url.openConnection() as HttpURLConnection
            conn.connectTimeout = 6000
            conn.readTimeout = 6000
            conn.requestMethod = "GET"
            conn.setRequestProperty("Authorization", "Bearer $token")
            try {
                if (conn.responseCode !in 200..299) return emptyList()
                val body = conn.inputStream.bufferedReader().readText()
                val root = JSONObject(body)
                val urls = root.optJSONArray("urls") ?: return emptyList()
                val seen = LinkedHashSet<String>()
                for (i in 0 until urls.length()) {
                    val item = urls.optJSONObject(i) ?: continue
                    val u = item.optString("url", "")
                    if (u.isEmpty()) continue
                    val uri = Uri.parse(u)
                    val sch = uri.scheme ?: continue
                    val auth = uri.authority ?: continue
                    val path = uri.path?.trimEnd('/') ?: ""
                    val base = "$sch://$auth" + (if (path.isNotEmpty()) path else "")
                    seen.add(base.trimEnd('/'))
                }
                seen.toList()
            } finally {
                conn.disconnect()
            }
        } catch (_: Exception) {
            emptyList()
        }
    }

    fun resolve(token: String?, savedBase: String?): String? {
        val t = token?.takeIf { it.isNotBlank() } ?: return null
        val ordered = mutableListOf<String>()
        fetchLatestBase(t)?.let { ordered.add(it) }
        if (!savedBase.isNullOrBlank() && savedBase !in ordered) ordered.add(savedBase)
        return probeFirst(ordered, t)
    }

    fun resolve(token: String?, candidates: List<String>): String? {
        val t = token?.takeIf { it.isNotBlank() } ?: return null
        val ordered = mutableListOf<String>()
        fetchLatestBase(t)?.let { ordered.add(it) }
        for (c in candidates) {
            val b = c.trimEnd('/')
            if (b.isNotEmpty() && b !in ordered) ordered.add(b)
        }
        return probeFirst(ordered, t)
    }

    private fun probeFirst(candidates: List<String>, token: String): String? {
        for (c in candidates) {
            if (probe(c, token)) return c.trimEnd('/')
        }
        return null
    }
}