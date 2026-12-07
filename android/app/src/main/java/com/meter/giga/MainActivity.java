package com.meter.giga;

import android.Manifest;
import android.app.AlarmManager;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.webkit.WebView;
import android.widget.Toast;

import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.IntentSenderRequest;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.annotation.NonNull;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import androidx.core.view.WindowCompat;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;

import com.getcapacitor.BridgeActivity;
import com.google.android.gms.tasks.Task;
import com.google.android.material.snackbar.Snackbar;
import com.google.android.play.core.appupdate.AppUpdateInfo;
import com.google.android.play.core.appupdate.AppUpdateManager;
import com.google.android.play.core.appupdate.AppUpdateManagerFactory;
import com.google.android.play.core.appupdate.AppUpdateOptions;
import com.google.android.play.core.install.InstallStateUpdatedListener;
import com.google.android.play.core.install.model.AppUpdateType;
import com.google.android.play.core.install.model.InstallStatus;
import com.google.android.play.core.install.model.UpdateAvailability;
import com.meter.giga.app.BuildConfig;
import com.meter.giga.ionic_plugin.GigaAppPlugin;
import com.meter.giga.prefrences.AlarmSharedPref;
import com.meter.giga.utils.AppLogger;
import com.meter.giga.utils.AppUpdateCheckEventBus;
import com.meter.giga.utils.BatteryOptimizationHelper;
import com.meter.giga.utils.BatteryStatus;
import com.meter.giga.utils.Constants;
import com.meter.giga.utils.PluginEvent;
import com.meter.giga.utils.WebViewHistoryRepair;
import com.meter.giga.worker.PingScheduler;
import com.meter.giga.worker.UpdateCheckWorker;

import java.util.Objects;
import java.util.concurrent.TimeUnit;

import io.sentry.Sentry;

public class MainActivity extends BridgeActivity {
  private AppUpdateManager appUpdateManager;
  private static final int REQ_NOTIF_PERMISSION = 101;
  private boolean permissionChainDone = false;
  private boolean batteryRequestPending = false;

  private final AppUpdateCheckEventBus.EventListener pluginEventListener = event ->
    runOnUiThread(() -> handlePluginEvent(event));

  private final ActivityResultLauncher<Intent> alarmPermissionLauncher =
    registerForActivityResult(new ActivityResultContracts.StartActivityForResult(),
      result -> {
        if (isAlarmPermissionGranted()) {
          onAllRequiredPermissionsGranted();
        } else {
          showAlarmMandatoryDialog();
        }
      });

  private final ActivityResultLauncher<Intent> notificationSettingsLauncher =
    registerForActivityResult(new ActivityResultContracts.StartActivityForResult(),
      result -> {
        if (isNotificationPermissionGranted()) {
          checkAlarmPermission(true);
        } else {
          showNotificationMandatoryDialog();
        }
      });

  private final ActivityResultLauncher<Intent> batteryPermissionLauncher =
    registerForActivityResult(new ActivityResultContracts.StartActivityForResult(),
      result -> BatteryOptimizationHelper.INSTANCE.recordPromptResult(this));

  private final ActivityResultLauncher<IntentSenderRequest> updateFlowLauncher =
    registerForActivityResult(new ActivityResultContracts.StartIntentSenderForResult(),
      result -> {
        if (result.getResultCode() != RESULT_OK) {
          AppLogger.INSTANCE.d("Update", "Update flow cancelled");
        }
      });

  private final InstallStateUpdatedListener installStateListener = state -> {
    if (state.installStatus() == InstallStatus.DOWNLOADED) {
      AppLogger.INSTANCE.d("Update", "App is downloaded");
      Sentry.captureMessage("App is downloaded");
      popupSnackbarForCompleteUpdate();
    } else {
      AppLogger.INSTANCE.d("Update", "App download failed");
      Sentry.captureMessage("App download failed");
    }
  };

