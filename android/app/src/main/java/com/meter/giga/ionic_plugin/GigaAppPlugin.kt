package com.meter.giga.ionic_plugin


import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlarmManager
import android.app.AlertDialog
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import androidx.core.content.ContextCompat
import androidx.core.net.toUri
import androidx.work.Data
import androidx.work.OneTimeWorkRequestBuilder
// import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkManager
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import com.google.android.play.core.appupdate.AppUpdateManagerFactory
import com.google.android.play.core.install.model.AppUpdateType
import com.google.android.play.core.install.model.UpdateAvailability
import com.google.gson.GsonBuilder
import com.meter.giga.MainActivity
import com.meter.giga.alarm_scheduler.AlarmHelper
import com.meter.giga.alarm_scheduler.AlarmHelper.getNextSlotRange
import com.meter.giga.alarm_scheduler.AlarmHelper.getSlotStartHour
import com.meter.giga.data.models.requests.ConnectivityRecordRequestModel
import com.meter.giga.domain.entity.SpeedTestResultEntity
import com.meter.giga.domain.entity.history.MeasurementsItem
import com.meter.giga.domain.entity.request.SpeedTestResultRequestEntity
import com.meter.giga.prefrences.AlarmSharedPref
import com.meter.giga.prefrences.PingStore
import com.meter.giga.utils.AppLogger
import com.meter.giga.utils.AppUpdateCheckEventBus
import com.meter.giga.utils.BatteryOptimizationHelper
import com.meter.giga.utils.Constants.BASE_URL
import com.meter.giga.utils.Constants.ENV_TYPE
import com.meter.giga.utils.Constants.FIRST_15_MIN
import com.meter.giga.utils.Constants.IP_INFO_TOKEN
import com.meter.giga.utils.Constants.MLAB_UPLOAD_KEY
import com.meter.giga.utils.Constants.REGISTRATION_BROWSER_ID
import com.meter.giga.utils.Constants.REGISTRATION_COUNTRY_CODE
import com.meter.giga.utils.Constants.REGISTRATION_GIGA_SCHOOL_ID
import com.meter.giga.utils.Constants.REGISTRATION_IP_ADDRESS
import com.meter.giga.utils.Constants.REGISTRATION_SCHOOL_ID
import com.meter.giga.utils.Constants.SCHEDULE_TYPE
import com.meter.giga.utils.Constants.SCHEDULE_TYPE_DAILY
import com.meter.giga.utils.Constants.SCHEDULE_TYPE_FIRST
import com.meter.giga.utils.Constants.SCHEDULE_TYPE_MANUAL
import com.meter.giga.utils.Constants.SCHEDULE_TYPE_START
import com.meter.giga.utils.GigaUtil
import com.meter.giga.worker.NetworkTestWorker
import com.meter.giga.utils.NotificationHelper
import com.meter.giga.utils.PluginEvent
import com.meter.giga.worker.CloudflareLatencyProbe
import com.meter.giga.worker.PingRunner
import com.meter.giga.worker.PingScheduler
import com.meter.giga.worker.TestFailureReason
import com.meter.giga.worker.await
import io.sentry.Sentry
import io.sentry.SentryLevel
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicBoolean

/** Capacitor permission alias for ACCESS_BACKGROUND_LOCATION. */
private const val BACKGROUND_LOCATION_ALIAS = "backgroundLocation"

/**
 * Capacitor plugin implementation used as a bridge between
 * the Ionic UI layer and Android native components.
 *
 * <p>This plugin provides functionalities such as:
 * <ul>
 *   <li>Starting manual speed tests.</li>
 *   <li>Scheduling background speed test alarms.</li>
 *   <li>Managing registration and environment data.</li>
 *   <li>Returning historical speed test data.</li>
 *   <li>Checking Google Play app updates.</li>
 *   <li>Sending real-time speed test updates to the UI.</li>
 * </ul>
 */
@CapacitorPlugin(
  name = "GigaAppPlugin",
  permissions = [
    // Declared on its own alias so it is never requested together with fine/coarse
    // location (a combined request is ignored by the system on Android 11+).
    Permission(
      strings = [Manifest.permission.ACCESS_BACKGROUND_LOCATION],
      alias = BACKGROUND_LOCATION_ALIAS
    )
  ]
)
open class GigaAppPlugin : Plugin() {

