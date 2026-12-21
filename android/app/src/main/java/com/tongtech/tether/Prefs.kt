package com.tongtech.tether

import android.content.Context
import android.net.Uri
import org.json.JSONArray

object Prefs {
    private const val NAME = "tether_prefs"
    private const val KEY_URL = "console_url"
    private const val KEY_TOKEN = "token"
    private const val KEY_BASE_URL = "base_url"
    private const val KEY_CANDIDATES = "candidates"
    private const val MAX_CANDIDATES = 12

    fun getConsoleUrl(ctx: Context): String? =
        ctx.getSharedPreferences(NAME, Context.MODE_PRIVATE).getString(KEY_URL, null)

    fun setConsoleUrl(ctx: Context, url: String) {
        val prefs = ctx.getSharedPreferences(NAME, Context.MODE_PRIVATE)
        val editor = prefs.edit().putString(KEY_URL, url)
        val uri = Uri.parse(url)
        val token = uri.getQueryParameter("token")
        val base = baseFromUri(uri)
        if (!token.isNullOrBlank()) editor.putString(KEY_TOKEN, token)
        if (!base.isNullOrBlank()) {
            editor.putString(KEY_BASE_URL, base)
            addCandidates(ctx, listOf(base), editor)
        }
        editor.apply()
    }

    fun getToken(ctx: Context): String? {
        val prefs = ctx.getSharedPreferences(NAME, Context.MODE_PRIVATE)
        prefs.getString(KEY_TOKEN, null)?.let { return it }
        return parseTokenFromUrl(prefs.getString(KEY_URL, null))
    }

    fun getBase(ctx: Context): String? {
        val prefs = ctx.getSharedPreferences(NAME, Context.MODE_PRIVATE)
        prefs.getString(KEY_BASE_URL, null)?.let { return it }
        return parseBaseFromUrl(prefs.getString(KEY_URL, null))
    }

    fun getCandidates(ctx: Context): List<String> {
        val raw = ctx.getSharedPreferences(NAME, Context.MODE_PRIVATE)
            .getString(KEY_CANDIDATES, null) ?: return emptyList()
        return try {
            val arr = JSONArray(raw)
            buildList {
                for (i in 0 until arr.length()) {
                    val s = arr.optString(i, "").trim()
                    if (s.isNotEmpty()) add(s)
                }
            }
        } catch (_: Exception) {
            emptyList()
        }
    }

    fun addCandidates(ctx: Context, bases: List<String>) {
        val prefs = ctx.getSharedPreferences(NAME, Context.MODE_PRIVATE)
        addCandidates(ctx, bases, prefs.edit()).apply()
    }

    private fun addCandidates(
        ctx: Context,
        bases: List<String>,
        editor: android.content.SharedPreferences.Editor
    ): android.content.SharedPreferences.Editor {
        val merged = LinkedHashSet<String>()
        merged.addAll(getCandidates(ctx))
        for (b in bases) {
            val t = b.trimEnd('/')
            if (t.isNotEmpty()) merged.add(t)
        }
        val list = merged.take(MAX_CANDIDATES)
        val arr = JSONArray()
        for (s in list) arr.put(s)
        return editor.putString(KEY_CANDIDATES, arr.toString())
    }

    fun saveResolved(ctx: Context, base: String, token: String) {
        val b = base.trimEnd('/')
        val url = "$b/?token=${Uri.encode(token)}"
        val prefs = ctx.getSharedPreferences(NAME, Context.MODE_PRIVATE)
        val existing = getCandidates(ctx).filter { it != b }
        val arr = JSONArray()
        arr.put(b)
        for (s in existing.take(MAX_CANDIDATES - 1)) arr.put(s)
        prefs.edit()
            .putString(KEY_BASE_URL, b)
            .putString(KEY_TOKEN, token)
            .putString(KEY_URL, url)
            .putString(KEY_CANDIDATES, arr.toString())
            .apply()
    }

    fun clear(ctx: Context) {
        ctx.getSharedPreferences(NAME, Context.MODE_PRIVATE).edit().clear().apply()
    }

    private fun parseTokenFromUrl(url: String?): String? {
        if (url.isNullOrBlank()) return null
        return try {
            Uri.parse(url).getQueryParameter("token")
        } catch (_: Exception) {
            null
        }
    }

    private fun parseBaseFromUrl(url: String?): String? {
        if (url.isNullOrBlank()) return null
        return try {
            baseFromUri(Uri.parse(url))
        } catch (_: Exception) {
            null
        }
    }

    private fun baseFromUri(uri: Uri): String? {
        val sch = uri.scheme ?: return null
        val auth = uri.authority ?: return null
        val path = uri.path?.trimEnd('/') ?: ""
        return "$sch://$auth" + (if (path.isNotEmpty()) path else "")
    }
}