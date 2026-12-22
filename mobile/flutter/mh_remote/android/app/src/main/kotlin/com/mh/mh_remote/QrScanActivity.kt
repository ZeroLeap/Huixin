package com.mh.mh_remote

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ImageFormat
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.SurfaceTexture
import android.graphics.drawable.GradientDrawable
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.media.ImageReader
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.util.Size
import android.util.TypedValue
import android.view.Gravity
import android.view.Surface
import android.view.TextureView
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.common.GlobalHistogramBinarizer
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import java.util.EnumMap
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.abs
import kotlin.math.min

/**
 * 零 GMS 依赖的原生 Camera2 + ZXing QR 扫码页，用于扫描桌面端彗心配对二维码（含局域网自签证书指纹）。
 */
class QrScanActivity : Activity() {
    companion object {
        const val EXTRA_RESULT = "qr_result"
        const val EXTRA_ERROR = "qr_error"
        const val EXTRA_MESSAGE = "qr_message"
        private const val REQ_CAMERA = 41092
    }

    private lateinit var textureView: TextureView
    private var cameraDevice: CameraDevice? = null
    private var captureSession: CameraCaptureSession? = null
    private var imageReader: ImageReader? = null
    private var bgThread: HandlerThread? = null
    private var bgHandler: Handler? = null
    private var previewSize: Size = Size(1280, 720)
    private val finished = AtomicBoolean(false)
    private var lastDecodeMs = 0L

    private val qrReader = QRCodeReader()
    private val decodeHints: Map<DecodeHintType, Any> = EnumMap<DecodeHintType, Any>(DecodeHintType::class.java).apply {
        put(DecodeHintType.POSSIBLE_FORMATS, listOf(BarcodeFormat.QR_CODE))
        put(DecodeHintType.CHARACTER_SET, "UTF-8")
        put(DecodeHintType.TRY_HARDER, true)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(buildContentView())
    }

