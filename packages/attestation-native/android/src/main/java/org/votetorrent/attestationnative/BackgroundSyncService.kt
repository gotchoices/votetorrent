package org.votetorrent.attestationnative

import android.annotation.SuppressLint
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
import android.os.PowerManager

/**
 * BackgroundSyncService — keeps the app's process, and with it the network node in the main JS
 * runtime, running while the app is in the background or the screen is locked. Shared by both apps.
 *
 * It does no work of its own. It holds:
 *  - foreground-service status (type dataSync) with an ongoing notification, so Android neither
 *    freezes nor kills the process as a cached app, and Doze keeps its network access;
 *  - a partial wake lock, so the CPU stays on for the node's timers while the screen is off.
 * The JS timers themselves are kept running by the headless keep-alive task that
 * [BackgroundSyncModule] starts beside this service.
 *
 * Started, updated (a second start re-posts the notification) and stopped only by
 * [BackgroundSyncModule]. Not sticky: a restarted process has no running node to keep alive.
 */
class BackgroundSyncService : Service() {

	private var wakeLock: PowerManager.WakeLock? = null

	override fun onBind(intent: Intent?): IBinder? = null

	override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
		val channelName = intent?.getStringExtra(EXTRA_CHANNEL_NAME) ?: "Background syncing"
		val title = intent?.getStringExtra(EXTRA_TITLE) ?: ""
		val text = intent?.getStringExtra(EXTRA_TEXT) ?: ""
		val urgent = intent?.getBooleanExtra(EXTRA_URGENT, false) ?: false
		val notification = buildNotification(this, channelName, title, text, urgent)
		// startForeground must follow startForegroundService within a few seconds, every time.
		if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
			startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
		} else {
			startForeground(NOTIFICATION_ID, notification)
		}
		acquireWakeLock()
		running = true
		return START_NOT_STICKY
	}

	/**
	 * Android 15+: a dataSync service may run about 6 hours in 24 while the app is not in the
	 * foreground. When the limit is reached it must stop within seconds or the app crashes. Opening
	 * the app resets the limit, and the JS side starts the service again then.
	 */
	override fun onTimeout(startId: Int, fgsType: Int) {
		stopSelf()
	}

	override fun onDestroy() {
		running = false
		releaseWakeLock()
		BackgroundSyncModule.onServiceStopped()
		super.onDestroy()
	}

	// The operation that holds the service decides how long this lasts, so no timeout here: the lock
	// is released in onDestroy, and process death releases it too.
	@SuppressLint("WakelockTimeout")
	private fun acquireWakeLock() {
		if (wakeLock?.isHeld == true) return
		val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
		wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, WAKE_LOCK_TAG).apply {
			setReferenceCounted(false)
			acquire()
		}
	}

	private fun releaseWakeLock() {
		wakeLock?.let { if (it.isHeld) it.release() }
		wakeLock = null
	}

	companion object {
		/**
		 * Low importance (no sound or pop-up) while the work runs. `urgent` (a fingerprint or Face ID step
		 * is waiting for the user) uses a second, high-importance channel so the update is noticed.
		 */
		fun buildNotification(context: Context, channelName: String, title: String, text: String, urgent: Boolean): Notification {
			val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
			val channelId = if (urgent) URGENT_CHANNEL_ID else CHANNEL_ID
			val builder =
				if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
					val importance = if (urgent) NotificationManager.IMPORTANCE_HIGH else NotificationManager.IMPORTANCE_LOW
					manager.createNotificationChannel(
						NotificationChannel(channelId, channelName, importance).apply { setShowBadge(urgent) }
					)
					Notification.Builder(context, channelId)
				} else {
					@Suppress("DEPRECATION")
					Notification.Builder(context).setPriority(if (urgent) Notification.PRIORITY_HIGH else Notification.PRIORITY_LOW)
				}
			builder
				.setSmallIcon(R.drawable.ic_stat_background_sync)
				.setContentTitle(title)
				.setContentText(text)
				.setStyle(Notification.BigTextStyle().bigText(text))
				.setOngoing(true)
				.setOnlyAlertOnce(!urgent)
				.setCategory(if (urgent) Notification.CATEGORY_REMINDER else Notification.CATEGORY_SERVICE)
			openAppIntent(context)?.let { builder.setContentIntent(it) }
			if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
				builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
			}
			return builder.build()
		}

		private fun openAppIntent(context: Context): PendingIntent? {
			val launch = context.packageManager.getLaunchIntentForPackage(context.packageName) ?: return null
			launch.flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
			return PendingIntent.getActivity(context, 0, launch, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
		}


		/**
		 * Posts a one-off notice (a registration approved or refused) the user taps to open the app. Not
		 * ongoing and gone once tapped; default importance (sound, no pop-up) on its own channel, so the
		 * user can mute it apart from the background-work channels. A newer notice replaces the last one.
		 * Returns false, without posting, when the app's notifications are off: Android 13+ without the
		 * POST_NOTIFICATIONS permission, or turned off by the user. Works whether or not the service runs.
		 */
		fun postUpdateNotice(context: Context, channelName: String, title: String, text: String): Boolean {
			val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
			if (!manager.areNotificationsEnabled()) return false
			val builder =
				if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
					manager.createNotificationChannel(
						NotificationChannel(UPDATES_CHANNEL_ID, channelName, NotificationManager.IMPORTANCE_DEFAULT).apply { setShowBadge(true) }
					)
					Notification.Builder(context, UPDATES_CHANNEL_ID)
				} else {
					@Suppress("DEPRECATION")
					Notification.Builder(context).setPriority(Notification.PRIORITY_DEFAULT)
				}
			builder
				.setSmallIcon(R.drawable.ic_stat_background_sync)
				.setContentTitle(title)
				.setContentText(text)
				.setStyle(Notification.BigTextStyle().bigText(text))
				.setAutoCancel(true)
				.setCategory(Notification.CATEGORY_STATUS)
			openAppIntent(context)?.let { builder.setContentIntent(it) }
			manager.notify(UPDATE_NOTIFICATION_ID, builder.build())
			return true
		}

		/**
		 * Re-posts the running service's notification with new copy. Used instead of a second
		 * startForegroundService, which Android 12+ may refuse while the app is in the background (and
		 * the approval notice is posted exactly then). Returns false when the service is not running.
		 */
		fun updateNotification(context: Context, channelName: String, title: String, text: String, urgent: Boolean): Boolean {
			if (!running) return false
			val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
			manager.notify(NOTIFICATION_ID, buildNotification(context, channelName, title, text, urgent))
			return true
		}

		const val EXTRA_CHANNEL_NAME = "channelName"
		const val EXTRA_TITLE = "title"
		const val EXTRA_TEXT = "text"
		const val EXTRA_URGENT = "urgent"
		private const val CHANNEL_ID = "vt-background-sync"
		private const val URGENT_CHANNEL_ID = "vt-background-attention"
		private const val UPDATES_CHANNEL_ID = "vt-updates"
		private const val NOTIFICATION_ID = 4711
		private const val UPDATE_NOTIFICATION_ID = 4712
		private const val WAKE_LOCK_TAG = "VoteTorrent:backgroundSync"

		/** Whether the service is between onStartCommand and onDestroy. */
		@Volatile
		var running: Boolean = false
			private set
	}
}