  // Create singleton instance of Giga App Plugin
  companion object {
    /**
     * A lost callback must never block the automatic battery prompt for good, so the
     * pending state expires. Generous, because the user may linger on the settings page.
     */
    private const val BACKGROUND_REQUEST_MAX_PENDING_MS = 5 * 60_000L

    /** [SystemClock.elapsedRealtime] when the request started; 0 when none is in flight. */
    @Volatile
    private var backgroundRequestStartedAt = 0L

    /**
     * True while a background location request is in flight, from the moment it starts until
     * its callback runs (including the Android 11+ settings page). MainActivity uses it to
     * hold back the battery prompt it would otherwise show from onResume. The state clears
     * on the callback, on every failure path, when the plugin is destroyed, and after
     * [BACKGROUND_REQUEST_MAX_PENDING_MS].
     */
    @JvmStatic
    fun isBackgroundLocationRequestPending(): Boolean {
      val startedAt = backgroundRequestStartedAt
      if (startedAt == 0L) return false
      if (SystemClock.elapsedRealtime() - startedAt > BACKGROUND_REQUEST_MAX_PENDING_MS) {
        backgroundRequestStartedAt = 0L
        return false
      }
      return true
    }

    private fun setBackgroundLocationRequestPending(pending: Boolean) {
      backgroundRequestStartedAt = if (pending) SystemClock.elapsedRealtime() else 0L
    }

    /** Shorter than the request expiry: a lost clear must not hold the battery prompt for long. */
    private const val LOCATION_FLOW_MAX_ACTIVE_MS = 2 * 60_000L

    /**
     * How often to refresh [locationFlowStartedAt] while the background-location
     * explainer is on screen. The flag itself expires after
     * [LOCATION_FLOW_MAX_ACTIVE_MS]; a user can sit on the dialog longer than that.
     */
    private const val LOCATION_FLOW_REFRESH_MS = 30_000L

    /** Fallback when the web layer sends a blank button label. */
    private const val DEFAULT_EXPLAINER_BUTTON = "Continue"

    /** [SystemClock.elapsedRealtime] when the web layer started the location flow; 0 when not. */
    @Volatile
    private var locationFlowStartedAt = 0L

    /**
     * True while the web layer says the location permission flow is running (set through
     * [setLocationFlowActive]). It covers the gap between the foreground dialog closing and
     * the background request starting. MainActivity holds back the battery prompt it would
     * show from onResume while this or [isBackgroundLocationRequestPending] is true. It
     * clears when the web layer clears it, when the plugin is destroyed, and after
     * [LOCATION_FLOW_MAX_ACTIVE_MS].
     */
    @JvmStatic
    fun isLocationFlowActive(): Boolean {
      val startedAt = locationFlowStartedAt
      if (startedAt == 0L) return false
      if (SystemClock.elapsedRealtime() - startedAt > LOCATION_FLOW_MAX_ACTIVE_MS) {
        locationFlowStartedAt = 0L
        return false
      }
      return true
    }

    private fun setLocationFlowActiveState(active: Boolean) {
      locationFlowStartedAt = if (active) SystemClock.elapsedRealtime() else 0L
    }

    /**
     * Singleton instance of the plugin used for
     * sending events to the Capacitor UI layer.
     */
    private var pluginInstance: GigaAppPlugin? = null

    private lateinit var notificationHelper: NotificationHelper

    /**
     * Sends real-time speed test progress updates to the Ionic UI.
     *
     * <p>The event includes:
     * <ul>
     *   <li>Current download speed.</li>
     *   <li>Current upload speed.</li>
     *   <li>Current speed test status.</li>
     * </ul>
     *
     * @param downloadSpeed current download speed value.
     * @param uploadSpeed current upload speed value.
     * @param testStatus current speed test state.
     */
    fun sendSpeedUpdate(downloadSpeed: Double, uploadSpeed: Double, testStatus: String) {
      pluginInstance?.let {
        val data = JSObject().apply {
          put("downloadSpeed", downloadSpeed)
          put("uploadSpeed", uploadSpeed)
          put("testStatus", testStatus)
        }
        AppLogger.d("Giga Meter Plugin", "sendSpeedUpdate: $data")
        it.notifyListeners("speedTestUpdate", data)
      }
    }

    /**
     * Sends an offline/no-network state update to the Ionic UI.
     *
     * <p>This event is emitted when internet connectivity
     * is unavailable during speed test execution.
     */
    fun sendNoNetworkError() {
      pluginInstance?.let {
        val data = JSObject().apply {
          put("testStatus", "offline")
        }
        AppLogger.d("Giga Meter Plugin", "sendSpeedUpdate: $data")
        it.notifyListeners("speedTestUpdate", data)
      }
    }

    /**
     * Copies sent to the WebView. The posted result is not modified.
     */
    private fun webViewCopies(
      speedTestData: SpeedTestResultRequestEntity?,
      measurementsItem: MeasurementsItem?,
    ): Pair<SpeedTestResultRequestEntity?, MeasurementsItem?> {
      if (speedTestData == null && measurementsItem == null) {
        return null to null
      }
      val bytes = measurementsItem?.dataUsage?.download ?: 0L
      val uiResults = GigaUtil.resultsForUi(
        speedTestData?.results ?: measurementsItem?.results,
        bytes,
      )
      return speedTestData?.copy(results = uiResults) to
        measurementsItem?.copy(results = uiResults)
    }

    /**
     * Sends completed speed test results to the Ionic UI.
     *
     * <p>The result payload contains:
     * <ul>
     *   <li>Speed test response data.</li>
     *   <li>Measurement details.</li>
     *   <li>Completion status.</li>
     * </ul>
     *
     * @param speedTestData final speed test response data.
     * @param measurementsItem measurement metadata/details.
     */
    fun sendSpeedTestCompleted(
      speedTestData: SpeedTestResultRequestEntity,
      measurementsItem: MeasurementsItem
    ) {
      pluginInstance?.let {
        AppLogger.d("Giga Meter Plugin", "sendSpeedTestCompleted")
        val (uiSpeedTestData, uiMeasurementsItem) =
          webViewCopies(speedTestData, measurementsItem)
        val speedTestResultEntity = SpeedTestResultEntity(
          speedTestData = uiSpeedTestData,
          testStatus = "complete",
          measurementsItem = uiMeasurementsItem
        )
        val jsonString = GsonBuilder()
          .serializeNulls()
          .create().toJson(speedTestResultEntity)
        val data = JSObject(jsonString)
        AppLogger.d("Giga Meter Plugin", "sendSpeedTestCompleted $data")
        it.notifyListeners("speedTestUpdate", data as JSObject?)
      }
    }

    /**
     * Sends failed speed test details to the Ionic UI.
     *
     * <p>This method is invoked when the speed test
     * execution ends with an error.
     *
     * @param speedTestData optional partial speed test result.
     * @param measurementsItem optional measurement metadata.
     */
    fun sendSpeedTestCompletedWithError(
      speedTestData: SpeedTestResultRequestEntity?,
      measurementsItem: MeasurementsItem?
    ) {
      pluginInstance?.let {
        AppLogger.d("Giga Meter Plugin", "sendSpeedTestCompletedWithError")
        val (uiSpeedTestData, uiMeasurementsItem) =
          webViewCopies(speedTestData, measurementsItem)
        val speedTestResultEntity = SpeedTestResultEntity(
          speedTestData = uiSpeedTestData,
          testStatus = "onerror",
          measurementsItem = uiMeasurementsItem
        )
        val jsonString = GsonBuilder()
          .serializeNulls()
          .create().toJson(speedTestResultEntity)
        val data = JSObject(jsonString)
        AppLogger.d("Giga Meter Plugin", "sendSpeedTestCompletedWithError $data")
        it.notifyListeners("speedTestUpdate", data as JSObject?)
      }
    }

    /**
     * Sends a speed test started event to the Ionic UI.
     *
     * <p>This indicates that the network test process
     * has started execution.
     */
    fun sendSpeedTestStarted() {
      pluginInstance?.let {
        AppLogger.d("Giga Meter Plugin", "sendSpeedTestStarted")
        val data = JSObject().apply {
          put("testStatus", "onstart")
        }
        it.notifyListeners("speedTestUpdate", data)
      }
    }

    /**
     * Sends an event indicating server discovery has started.
     *
     * <p>This occurs before selecting the optimal
     * speed test server.
     */
    fun sendServerDiscoveryStarted() {
      pluginInstance?.let {
        AppLogger.d("Giga Meter Plugin", "server_discovery")
        val data = JSObject().apply {
          put("testStatus", "server_discovery")
        }
        it.notifyListeners("speedTestUpdate", data)
      }
    }

    /**
     * Sends an event indicating server discovery
     * and selection is completed.
     */
    fun sendServerDiscoveryCompleted() {
      pluginInstance?.let {
        AppLogger.d("Giga Meter Plugin", "server_chosen")
        val data = JSObject().apply {
          put("testStatus", "server_chosen")
        }
        it.notifyListeners("speedTestUpdate", data)
      }
    }
  }

