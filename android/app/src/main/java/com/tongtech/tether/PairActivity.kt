package com.tongtech.tether

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import com.google.zxing.integration.android.IntentIntegrator
import com.tongtech.tether.databinding.ActivityPairBinding

class PairActivity : AppCompatActivity() {
    private lateinit var binding: ActivityPairBinding

    private val cameraPermission = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        if (granted) startScan()
        else Toast.makeText(this, R.string.need_camera, Toast.LENGTH_LONG).show()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityPairBinding.inflate(layoutInflater)
        setContentView(binding.root)

        binding.btnScan.setOnClickListener { ensureCameraAndScan() }
        binding.btnOpen.setOnClickListener { openConsole() }
        binding.btnSave.setOnClickListener { saveManual() }
        binding.btnRepair.setOnClickListener {
            Prefs.clear(this)
            refreshUi()
            Toast.makeText(this, "已清除配对", Toast.LENGTH_SHORT).show()
        }

        // Deep link tether://pair?...
        intent?.data?.toString()?.let { handleRaw(it, autoOpen = true) }

        refreshUi()

        // Already paired → go straight in
        if (!Prefs.getConsoleUrl(this).isNullOrBlank() && intent?.data == null) {
            openConsole()
        }
    }

    override fun onResume() {
        super.onResume()
        refreshUi()
    }

    private fun refreshUi() {
        val url = Prefs.getConsoleUrl(this)
        if (url.isNullOrBlank()) {
            binding.statusText.text = "尚未配对"
            binding.btnOpen.visibility = View.GONE
            binding.btnRepair.visibility = View.GONE
        } else {
            val host = try {
                val uri = android.net.Uri.parse(url)
                uri.host + (if (uri.path.isNullOrBlank() || uri.path == "/") "" else uri.path)
            } catch (_: Exception) {
                "已保存地址"
            }
            binding.statusText.text = "已配对\n$host"
            binding.btnOpen.visibility = View.VISIBLE
            binding.btnRepair.visibility = View.VISIBLE
        }
    }

    private fun ensureCameraAndScan() {
        when {
            ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA)
                == PackageManager.PERMISSION_GRANTED -> startScan()
            else -> cameraPermission.launch(Manifest.permission.CAMERA)
        }
    }

    private fun startScan() {
        IntentIntegrator(this)
            .setDesiredBarcodeFormats(IntentIntegrator.QR_CODE)
            .setPrompt("对准 Tether 配对二维码")
            .setBeepEnabled(false)
            .setOrientationLocked(true)
            .setCaptureActivity(PortraitCaptureActivity::class.java)
            .initiateScan()
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        val result = IntentIntegrator.parseActivityResult(requestCode, resultCode, data)
        if (result != null) {
            if (result.contents != null) {
                handleRaw(result.contents, autoOpen = true)
            }
        } else {
            @Suppress("DEPRECATION")
            super.onActivityResult(requestCode, resultCode, data)
        }
    }

    private fun saveManual() {
        val raw = binding.inputUrl.text?.toString().orEmpty()
        handleRaw(raw, autoOpen = true)
    }

    private fun handleRaw(raw: String, autoOpen: Boolean) {
        val url = Pairing.parseToConsoleUrl(raw)
        if (url == null) {
            Toast.makeText(this, R.string.bad_qr, Toast.LENGTH_LONG).show()
            return
        }
        Prefs.setConsoleUrl(this, url)
        val uri = Uri.parse(url)
        val token = uri.getQueryParameter("token").orEmpty()
        val base = uri.scheme?.let { sch ->
            uri.authority?.let { auth -> "$sch://$auth" }
        }.orEmpty()
        if (token.isNotBlank() && base.isNotBlank()) {
            Thread {
                try {
                    val extra = AddrSync.fetchPairCandidates(base, token)
                    Prefs.addCandidates(this@PairActivity, extra)
                } catch (_: Exception) {
                }
            }.start()
        }
        refreshUi()
        Toast.makeText(this, "配对成功", Toast.LENGTH_SHORT).show()
        if (autoOpen) openConsole()
    }

    private fun openConsole() {
        val url = Prefs.getConsoleUrl(this)
        if (url.isNullOrBlank()) {
            Toast.makeText(this, "请先扫码配对", Toast.LENGTH_SHORT).show()
            return
        }
        startActivity(Intent(this, MainActivity::class.java))
    }
}