  @Override
  protected void onCreate(Bundle savedInstanceState) {
    registerPlugin(GigaAppPlugin.class);
    super.onCreate(savedInstanceState);
    WindowCompat.setDecorFitsSystemWindows(getWindow(), true);

    if (BuildConfig.DEBUG) {
      WebView.setWebContentsDebuggingEnabled(true);
    }

    handleIntent(getIntent());

    if (isUiTest()) {
      return;
    }

    // Installs updated from a version without the ping worker are registered
    // already and never call storeAndScheduleSpeedTest again.
    if (isSchoolRegistered()) {
      PingScheduler.schedule(this);
    }
    checkNotificationPermission();
  }

  @Override
  protected void load() {
    WebView webView = findViewById(com.getcapacitor.android.R.id.webview);
    if (webView != null) {
      WebViewHistoryRepair.install(webView);
    }
    super.load();
  }

  @Override
  public void onStart() {
    super.onStart();
    AppUpdateCheckEventBus.setListener(pluginEventListener);
    AppLogger.INSTANCE.d("MAIN Activity", "AppEventBus listener registered");
    if (!isUiTest() && isSchoolRegistered()) {
      PingScheduler.checkNowIfNoneToday(this);
    }
  }

  private boolean isSchoolRegistered() {
    return !new AlarmSharedPref(this).getGigaSchoolId().trim().isEmpty();
  }

  @Override
  public void onResume() {
    super.onResume();
    if (permissionChainDone) {
      checkBatteryAfterLocationPermission(false);
    }
  }

  @Override
  public void onStop() {
    super.onStop();
    AppUpdateCheckEventBus.removeListener();
    AppLogger.INSTANCE.d("MAIN Activity", "AppEventBus listener removed");
  }

  private boolean isUiTest() {
    Intent intent = getIntent();
    return intent != null && "true".equals(intent.getStringExtra("ui_test"));
  }

