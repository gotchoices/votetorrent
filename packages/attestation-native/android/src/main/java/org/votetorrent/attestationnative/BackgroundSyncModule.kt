package org.votetorrent.attestationnative

import android.content.Intent
import android.os.Build
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import java.lang.ref.WeakReference

/**
 * VtBackgroundSync — starts, updates and stops [BackgroundSyncService] for src/background-hold.ts.
 *
 * Beside the service it starts one headless JS task (key [TASK_KEY]) in the app's CURRENT React
 * context, the one the network node already runs in. React Native pauses JS timers when the app is
 * paused unless a headless task is active (JavaTimerManager.onHostPause / onHeadlessJsTaskStart), so
 * this task is what keeps the node's timers firing. No new JS runtime or node is created. The task's JS
 * promise resolves when JS stops the service, which finishes it; if the service dies first (Android's
 * time limit, a stop from the system), [onServiceStopped] finishes it here.
 *
 * A plain module served through TurboModule interop (on by default in the new architecture), so it
 * needs no codegen spec; it is listed in [AttestationNativePackage] with isTurboModule = false.
 */
class BackgroundSyncModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {

	override fun getName(): String = NAME

	/** Starts the service, or re-posts its notification with the new copy when it already runs. */
	@ReactMethod
	fun start(notice: ReadableMap, promise: Promise) {
		val context = reactApplicationContext
		val channelName = notice.getString("channelName") ?: ""
		val title = notice.getString("title") ?: ""
		val text = notice.getString("text") ?: ""
		val urgent = notice.hasKey("urgent") && notice.getBoolean("urgent")
		// Already running: only the notification changes. No second startForegroundService, which
		// Android 12+ may refuse while the app is in the background.
		if (BackgroundSyncService.updateNotification(context, channelName, title, text, urgent)) {
			UiThreadUtil.runOnUiThread {
				try {
					startKeepAliveTask(context)
					promise.resolve(true)
				} catch (e: Exception) {
					promise.reject("keep-alive-failed", e.javaClass.simpleName)
				}
			}
			return
		}
		val intent = Intent(context, BackgroundSyncService::class.java).apply {
			putExtra(BackgroundSyncService.EXTRA_CHANNEL_NAME, channelName)
			putExtra(BackgroundSyncService.EXTRA_TITLE, title)
			putExtra(BackgroundSyncService.EXTRA_TEXT, text)
			putExtra(BackgroundSyncService.EXTRA_URGENT, urgent)
		}
		try {
			if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
				context.startForegroundService(intent)
			} else {
				context.startService(intent)
			}
		} catch (e: Exception) {
			// Android 12+ refuses a foreground-service start while the app is in the background
			// (ForegroundServiceStartNotAllowedException). JS retries when the app is opened.
			val code =
				if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
					e is android.app.ForegroundServiceStartNotAllowedException
				) "start-not-allowed" else "start-failed"
			promise.reject(code, e.javaClass.simpleName)
			return
		}
		UiThreadUtil.runOnUiThread {
			try {
				startKeepAliveTask(context)
				promise.resolve(true)
			} catch (e: Exception) {
				promise.reject("keep-alive-failed", e.javaClass.simpleName)
			}
		}
	}

	@ReactMethod
	fun stop(promise: Promise) {
		val context = reactApplicationContext
		context.stopService(Intent(context, BackgroundSyncService::class.java))
		UiThreadUtil.runOnUiThread {
			finishKeepAliveTask()
			promise.resolve(true)
		}
	}

	@ReactMethod
	fun isRunning(promise: Promise) {
		promise.resolve(BackgroundSyncService.running)
	}

	/**
	 * Posts a one-off notice the user taps to open the app (a registration approved or refused); see
	 * [BackgroundSyncService.postUpdateNotice]. Resolves false when the app's notifications are off.
	 */
	@ReactMethod
	fun postNotice(notice: ReadableMap, promise: Promise) {
		val context = reactApplicationContext
		val channelName = notice.getString("channelName") ?: ""
		val title = notice.getString("title") ?: ""
		val text = notice.getString("text") ?: ""
		try {
			promise.resolve(BackgroundSyncService.postUpdateNotice(context, channelName, title, text))
		} catch (e: Exception) {
			promise.reject("notice-failed", e.javaClass.simpleName)
		}
	}

	companion object {
		const val NAME = "VtBackgroundSync"
		const val TASK_KEY = "VtBackgroundSyncKeepAlive"

		// Main thread only.
		private var taskId: Int? = null
		private var taskContext: WeakReference<ReactContext>? = null

		private fun startKeepAliveTask(context: ReactContext) {
			val tasks = HeadlessJsTaskContext.getInstance(context)
			val current = taskId
			if (current != null && taskContext?.get() === context && tasks.isTaskRunning(current)) return
			// timeout 0 = no timeout; allowed in the foreground because the app is usually open when an
			// operation starts.
			taskId = tasks.startTask(HeadlessJsTaskConfig(TASK_KEY, Arguments.createMap(), 0, true))
			taskContext = WeakReference(context)
		}

		private fun finishKeepAliveTask() {
			val id = taskId ?: return
			val context = taskContext?.get()
			taskId = null
			taskContext = null
			if (context == null) return
			val tasks = HeadlessJsTaskContext.getInstance(context)
			if (tasks.isTaskRunning(id)) tasks.finishTask(id)
		}

		/** Called by the service when it is destroyed for any reason. */
		fun onServiceStopped() {
			UiThreadUtil.runOnUiThread { finishKeepAliveTask() }
		}
	}
}