  @Volatile
  private var backgroundLocationExplainerDialog: AlertDialog? = null
  @Volatile
  private var backgroundLocationExplainerCall: PluginCall? = null
  private val backgroundLocationExplainerResolved = AtomicBoolean(true)
  private val backgroundLocationExplainerOpen = AtomicBoolean(false)
  private val explainerFlowHandler = Handler(Looper.getMainLooper())
  private val explainerFlowRefreshRunnable = object : Runnable {
    override fun run() {
      if (!backgroundLocationExplainerOpen.get()) {
        return
      }
      setLocationFlowActiveState(true)
      if (!backgroundLocationExplainerOpen.get()) {
        return
      }
      explainerFlowHandler.postDelayed(this, LOCATION_FLOW_REFRESH_MS)
    }
  }

  /**
   * Called when the Capacitor plugin is loaded.
   *
   * <p>This stores the plugin instance for later use
   * in sending events back to the UI layer.
   */
  override fun load() {
    pluginInstance = this
    notificationHelper = NotificationHelper(context)
  }

  /**
   * Retrieves the Android device ID and returns it
   * to the Ionic UI layer.
   *
   * <p>The device ID is also persisted in shared preferences.
   *
   * @param call Capacitor plugin call instance.
   */
  @SuppressLint("HardwareIds")
  @PluginMethod
  fun getAndroidId(call: PluginCall) {
    val androidId = Settings.Secure.getString(
      context.contentResolver,
      Settings.Secure.ANDROID_ID
    )
    AppLogger.d("GIGA Android", androidId)
    val ret = JSObject()
    try {
      val context = context
      val alarmPrefs = AlarmSharedPref(context)
      alarmPrefs.deviceHardwareId = androidId
      ret.put("androidId", androidId)
    } catch (e: JSONException) {
      call.reject("Error getting Android ID")
      return
    }
    call.resolve(ret)
  }

  /**
   * Current battery usage setting, so the home page can show a notice while
   * daily tests may be delayed or skipped.
   */
  @PluginMethod
  fun getBatteryOptimizationStatus(call: PluginCall) {
    val status = BatteryOptimizationHelper.refreshStatus(context)
    val ret = JSObject()
    ret.put("status", status.name.lowercase())
    call.resolve(ret)
  }

  /**
   * Shows the onboarding battery request after the location permission prompt closes.
   */
  @PluginMethod
  fun requestOnboardingBatteryPrompt(call: PluginCall) {
    val host = activity
    if (host !is MainActivity) {
      call.reject("Battery settings are unavailable")
      return
    }
    host.runOnUiThread { host.showOnboardingBatteryPrompt() }
    call.resolve()
  }

