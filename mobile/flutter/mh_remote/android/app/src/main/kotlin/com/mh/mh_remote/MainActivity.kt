package com.mh.mh_remote

import android.app.Activity
import android.content.Intent
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel

class MainActivity : FlutterActivity() {
    companion object {
        private const val CHANNEL = "com.mh.mh_remote/qr_scanner"
        private const val REQ_QR_SCAN = 41091
    }

    private var pendingScanResult: MethodChannel.Result? = null

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, CHANNEL).setMethodCallHandler { call, result ->
            when (call.method) {
                "scanQr" -> {
                    if (pendingScanResult != null) {
                        result.error("busy", "已有扫码任务在进行", null)
                        return@setMethodCallHandler
                    }
                    pendingScanResult = result
                    try {
                        startActivityForResult(Intent(this, QrScanActivity::class.java), REQ_QR_SCAN)
                    } catch (e: Exception) {
                        pendingScanResult = null
                        result.error("launch_failed", e.message ?: "无法打开扫码界面", null)
                    }
                }
                else -> result.notImplemented()
            }
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == REQ_QR_SCAN) {
            val cb = pendingScanResult
            pendingScanResult = null
            if (cb != null) {
                if (resultCode == Activity.RESULT_OK) {
                    cb.success(data?.getStringExtra(QrScanActivity.EXTRA_RESULT))
                } else {
                    val err = data?.getStringExtra(QrScanActivity.EXTRA_ERROR)
                    if (err != null) cb.error(err, data.getStringExtra(QrScanActivity.EXTRA_MESSAGE), null)
                    else cb.success(null)
                }
            }
            return
        }
        super.onActivityResult(requestCode, resultCode, data)
    }
}
