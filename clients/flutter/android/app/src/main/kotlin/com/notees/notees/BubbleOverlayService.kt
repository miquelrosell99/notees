package com.notees.notees

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.IBinder
import android.provider.Settings
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.WindowManager
import android.widget.TextView
import kotlin.math.abs
import kotlin.math.roundToInt

/** Opt-in, user-draggable quick-capture bubble over other Android apps. */
class BubbleOverlayService : Service() {
    companion object {
        const val CHANNEL_ID = "notees_capture_bubble"
        const val NOTIFICATION_ID = 1002
    }

    private val windowManager by lazy {
        getSystemService(WINDOW_SERVICE) as WindowManager
    }
    private var bubble: TextView? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (!Settings.canDrawOverlays(this)) {
            stopSelf()
            return START_NOT_STICKY
        }
        startCaptureForeground()
        if (bubble == null) showBubble()
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        bubble?.let(windowManager::removeView)
        bubble = null
        if (Build.VERSION.SDK_INT >= 24) {
            stopForeground(STOP_FOREGROUND_REMOVE)
        } else {
            @Suppress("DEPRECATION")
            stopForeground(true)
        }
        super.onDestroy()
    }

    private fun showBubble() {
        val size = 56.dp
        val layout = WindowManager.LayoutParams(
            size,
            size,
            if (Build.VERSION.SDK_INT >= 26) {
                WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
            } else {
                @Suppress("DEPRECATION")
                WindowManager.LayoutParams.TYPE_PHONE
            },
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = 16.dp
            y = 160.dp
        }
        val view = TextView(this).apply {
            text = "+"
            textSize = 28f
            gravity = Gravity.CENTER
            setTextColor(Color.WHITE)
            contentDescription = "Capture a quick note"
            elevation = 8.dp.toFloat()
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(getColor(R.color.notees_sage))
            }
            setOnTouchListener(BubbleTouchListener(layout))
        }
        bubble = view
        windowManager.addView(view, layout)
    }

    private inner class BubbleTouchListener(
        private val layout: WindowManager.LayoutParams,
    ) : View.OnTouchListener {
        private var startX = 0
        private var startY = 0
        private var downX = 0f
        private var downY = 0f

        override fun onTouch(view: View, event: MotionEvent): Boolean {
            when (event.action) {
                MotionEvent.ACTION_DOWN -> {
                    startX = layout.x
                    startY = layout.y
                    downX = event.rawX
                    downY = event.rawY
                    return true
                }
                MotionEvent.ACTION_MOVE -> {
                    layout.x = startX + (event.rawX - downX).roundToInt()
                    layout.y = startY + (event.rawY - downY).roundToInt()
                    windowManager.updateViewLayout(view, layout)
                    return true
                }
                MotionEvent.ACTION_UP -> {
                    val slop = ViewConfiguration.get(this@BubbleOverlayService).scaledTouchSlop
                    if (abs(event.rawX - downX) <= slop && abs(event.rawY - downY) <= slop) {
                        view.performClick()
                        openQuickCapture()
                    }
                    return true
                }
            }
            return false
        }
    }

    private fun openQuickCapture() {
        startActivity(
            Intent(this, MainActivity::class.java).apply {
                action = QuickNoteTileService.ACTION_QUICK_NOTE
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
        )
    }

    private fun startCaptureForeground() {
        ensureChannel()
        val open = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = if (Build.VERSION.SDK_INT >= 26) {
            Notification.Builder(this, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
        }
            .setSmallIcon(R.drawable.ic_tile_quick_note)
            .setContentTitle(getString(R.string.bubble_service_title))
            .setContentText(getString(R.string.bubble_service_text))
            .setContentIntent(open)
            .setOngoing(true)
            .setCategory(Notification.CATEGORY_SERVICE)
            .build()
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE,
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT < 26) return
        val manager = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return
        manager.createNotificationChannel(
            NotificationChannel(
                CHANNEL_ID,
                getString(R.string.bubble_service_channel),
                NotificationManager.IMPORTANCE_LOW,
            ),
        )
    }

    private val Int.dp: Int
        get() = (this * resources.displayMetrics.density).roundToInt()
}