  private fun isPermissionGranted(permission: String): Boolean =
    ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED

  private fun hasForegroundLocation(): Boolean =
    isPermissionGranted(Manifest.permission.ACCESS_FINE_LOCATION) ||
      isPermissionGranted(Manifest.permission.ACCESS_COARSE_LOCATION)

  /**
   * Current location permission state: `foreground` is "precise", "approximate" or "denied";
   * `background` is true when tests may read location while the app is closed.
   */
  private fun locationPermissionStatus(): JSObject {
    val foreground = when {
      isPermissionGranted(Manifest.permission.ACCESS_FINE_LOCATION) -> "precise"
      isPermissionGranted(Manifest.permission.ACCESS_COARSE_LOCATION) -> "approximate"
      else -> "denied"
    }
    // Below API 29 there is no separate background permission.
    val background = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      isPermissionGranted(Manifest.permission.ACCESS_BACKGROUND_LOCATION)
    } else {
      foreground != "denied"
    }
    return JSObject().apply {
      put("foreground", foreground)
      put("background", background)
    }
  }

  /**
   * Marks the web layer's location permission flow as running (`active: true`) or finished
   * (`active: false`; missing means false), so MainActivity does not show the onboarding
   * battery prompt from onResume in between. Always resolves `{}`. It expires on its own
   * after 2 minutes, so call it again with `true` to extend it. It does not gate
   * [requestOnboardingBatteryPrompt].
   */
  @PluginMethod
  fun setLocationFlowActive(call: PluginCall) {
    setLocationFlowActiveState(call.getBoolean("active", false) == true)
    call.resolve()
  }

  /**
   * Shows a one-button native explainer before the background-location settings
   * page. Input `{ title, message, button }` is all optional strings (blank
   * default). Resolves `{}` and shows nothing when title or message is blank
   * after trim, when the activity is gone or finishing, when create/show throws,
   * or when another explainer is already up. Button blank becomes "Continue".
   * Never rejects. Keeps [isLocationFlowActive] true while the dialog is showing.
   * The call is held on this plugin until resolve; do not mark it keep-alive
   * (that would leave the JS promise pending after the first response).
   */
  @PluginMethod
  fun showBackgroundLocationExplainer(call: PluginCall) {
    try {
      val title = call.getString("title").orEmpty().trim()
      val message = call.getString("message").orEmpty().trim()
      val button = call.getString("button").orEmpty().trim()
        .ifEmpty { DEFAULT_EXPLAINER_BUTTON }

      if (title.isEmpty() || message.isEmpty()) {
        call.resolve(JSObject())
        return
      }

      val host = activity
      if (host == null || !isExplainerHostUsable(host)) {
        call.resolve(JSObject())
        return
      }

      if (!backgroundLocationExplainerOpen.compareAndSet(false, true)) {
        call.resolve(JSObject())
        return
      }

      backgroundLocationExplainerResolved.set(false)
      backgroundLocationExplainerCall = call

      host.runOnUiThread {
        showBackgroundLocationExplainerOnUi(title, message, button)
      }
    } catch (e: Exception) {
      AppLogger.d(
        "GIGA Location",
        "Background location explainer failed: ${e.javaClass.simpleName}"
      )
      if (backgroundLocationExplainerCall === call) {
        abortBackgroundLocationExplainer()
      } else {
        resolveEmptyQuietly(call)
      }
    }
  }

  private fun isExplainerHostUsable(host: Activity): Boolean =
    !host.isFinishing && !host.isDestroyed

  private fun showBackgroundLocationExplainerOnUi(
    title: String,
    message: String,
    button: String,
  ) {
    // Destroy or a failed post may have already resolved the saved call.
    if (!backgroundLocationExplainerOpen.get() || backgroundLocationExplainerResolved.get()) {
      return
    }

    val current = activity
    if (current == null || !isExplainerHostUsable(current)) {
      abortBackgroundLocationExplainer()
      return
    }

    if (backgroundLocationExplainerDialog?.isShowing == true) {
      // Flags and the field disagreed: a leftover dialog is up, but this
      // session still holds a PluginCall. Abort so the call cannot stay pending.
      abortBackgroundLocationExplainer()
      return
    }

    var created: AlertDialog? = null
    try {
      val dialog = AlertDialog.Builder(current)
        .setTitle(title)
        .setMessage(message)
        .setCancelable(false)
        .setPositiveButton(button) { d, _ -> d.dismiss() }
        .create()
      created = dialog

      dialog.setOnDismissListener {
        // Only the current dialog owns the saved call. A stale dismiss must
        // not resolve a newer call that replaced it.
        if (backgroundLocationExplainerDialog === dialog) {
          finishBackgroundLocationExplainer()
        }
      }

      if (!backgroundLocationExplainerOpen.get() || backgroundLocationExplainerResolved.get()) {
        try {
          dialog.dismiss()
        } catch (_: Exception) {
        }
        return
      }

      if (!isExplainerHostUsable(current)) {
        abortBackgroundLocationExplainer(dialog)
        return
      }

      dialog.show()
      backgroundLocationExplainerDialog = dialog
      setLocationFlowActiveState(true)
      startExplainerFlowRefresh()
    } catch (e: Exception) {
      AppLogger.d(
        "GIGA Location",
        "Background location explainer show failed: ${e.javaClass.simpleName}"
      )
      abortBackgroundLocationExplainer(created)
    }
  }

  private fun startExplainerFlowRefresh() {
    explainerFlowHandler.removeCallbacks(explainerFlowRefreshRunnable)
    explainerFlowHandler.postDelayed(explainerFlowRefreshRunnable, LOCATION_FLOW_REFRESH_MS)
  }

  private fun stopExplainerFlowRefresh() {
    explainerFlowHandler.removeCallbacks(explainerFlowRefreshRunnable)
  }

  private fun finishBackgroundLocationExplainer() {
    stopExplainerFlowRefresh()
    setLocationFlowActiveState(true)
    clearBackgroundLocationExplainer()
    resolveBackgroundLocationExplainerOnce()
  }

  /**
   * Drops the dialog (if any) and resolves the saved call without refreshing
   * the location-flow flag. Used when the activity is dying or show failed.
   */
  private fun abortBackgroundLocationExplainer(dialogToDismiss: AlertDialog? = null) {
    stopExplainerFlowRefresh()
    val dialog = dialogToDismiss ?: backgroundLocationExplainerDialog
    clearBackgroundLocationExplainer()
    try {
      dialog?.dismiss()
    } catch (e: Exception) {
      AppLogger.d(
        "GIGA Location",
        "Background location explainer dismiss failed: ${e.javaClass.simpleName}"
      )
    }
    resolveBackgroundLocationExplainerOnce()
  }

  private fun clearBackgroundLocationExplainer() {
    backgroundLocationExplainerOpen.set(false)
    backgroundLocationExplainerDialog = null
  }

  private fun resolveBackgroundLocationExplainerOnce() {
    if (!backgroundLocationExplainerResolved.compareAndSet(false, true)) {
      return
    }
    val saved = backgroundLocationExplainerCall
    backgroundLocationExplainerCall = null
    resolveEmptyQuietly(saved)
  }

  private fun resolveEmptyQuietly(call: PluginCall?) {
    if (call == null) {
      return
    }
    try {
      call.resolve(JSObject())
    } catch (e: Exception) {
      AppLogger.d(
        "GIGA Location",
        "Background location explainer resolve failed: ${e.javaClass.simpleName}"
      )
    }
  }

  /**
   * Resolves `{ foreground: "precise" | "approximate" | "denied", background: boolean }`
   * without prompting.
   */
  @PluginMethod
  fun getLocationPermissionStatus(call: PluginCall) {
    call.resolve(locationPermissionStatus())
  }

  /**
   * Resolves `{ label: string | null }` with the localized "Allow all the time" text the
   * system shows on the app's location settings page (API 30+). `label` is null below API 30,
   * when the system gives a blank text, or on any failure; the call never rejects and never
   * prompts. The key is always present, with a JSON null when there is no label.
   */
  @PluginMethod
  fun getBackgroundLocationOptionLabel(call: PluginCall) {
    val label: String? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      try {
        context.packageManager.backgroundPermissionOptionLabel.toString()
          .takeIf { it.isNotBlank() }
      } catch (e: Exception) {
        null
      }
    } else {
      null
    }
    call.resolve(JSObject().apply { put("label", label ?: JSONObject.NULL) })
  }

  /**
   * Requests only ACCESS_BACKGROUND_LOCATION (API 29+), never together with foreground
   * location. Resolves with the same shape as [getLocationPermissionStatus], read after the
   * system flow ends. Without foreground location, below API 29, or when already granted,
   * it resolves with the current status and shows nothing. On API 30+ the system opens the
   * app's location settings ("Allow all the time") and the call resolves when the user returns.
   */
  @PluginMethod
  fun requestBackgroundLocation(call: PluginCall) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q ||
      !hasForegroundLocation() ||
      isPermissionGranted(Manifest.permission.ACCESS_BACKGROUND_LOCATION)
    ) {
      call.resolve(locationPermissionStatus())
      return
    }
    if (activity == null) {
      call.reject("Location permission request is unavailable")
      return
    }
    // Set before the request so MainActivity.onResume never sees a gap; cleared in the
    // callback and in the catch below.
    setBackgroundLocationRequestPending(true)
    try {
      requestPermissionForAlias(
        BACKGROUND_LOCATION_ALIAS,
        call,
        "backgroundLocationPermissionCallback"
      )
    } catch (e: Exception) {
      setBackgroundLocationRequestPending(false)
      AppLogger.d("GIGA Location", "Background location request failed: ${e.javaClass.simpleName}")
      call.reject("Could not request background location")
    }
  }

  override fun handleOnDestroy() {
    // The saved call dies with the activity, so its callback will not run.
    setBackgroundLocationRequestPending(false)
    explainerFlowHandler.removeCallbacksAndMessages(null)
    abortBackgroundLocationExplainer()
    setLocationFlowActiveState(false)
    super.handleOnDestroy()
  }

  /**
   * Capacitor calls this once the background request ends. The status is read again instead
   * of trusting the result, because Android 11+ reports it after the settings page closes.
   */
  @PermissionCallback
  fun backgroundLocationPermissionCallback(call: PluginCall) {
    setBackgroundLocationRequestPending(false)
    call.resolve(locationPermissionStatus())
  }

  /**
   * Opens the system request for unrestricted battery usage from the home-page notice.
   */
  @PluginMethod
  fun openBatterySettings(call: PluginCall) {
    val host = activity
    if (host !is MainActivity) {
      call.reject("Battery settings are unavailable")
      return
    }
    host.openBatterySettingsFromHome()
    call.resolve()
  }

  /**
   * Starts a manual speed test execution initiated
   * by the user from the Ionic UI.
   *
   * <p>This method:
   * <ul>
   *   <li>Enqueues NetworkTestWorker so first/manual tests POST like daily ones.</li>
   *   <li>Checks whether future alarms already exist.</li>
   *   <li>Schedules a fallback alarm if required.</li>
   * </ul>
   *
   * @param call Capacitor plugin call containing schedule details.
   */
  @PluginMethod
  fun executeManualSpeedTest(call: PluginCall) {
    val context = context
    val scheduleType = call.getString(SCHEDULE_TYPE) ?: SCHEDULE_TYPE_MANUAL
    AppLogger.d("GIGA GigaAppPlugin", "Manual Speed Test ${scheduleType}")
    val hasNotificationPermission = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      ContextCompat.checkSelfPermission(
        context,
        Manifest.permission.POST_NOTIFICATIONS
      ) == PackageManager.PERMISSION_GRANTED
    } else true
    if (hasNotificationPermission) {
      val data = Data.Builder()
        .putString(SCHEDULE_TYPE, scheduleType)
        .build()
      val workRequestBuilder = OneTimeWorkRequestBuilder<NetworkTestWorker>()
        .setInputData(data)
      // Expedited disabled while testing plain one-time work
      // if (scheduleType == SCHEDULE_TYPE_FIRST ||
      //   scheduleType == SCHEDULE_TYPE_START ||
      //   scheduleType == SCHEDULE_TYPE_DAILY
      // ) {
      //   workRequestBuilder.setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
      // }
      WorkManager.getInstance(context).enqueue(workRequestBuilder.build())

      val alarmPrefs = AlarmSharedPref(context)
      if (GigaUtil.checkIfFutureAlarmScheduled(alarmPrefs)) {
        AppLogger.d("GIGA GigaAppPlugin", "Alarm is already scheduled")
      } else {
        AppLogger.d(
          "GIGA GigaAppPlugin",
          "Schedule the next alarm as fallback if no future scheduled speed test."
        )
        scheduleAlarm(context, alarmPrefs)
      }
    } else {
      AppLogger.d(
        "GIGA GigaAppPlugin",
        "Notification permission denied, skipping manual speed test worker"
      )
      Sentry.captureMessage(
        "Speed test skipped, notification permission missing",
        SentryLevel.WARNING
      ) { scope ->
        scope.setTag("schedule_type", scheduleType)
        TestFailureReason.NOTIFICATIONS_NEEDED.applyTo(scope)
      }
      sendSpeedTestCompletedWithError(null, null)
    }
    call.resolve()
  }

  /**
   * Returns historical speed test measurement data
   * stored in shared preferences.
   *
   * <p>The data is converted into a format compatible
   * with the Capacitor JavaScript layer.
   *
   * @param call Capacitor plugin call instance.
   */
  @PluginMethod
  fun getHistoricalSpeedTestData(call: PluginCall) {
    try {
      val context = context
      val alarmPrefs = AlarmSharedPref(context)
      val speedTestHistoricalData = alarmPrefs.oldSpeedTestData
      val jsonArray = JSONArray(speedTestHistoricalData)
      AppLogger.d("GIGA GigaAppPlugin jsonArray", "$jsonArray")
      // Convert JSONArray to JSArray
      val jsArray = JSArray()
      for (i in 0 until jsonArray.length()) {
        val jsonObjectString = jsonArray.getString(i)
        val repaired = try {
          GigaUtil.measurementJsonForUi(jsonObjectString)
        } catch (e: Exception) {
          jsonObjectString
        }
        val innerJsonObject = JSONObject(repaired)
        AppLogger.d("GIGA GigaAppPlugin jsonArray", "$innerJsonObject")
        jsArray.put(innerJsonObject)
      }
      val measurements = JSObject()
      measurements.put("measurements", jsArray)
      val result = JSObject()
      result.put("historicalData", measurements)
      call.resolve(result)
    } catch (e: JSONException) {
      call.reject("Failed to parse JSON array", e)
    }
  }

  /**
   * Stores registration and scheduling data received
   * from the Ionic UI layer.
   *
   * <p>This method:
   * <ul>
   *   <li>Resets existing stored data.</li>
   *   <li>Saves new school/device registration details.</li>
   *   <li>Schedules background alarms for speed tests.</li>
   * </ul>
   *
   * @param call Capacitor plugin call containing registration data.
   */
  @PluginMethod
  fun storeAndScheduleSpeedTest(call: PluginCall) {
    AppLogger.d("GIGA GigaAppPlugin", "Start Command Via Plugin")
    val context = context
    val browserId = call.getString(REGISTRATION_BROWSER_ID)
    val schoolId = call.getString(REGISTRATION_SCHOOL_ID)
    val gigaSchoolId = call.getString(REGISTRATION_GIGA_SCHOOL_ID)
    val countryCode = call.getString(REGISTRATION_COUNTRY_CODE)
    val ipAddress = call.getString(REGISTRATION_IP_ADDRESS)
    val mlabUploadKey = call.getString(MLAB_UPLOAD_KEY)
    val baseUrl = call.getString(BASE_URL)
    val ipInfoToken = call.getString(IP_INFO_TOKEN)
    AppLogger.d("GIGA GigaAppPlugin mlabUploadKey", "$mlabUploadKey")
    val alarmPrefs = AlarmSharedPref(context)
    //Reset the existing stored data from shared preferences
    alarmPrefs.resetAllData()
    //Set the new registration data in shared preferences
    alarmPrefs.countryCode = countryCode ?: ""
    alarmPrefs.schoolId = schoolId ?: ""
    alarmPrefs.gigaSchoolId = gigaSchoolId ?: ""
    alarmPrefs.ipAddress = ipAddress ?: ""
    alarmPrefs.baseUrl = baseUrl ?: ""
    alarmPrefs.ipInfoToken = ipInfoToken ?: " "
    alarmPrefs.browserId = browserId ?: ""
    alarmPrefs.mlabUploadKey = mlabUploadKey ?: ""
    scheduleAlarm(context, alarmPrefs)
    PingStore(context).resetSchoolState()
    PingScheduler.schedule(context)
    Sentry.configureScope { scope ->
      scope.setTag(
        "School ID", schoolId
      )
      scope.setTag(
        "School GIGA ID", gigaSchoolId
      )
    }
    call.resolve()
  }

  /**
   * Stores the selected application environment
   * in shared preferences.
   *
   * <p>Examples:
   * <ul>
   *   <li>development</li>
   *   <li>staging</li>
   *   <li>production</li>
   * </ul>
   *
   * @param call Capacitor plugin call containing environment details.
   */
  @PluginMethod
  fun storeEnvironment(call: PluginCall) {
    AppLogger.d("GIGA GigaAppPlugin", "Start Command Via Plugin")
    val context = context
    val env = call.getString(ENV_TYPE)
    val alarmPrefs = AlarmSharedPref(context)
    alarmPrefs.environment = env ?: "development"
    call.resolve()
  }

  /**
   * Checks whether a new application update
   * is available in Google Play Store.
   *
   * <p>This method:
   * <ul>
   *   <li>Fetches Play Store update information.</li>
   *   <li>Validates flexible update availability.</li>
   *   <li>Posts update events to the event bus.</li>
   *   <li>Logs update details into Sentry.</li>
   * </ul>
   *
   * @return update status message.
   */
  private suspend fun checkAppUpdate(): String {
    return withContext(Dispatchers.IO) {
      try {
        val appUpdateManager =
          AppUpdateManagerFactory.create(context)

        // WAIT for Play Store response
        val info = appUpdateManager.appUpdateInfo.await()
        if (info.updateAvailability() == UpdateAvailability.UPDATE_AVAILABLE &&
          info.isUpdateTypeAllowed(AppUpdateType.FLEXIBLE)
        ) {
          AppLogger.d("Update", "Update available and allowed")
          AppUpdateCheckEventBus.post(
            PluginEvent(PluginEvent.ACTION_APP_CHECK_AVAILABLE, "Update available and allowed")
          )
        } else {
          AppLogger.d("Update", "No update OR not allowed")
          AppUpdateCheckEventBus.post(
            PluginEvent(PluginEvent.ACTION_APP_CHECK_NOT_AVAILABLE, "No update available")
          )
          return@withContext "No update available"
        }
        return@withContext "Done"
      } catch (e: Exception) {
        Sentry.captureMessage("Updated Checker Failed due to ${e.message}")
        AppUpdateCheckEventBus.post(
          PluginEvent(PluginEvent.ACTION_APP_CHECK_NOT_AVAILABLE, "No update available")
        )
        return@withContext "App update is not allowed"
      }
    }
  }

  /**
   * Invokes asynchronous app update validation
   * from the Ionic UI layer.
   *
   * <p>The final update status result is returned
   * back to the Capacitor UI layer.
   *
   * @param call Capacitor plugin call instance.
   */
  @PluginMethod
  fun checkAppUpdateAvailable(call: PluginCall) {
    AppLogger.d("GIGA GigaAppPlugin", "Start Command Via Plugin")
    val context = context
    CoroutineScope(Dispatchers.IO).launch {
      try {
        val result = checkAppUpdate()
        val ret = JSObject()
        ret.put("value", result)
        call.resolve(ret)
      } catch (e: Exception) {
        call.reject(e.message)
      }
    }
  }


  /**
   * Clears all stored registration and scheduling data
   * from shared preferences.
   *
   * @param call Capacitor plugin call instance.
   */
  @PluginMethod
  fun clearStoredData(call: PluginCall) {
    val context = context
    val alarmPrefs = AlarmSharedPref(context)
    alarmPrefs.resetAllData()
    val tags = listOf(
      SCHEDULE_TYPE_DAILY,
      SCHEDULE_TYPE_START,
      FIRST_15_MIN
    )
    tags.forEach { tag ->
      AlarmHelper.cancelExactAlarm(context, tag)
    }
    PingScheduler.cancel(context)
    PingStore(context).resetSchoolState()
    Sentry.removeTag("School ID")
    Sentry.removeTag("School GIGA ID")
    call.resolve()
  }


  /**
   * Returns the latest ping check for the dashboard, as
   * { result: { timestamp, isConnected, latency, errorMessage } },
   * or an empty object if no check was taken yet.
   *
   * @param call Capacitor plugin call instance.
   */
  @PluginMethod
  fun getLatestPingResult(call: PluginCall) {
    call.resolve(pingResultToJs(PingStore(context).lastResult))
  }

  /**
   * Runs one ping cycle now, used before the first speed test, and
   * resolves like [getLatestPingResult] with the check it took or reused.
   *
   * @param call Capacitor plugin call instance.
   */
  @PluginMethod
  fun runPingCheck(call: PluginCall) {
    val context = context
    CoroutineScope(Dispatchers.IO).launch {
      try {
        val record = PingRunner(
          prefs = AlarmSharedPref(context),
          store = PingStore(context),
          probe = CloudflareLatencyProbe()
        ).run()
        call.resolve(pingResultToJs(record))
      } catch (e: Exception) {
        Sentry.captureException(e)
        call.reject("Ping check failed: ${e.message}")
      }
    }
  }

  private fun pingResultToJs(record: ConnectivityRecordRequestModel?): JSObject {
    val ret = JSObject()
    if (record != null) {
      ret.put("result", JSObject().apply {
        put("timestamp", record.timestamp)
        put("isConnected", record.isConnected)
        put("latency", record.latency)
        put("errorMessage", record.errorMessage)
      })
    }
    return ret
  }

  @PluginMethod
  fun createNotification(call: PluginCall) {
    val content = call.getString("MESSAGE") ?: "Speed test started"
    try {
      notificationHelper.showOrUpdateNotification(content)
      call.resolve(JSObject().apply { put("success", true) })
    } catch (e: Exception) {
      call.reject("Failed to start notification: ${e.message}")
    }
  }

  @PluginMethod
  fun updateNotification(call: PluginCall) {
    val content = call.getString("MESSAGE") ?: ""
    try {
      notificationHelper.showOrUpdateNotification(content)
      call.resolve(JSObject().apply { put("success", true) })
    } catch (e: Exception) {
      call.reject("Failed to update notification: ${e.message}")
    }
  }

  @PluginMethod
  fun closeNotification(call: PluginCall) {
    try {
      notificationHelper.cancelNotification()
      call.resolve(JSObject().apply { put("success", true) })
    } catch (e: Exception) {
      call.reject("Failed to cancel notification: ${e.message}")
    }
  }

  /**
   * Schedules background alarms for automatic speed tests.
   *
   * <p>The scheduling logic:
   * <ul>
   *   <li>Validates exact alarm permission availability.</li>
   *   <li>Schedules first execution within 15 minutes.</li>
   *   <li>Schedules future executions within generated time slots.</li>
   *   <li>Requests exact alarm permission if unavailable.</li>
   * </ul>
   *
   * @param context application context.
   * @param alarmPrefs shared preference manager containing scheduling data.
   */
  @SuppressLint("ScheduleExactAlarm")
  private fun scheduleAlarm(context: Context, alarmPrefs: AlarmSharedPref) {
    var canScheduleAlarm = true
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      val alarmManager = context.getSystemService(AlarmManager::class.java)
      canScheduleAlarm = alarmManager.canScheduleExactAlarms()
    }

    if (canScheduleAlarm) {
      val now = System.currentTimeMillis()
      val lastExecutionDate = alarmPrefs.lastExecutionDay

      if (alarmPrefs.isNewDay()) {
        alarmPrefs.resetForNewDay()
        val randomIn15Min = now + (Math.random() * (15 * 60 * 1000L)).toLong()
        alarmPrefs.first15ScheduledTime = randomIn15Min
        AppLogger.d("GIGA GigaAppPlugin", "On New Registraion New Day 15 Min $randomIn15Min")
        alarmPrefs.nextExecutionTime = randomIn15Min
        AlarmHelper.scheduleExactAlarm(context, randomIn15Min, "FIRST_15_MIN")
      } else if (alarmPrefs.first15ExecutedTime == -1L) {
        val randomIn15Min = now + (Math.random() * (15 * 60 * 1000L)).toLong()
        alarmPrefs.first15ScheduledTime = randomIn15Min
        AppLogger.d("GIGA GigaAppPlugin", "Not Executed 15 Min $randomIn15Min")
        alarmPrefs.nextExecutionTime = randomIn15Min
        AlarmHelper.scheduleExactAlarm(context, randomIn15Min, "FIRST_15_MIN")
      } else {
        val executedTime = alarmPrefs.first15ExecutedTime
        val currentSlotStartHour = getSlotStartHour(executedTime)
        val range: Pair<Long?, Long?> =
          getNextSlotRange(executedTime, currentSlotStartHour, lastExecutionDate)
        val start: Long = range.first!!
        val end: Long = range.second!!
        val nextAlarmTime = start + (Math.random() * (end - start)).toLong()
        AppLogger.d("GIGA GigaAppPlugin", "For New Slot $nextAlarmTime")
        alarmPrefs.nextExecutionTime = nextAlarmTime
        AlarmHelper.scheduleExactAlarm(context, nextAlarmTime, "NEXT_SLOT")
      }
    } else {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        val intent = Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM)
        intent.data = "package:${context.packageName}".toUri()
        context.startActivity(intent)
      }
    }
  }
}