    override fun onResume() {
        super.onResume()
        if (finished.get()) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M &&
            checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(arrayOf(Manifest.permission.CAMERA), REQ_CAMERA)
            return
        }
        startBgThread()
        if (textureView.isAvailable) {
            openCamera(textureView.width, textureView.height)
        } else {
            textureView.surfaceTextureListener = surfaceListener
        }
    }

    override fun onPause() {
        closeCamera()
        stopBgThread()
        super.onPause()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        if (requestCode == REQ_CAMERA) {
            if (grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
                startBgThread()
                if (textureView.isAvailable) openCamera(textureView.width, textureView.height)
                else textureView.surfaceTextureListener = surfaceListener
            } else {
                finishWithError("permission_denied", "需要相机权限才能扫描配对二维码，或改用粘贴扫码数据。")
            }
            return
        }
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
    }

    private fun dp(v: Float): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, resources.displayMetrics).toInt()

    private fun buildContentView(): View {
        val root = FrameLayout(this).apply { setBackgroundColor(Color.parseColor("#131312")) }
        textureView = TextureView(this)
        root.addView(textureView, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        root.addView(ViewfinderOverlay(this), FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))

        val topBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(16f), dp(42f), dp(16f), dp(12f))
        }
        val title = TextView(this).apply {
            text = "扫码配对"
            setTextColor(Color.parseColor("#F5F4F0"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
        }
        val spacer = View(this)
        val closeBtn = TextView(this).apply {
            text = "取消"
            setTextColor(Color.parseColor("#F5F4F0"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
            setPadding(dp(14f), dp(8f), dp(14f), dp(8f))
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#66131312"))
                cornerRadius = dp(18f).toFloat()
                setStroke(dp(1f), Color.parseColor("#33FFFFFF"))
            }
            setOnClickListener {
                setResult(Activity.RESULT_CANCELED)
                finish()
            }
        }
        topBar.addView(title)
        topBar.addView(spacer, LinearLayout.LayoutParams(0, 1, 1f))
        topBar.addView(closeBtn)
        root.addView(topBar, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP))

        val hint = TextView(this).apply {
            text = "对准电脑端“设置 › 手机远控”显示的配对二维码"
            setTextColor(Color.parseColor("#D6D3CE"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
            gravity = Gravity.CENTER
            setPadding(dp(24f), dp(12f), dp(24f), dp(48f))
        }
        root.addView(hint, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM))
        return root
    }

    private val surfaceListener = object : TextureView.SurfaceTextureListener {
        override fun onSurfaceTextureAvailable(surface: SurfaceTexture, width: Int, height: Int) {
            openCamera(width, height)
        }
        override fun onSurfaceTextureSizeChanged(surface: SurfaceTexture, width: Int, height: Int) {
            configureTransform(width, height)
        }
        override fun onSurfaceTextureDestroyed(surface: SurfaceTexture): Boolean = true
        override fun onSurfaceTextureUpdated(surface: SurfaceTexture) {}
    }

    private fun startBgThread() {
        if (bgThread != null) return
        bgThread = HandlerThread("HuixinQrCamera").also {
            it.start()
            bgHandler = Handler(it.looper)
        }
    }

    private fun stopBgThread() {
        bgThread?.quitSafely()
        try { bgThread?.join(500) } catch (_: InterruptedException) {}
        bgThread = null
        bgHandler = null
    }

    private fun openCamera(viewWidth: Int, viewHeight: Int) {
        val manager = getSystemService(Context.CAMERA_SERVICE) as? CameraManager
        if (manager == null) {
            finishWithError("camera_unavailable", "设备相机不可用。")
            return
        }
        try {
            val cameraId = manager.cameraIdList.firstOrNull { id ->
                manager.getCameraCharacteristics(id).get(CameraCharacteristics.LENS_FACING) == CameraCharacteristics.LENS_FACING_BACK
            } ?: manager.cameraIdList.firstOrNull()
            if (cameraId == null) {
                finishWithError("camera_unavailable", "未检测到可用摄像头。")
                return
            }
            val chars = manager.getCameraCharacteristics(cameraId)
            val map = chars.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)
            val yuvSizes = map?.getOutputSizes(ImageFormat.YUV_420_888) ?: arrayOf(Size(1280, 720))
            previewSize = yuvSizes
                .filter { it.width in 640..1920 && it.height in 480..1080 }
                .minByOrNull { abs(it.width - 1280) + abs(it.height - 720) }
                ?: yuvSizes.first()

            configureTransform(viewWidth, viewHeight)
            imageReader?.close()
            imageReader = ImageReader.newInstance(previewSize.width, previewSize.height, ImageFormat.YUV_420_888, 2).apply {
                setOnImageAvailableListener(onFrameAvailable, bgHandler)
            }
            manager.openCamera(cameraId, cameraCallback, bgHandler)
        } catch (e: SecurityException) {
            finishWithError("permission_denied", "没有相机权限。")
        } catch (e: Exception) {
            finishWithError("camera_unavailable", e.message ?: "无法启动摄像头。")
        }
    }

    private fun configureTransform(viewWidth: Int, viewHeight: Int) {
        if (viewWidth <= 0 || viewHeight <= 0) return
        val matrix = Matrix()
        val viewRect = RectF(0f, 0f, viewWidth.toFloat(), viewHeight.toFloat())
        val bufferRect = RectF(0f, 0f, previewSize.height.toFloat(), previewSize.width.toFloat())
        val centerX = viewRect.centerX()
        val centerY = viewRect.centerY()
        bufferRect.offset(centerX - bufferRect.centerX(), centerY - bufferRect.centerY())
        matrix.setRectToRect(viewRect, bufferRect, Matrix.ScaleToFit.FILL)
        val scale = maxOf(
            viewHeight.toFloat() / previewSize.width.toFloat(),
            viewWidth.toFloat() / previewSize.height.toFloat()
        )
        matrix.postScale(scale, scale, centerX, centerY)
        runOnUiThread { textureView.setTransform(matrix) }
    }

    private val cameraCallback = object : CameraDevice.StateCallback() {
        override fun onOpened(camera: CameraDevice) {
            cameraDevice = camera
            createPreviewSession(camera)
        }
        override fun onDisconnected(camera: CameraDevice) {
            camera.close()
            cameraDevice = null
        }
        override fun onError(camera: CameraDevice, error: Int) {
            camera.close()
            cameraDevice = null
            finishWithError("camera_error", "相机打开失败（$error）。")
        }
    }

    private fun createPreviewSession(camera: CameraDevice) {
        try {
            val texture = textureView.surfaceTexture ?: return
            texture.setDefaultBufferSize(previewSize.width, previewSize.height)
            val previewSurface = Surface(texture)
            val readerSurface = imageReader?.surface ?: return
            val req = camera.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW).apply {
                addTarget(previewSurface)
                addTarget(readerSurface)
                set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE)
                set(CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_ON)
            }
            @Suppress("DEPRECATION")
            camera.createCaptureSession(listOf(previewSurface, readerSurface), object : CameraCaptureSession.StateCallback() {
                override fun onConfigured(session: CameraCaptureSession) {
                    if (cameraDevice == null || finished.get()) return
                    captureSession = session
                    try { session.setRepeatingRequest(req.build(), null, bgHandler) } catch (_: Exception) {}
                }
                override fun onConfigureFailed(session: CameraCaptureSession) {
                    finishWithError("camera_error", "相机预览初始化失败。")
                }
            }, bgHandler)
        } catch (e: Exception) {
            finishWithError("camera_error", e.message ?: "相机预览启动失败。")
        }
    }

    private val onFrameAvailable = ImageReader.OnImageAvailableListener { reader ->
        val img = reader.acquireLatestImage() ?: return@OnImageAvailableListener
        try {
            if (finished.get()) return@OnImageAvailableListener
            val now = System.currentTimeMillis()
            if (now - lastDecodeMs < 140L) return@OnImageAvailableListener
            lastDecodeMs = now

            val plane = img.planes[0]
            val rowStride = plane.rowStride
            val width = img.width
            val height = img.height
            val buf = plane.buffer
            val yBytes = ByteArray(width * height)
            if (rowStride == width) {
                buf.get(yBytes)
            } else {
                val rowBuf = ByteArray(rowStride)
                for (r in 0 until height) {
                    val toRead = min(rowStride, buf.remaining())
                    buf.get(rowBuf, 0, toRead)
                    System.arraycopy(rowBuf, 0, yBytes, r * width, width)
                }
            }
            val cropSize = min(width, height) * 3 / 4
            val cropLeft = (width - cropSize) / 2
            val cropTop = (height - cropSize) / 2
            val centerSource = PlanarYUVLuminanceSource(yBytes, width, height, cropLeft, cropTop, cropSize, cropSize, false)
            val text = tryDecode(centerSource)
                ?: tryDecode(PlanarYUVLuminanceSource(yBytes, width, height, 0, 0, width, height, false))
            if (text != null && finished.compareAndSet(false, true)) {
                runOnUiThread {
                    setResult(Activity.RESULT_OK, Intent().putExtra(EXTRA_RESULT, text))
                    finish()
                }
            }
        } catch (_: Exception) {
        } finally {
            img.close()
        }
    }

    private fun tryDecode(source: PlanarYUVLuminanceSource): String? {
        try {
            val res = qrReader.decode(BinaryBitmap(HybridBinarizer(source)), decodeHints)
            if (!res.text.isNullOrEmpty()) return res.text
        } catch (_: Exception) {
        } finally {
            qrReader.reset()
        }
        try {
            val res = qrReader.decode(BinaryBitmap(GlobalHistogramBinarizer(source)), decodeHints)
            if (!res.text.isNullOrEmpty()) return res.text
        } catch (_: Exception) {
        } finally {
            qrReader.reset()
        }
        return null
    }

    private fun closeCamera() {
        try { captureSession?.close() } catch (_: Exception) {}
        captureSession = null
        try { cameraDevice?.close() } catch (_: Exception) {}
        cameraDevice = null
        try { imageReader?.close() } catch (_: Exception) {}
        imageReader = null
    }

    private fun finishWithError(code: String, message: String) {
        if (!finished.compareAndSet(false, true)) return
        runOnUiThread {
            setResult(Activity.RESULT_CANCELED, Intent().putExtra(EXTRA_ERROR, code).putExtra(EXTRA_MESSAGE, message))
            finish()
        }
    }

    private class ViewfinderOverlay(context: Context) : View(context) {
        private val scrimPaint = Paint().apply { color = Color.parseColor("#8C0E0E0D") }
        private val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.parseColor("#44FFFFFF")
            style = Paint.Style.STROKE
            strokeWidth = 2f
        }
        private val cornerPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.parseColor("#E0633E")
            style = Paint.Style.STROKE
            strokeWidth = 7f
            strokeCap = Paint.Cap.ROUND
        }

        override fun onDraw(canvas: Canvas) {
            val w = width.toFloat()
            val h = height.toFloat()
            val box = min(w, h) * 0.64f
            val left = (w - box) / 2f
            val top = (h - box) / 2f - h * 0.04f
            val right = left + box
            val bottom = top + box

            canvas.drawRect(0f, 0f, w, top, scrimPaint)
            canvas.drawRect(0f, bottom, w, h, scrimPaint)
            canvas.drawRect(0f, top, left, bottom, scrimPaint)
            canvas.drawRect(right, top, w, bottom, scrimPaint)
            canvas.drawRoundRect(left, top, right, bottom, 24f, 24f, borderPaint)

            val len = 44f
            // Top-left
            canvas.drawLine(left, top + len, left, top, cornerPaint)
            canvas.drawLine(left, top, left + len, top, cornerPaint)
            // Top-right
            canvas.drawLine(right - len, top, right, top, cornerPaint)
            canvas.drawLine(right, top, right, top + len, cornerPaint)
            // Bottom-left
            canvas.drawLine(left, bottom - len, left, bottom, cornerPaint)
            canvas.drawLine(left, bottom, left + len, bottom, cornerPaint)
            // Bottom-right
            canvas.drawLine(right - len, bottom, right, bottom, cornerPaint)
            canvas.drawLine(right, bottom - len, right, bottom, cornerPaint)
        }
    }
}