  private boolean isNotificationPermissionGranted() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      return ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
        == PackageManager.PERMISSION_GRANTED;
    }
    return true;
  }

  private void checkNotificationPermission() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      if (!isNotificationPermissionGranted()) {
        ActivityCompat.requestPermissions(
          this,
          new String[]{Manifest.permission.POST_NOTIFICATIONS},
          REQ_NOTIF_PERMISSION
        );
      } else {
        checkAlarmPermission(true);
      }
    } else {
      checkAlarmPermission(true);
    }
  }

  private void checkAlarmPermission(boolean directNavigate) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      if (isAlarmPermissionGranted()) {
        onAllRequiredPermissionsGranted();
      } else {
        if (directNavigate) {
          navigateToAlarmSettings();
        } else {
          showAlarmMandatoryDialog();
        }
      }
    } else {
      onAllRequiredPermissionsGranted();
    }
  }

  private boolean isAlarmPermissionGranted() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      AlarmManager am = (AlarmManager) getSystemService(Context.ALARM_SERVICE);
      return am == null || am.canScheduleExactAlarms();
    }
    return true;
  }

  private void onAllRequiredPermissionsGranted() {
    permissionChainDone = true;
    initAppUpdateCheck();
    checkBatteryOptimization("app_open");
  }

  /**
   * Optional step for registered devices. Opens the system request for
   * unrestricted battery usage within the prompt limits, or straight away when
   * opened from the reminder notification, which already counted the request.
   * New installs are asked in checkBatteryAfterLocationPermission.
   *
   * @param source where the request comes from: app_open or notification.
   */
  private void checkBatteryOptimization(String source) {
    boolean fromReminder = batteryRequestPending;
    batteryRequestPending = false;

    AlarmSharedPref prefs = new AlarmSharedPref(this);
    BatteryStatus status = BatteryOptimizationHelper.INSTANCE.refreshStatus(this, prefs);
    if (status == BatteryStatus.UNRESTRICTED) {
      return;
    }

    if (!fromReminder) {
      if (prefs.getSchoolId().isEmpty()) {
        return;
      }
      boolean shouldPrompt = BatteryOptimizationHelper.INSTANCE.shouldPrompt(
        status,
        prefs.getBatteryPromptCount(),
        prefs.getBatteryLastPromptAt(),
        System.currentTimeMillis(),
        false
      );
      if (!shouldPrompt) {
        return;
      }
      BatteryOptimizationHelper.INSTANCE.recordPrompt(prefs, status, source);
    }
    launchBatteryRequest(status);
  }

  /**
   * Asks new installs once, after the location permission request finishes.
   * No school is registered yet, so no speed test can be running.
   *
   * @param locationRequestFinished true when the location prompt has just closed.
   * The resume check still waits until location is granted or denied.
   */
  private void checkBatteryAfterLocationPermission(boolean locationRequestFinished) {
    AlarmSharedPref prefs = new AlarmSharedPref(this);
    BatteryStatus status = BatteryOptimizationHelper.INSTANCE.refreshStatus(this, prefs);
    if (status == BatteryStatus.UNRESTRICTED
      || !prefs.getSchoolId().isEmpty()
      || prefs.getBatteryPromptCount() > 0
      || (!locationRequestFinished
      && (GigaAppPlugin.isLocationFlowActive()
      || GigaAppPlugin.isBackgroundLocationRequestPending()
      || !isLocationPermissionDecided()))) {
      return;
    }
    BatteryOptimizationHelper.INSTANCE.recordPrompt(prefs, status, "onboarding");
    launchBatteryRequest(status);
  }

  /**
   * Shows the onboarding battery request once the location prompt has closed.
   */
  public void showOnboardingBatteryPrompt() {
    checkBatteryAfterLocationPermission(true);
  }

  /**
   * True once the user has answered the location prompt: location is granted, or was
   * denied once. Android only shows the rationale state after a first denial.
   */
  private boolean isLocationPermissionDecided() {
    boolean granted =
      ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION)
        == PackageManager.PERMISSION_GRANTED
        || ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_COARSE_LOCATION)
        == PackageManager.PERMISSION_GRANTED;
    return granted
      || ActivityCompat.shouldShowRequestPermissionRationale(this, Manifest.permission.ACCESS_FINE_LOCATION);
  }

  /**
   * Opens the system battery request from the home-page notice.
   * This does not count toward the automatic prompt limit.
   */
  public void openBatterySettingsFromHome() {
    BatteryStatus status = BatteryOptimizationHelper.INSTANCE.refreshStatus(this);
    if (status == BatteryStatus.UNRESTRICTED) {
      return;
    }
    launchBatteryRequest(status);
  }

  private void launchBatteryRequest(BatteryStatus status) {
    if (status == BatteryStatus.RESTRICTED) {
      Toast.makeText(this, "To run daily speed tests, tap Battery and choose Unrestricted.", Toast.LENGTH_LONG).show();
    }
    try {
      batteryPermissionLauncher.launch(BatteryOptimizationHelper.INSTANCE.requestIntent(this, status));
    } catch (ActivityNotFoundException e) {
      try {
        batteryPermissionLauncher.launch(BatteryOptimizationHelper.INSTANCE.settingsListIntent());
      } catch (ActivityNotFoundException fallbackError) {
        AppLogger.INSTANCE.d("MAIN Activity", "No battery settings screen available");
        Sentry.captureException(fallbackError);
      }
    }
  }

  private void navigateToAlarmSettings() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      Intent intent = new Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM);
      intent.setData(Uri.parse("package:" + getPackageName()));
      alarmPermissionLauncher.launch(intent);
    }
  }

  private void navigateToNotificationSettings() {
    Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
    intent.setData(Uri.parse("package:" + getPackageName()));
    notificationSettingsLauncher.launch(intent);
  }

  private void showNotificationMandatoryDialog() {
    new AlertDialog.Builder(this)
      .setTitle("Notification Permission Required")
      .setMessage("This app requires Notification permission to function properly. Please enable it in Settings.")
      .setCancelable(false)
      .setPositiveButton("Go to Settings", (dialog, which) -> navigateToNotificationSettings())
      .setNegativeButton("Exit App", (dialog, which) -> finishAffinity())
      .show();
  }

  private void showAlarmMandatoryDialog() {
    new AlertDialog.Builder(this)
      .setTitle("Exact Alarm Required")
      .setMessage("This app requires Exact Alarm permission to function properly in the background. Please enable it in Settings.")
      .setCancelable(false)
      .setPositiveButton("Go to Settings", (dialog, which) -> navigateToAlarmSettings())
      .setNegativeButton("Exit App", (dialog, which) -> finishAffinity())
      .show();
  }

  @Override
  public void onRequestPermissionsResult(int code, @NonNull String[] perms, @NonNull int[] res) {
    super.onRequestPermissionsResult(code, perms, res);
    AppLogger.INSTANCE.d("App Update", "Permission result received");

    if (code == REQ_NOTIF_PERMISSION) {
      if (res.length > 0 && res[0] == PackageManager.PERMISSION_GRANTED) {
        checkAlarmPermission(true);
      } else {
        showNotificationMandatoryDialog();
      }
    }
  }

  private void initAppUpdateCheck() {
    AppLogger.INSTANCE.d("App Update", "App update check installer");
    PeriodicWorkRequest workRequest =
      new PeriodicWorkRequest.Builder(UpdateCheckWorker.class, 24, TimeUnit.HOURS).build();

    WorkManager.getInstance(this).enqueueUniquePeriodicWork(
      "update_check",
      ExistingPeriodicWorkPolicy.KEEP,
      workRequest
    );
  }

  private void handleIntent(Intent intent) {
    if (intent != null && intent.getBooleanExtra("START_UPDATE", false)) {
      startUpdateFlow();
    }
    if (intent != null && intent.getBooleanExtra(Constants.EXTRA_REQUEST_BATTERY_UNRESTRICTED, false)) {
      intent.removeExtra(Constants.EXTRA_REQUEST_BATTERY_UNRESTRICTED);
      batteryRequestPending = true;
      if (permissionChainDone) {
        checkBatteryOptimization("notification");
      }
    }
  }

  @Override
  protected void onNewIntent(Intent intent) {
    super.onNewIntent(intent);
    setIntent(intent);
    handleIntent(intent);
  }

  private void startUpdateFlow() {
    appUpdateManager = AppUpdateManagerFactory.create(this);
    appUpdateManager.registerListener(installStateListener);
    Task<AppUpdateInfo> appUpdateInfo = appUpdateManager.getAppUpdateInfo();
    appUpdateInfo.addOnSuccessListener(info -> {
      if (info.updateAvailability() == UpdateAvailability.UPDATE_AVAILABLE) {
        AppUpdateOptions options = AppUpdateOptions.defaultOptions(AppUpdateType.FLEXIBLE);
        appUpdateManager.startUpdateFlowForResult(info, updateFlowLauncher, options);
      }
    });
  }

  private void popupSnackbarForCompleteUpdate() {
    Snackbar snackbar = Snackbar.make(
      findViewById(android.R.id.content),
      "New update ready! Restart to install.",
      Snackbar.LENGTH_INDEFINITE
    );
    snackbar.setAction("RESTART", v -> {
      if (appUpdateManager != null) appUpdateManager.completeUpdate();
    });
    snackbar.setActionTextColor(
      ContextCompat.getColor(this, android.R.color.holo_blue_dark)
    );
    snackbar.show();
  }

  private void handlePluginEvent(PluginEvent event) {
    if (event == null) return;

    AppLogger.INSTANCE.d(
      "MAIN Activity",
      "Received plugin event: " + event.getAction() + ", payload: " + event.getPayload()
    );

    switch (event.getAction()) {
      case PluginEvent.ACTION_APP_CHECK_AVAILABLE:
        AppLogger.INSTANCE.d("MAIN Activity", Objects.requireNonNull(event.getPayload()));
        Sentry.captureMessage("New update available");
        startUpdateFlow();
        break;

      case PluginEvent.ACTION_APP_CHECK_NOT_AVAILABLE:
        AppLogger.INSTANCE.d("MAIN Activity", Objects.requireNonNull(event.getPayload()));
        Toast.makeText(this, event.getPayload(), Toast.LENGTH_SHORT).show();
        break;

      default:
        AppLogger.INSTANCE.d("MAIN Activity", "Unknown event action: " + event.getAction());
        break;
    }
  }
}
