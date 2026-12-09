package com.notees.notees

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder

/**
 * Foreground service that keeps the app process — and with it the record
 * plugin's native recorder — alive while a voice-recording take is live and
 * the user backgrounds the app. The Dart `RecordingController` owns the
 * actual recorder state machine; this service only holds the persistent
 * notification (tap returns to the app) and the microphone foreground type
 * Android requires for background mic access (targetSdk 34+).
 */
class RecordingForegroundService : Service() {

    companion object {
        const val CHANNEL_ID = "notees_recording"
        const val NOTIFICATION_ID = 1001
        const val EXTRA_PHASE = "phase"
        const val PHASE_RECORDING = "recording"
        const val PHASE_PAUSED = "paused"

        fun intent(context: Context, phase: String): Intent =
            Intent(context, RecordingForegroundService::class.java)
                .putExtra(EXTRA_PHASE, phase)
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val phase = intent?.getStringExtra(EXTRA_PHASE) ?: PHASE_RECORDING
        goForeground(buildNotification(phase))
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        if (Build.VERSION.SDK_INT >= 24) {
            stopForeground(STOP_FOREGROUND_REMOVE)
        } else {
            @Suppress("DEPRECATION")
            stopForeground(true)
        }
        super.onDestroy()
    }

    private fun goForeground(notification: Notification) {
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE,
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun buildNotification(phase: String): Notification {
        ensureChannel()
        val statusRes = if (phase == PHASE_PAUSED) {
            R.string.recording_service_paused
        } else {
            R.string.recording_service_recording
        }
        val open = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val builder = if (Build.VERSION.SDK_INT >= 26) {
            Notification.Builder(this, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
        }
        return builder
            .setSmallIcon(R.drawable.ic_tile_audio_note)
            .setContentTitle(getString(R.string.recording_service_title))
            .setContentText(getString(statusRes))
            .setContentIntent(open)
            .setOngoing(true)
            .setCategory(Notification.CATEGORY_SERVICE)
            .build()
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT < 26) return
        val manager = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return
        manager.createNotificationChannel(
            NotificationChannel(
                CHANNEL_ID,
                getString(R.string.recording_service_channel),
                NotificationManager.IMPORTANCE_LOW,
            ),
        )
    }
}
