import type { CapacitorElectronConfig } from '@capacitor-community/electron';
import {
  getCapacitorElectronConfig,
  setupElectronDeepLinking,
} from '@capacitor-community/electron';
import type { MenuItemConstructorOptions } from 'electron';
import { app, MenuItem, ipcMain, dialog } from 'electron';
import electronIsDev from 'electron-is-dev';
import unhandled from 'electron-unhandled';
import { autoUpdater } from 'electron-updater';
import fs from 'fs-extra';
import path from 'path';
import os from 'os';
import * as si from 'systeminformation';

import {
  ElectronCapacitorApp,
  setupContentSecurityPolicy,
  setupReloadWatcher,
  setIsQuiting,
  getIsQuiting,
} from './setup';
import { captureException } from '@sentry/node';
import { AUTO_UPDATE_ENABLED, BUILD_COMMIT, BUILD_MODE } from './build-mode';
import {
  classifyWifiUnavailable,
  getCachedHardwareIdentifiers,
  getDeviceContext,
  getHardwareIdentifiers,
  HardwareIdentifiers,
  hasHardwareSerials,
  retryHardwareSerials,
  getSsidFromNlm,
} from './device-context';
import {
  classifyUpdateError,
  hadUserData,
  installScope,
  recordLaunch,
  sanitizeForTelemetry,
} from './analytics-main';
import { canInstallUpdate } from './update-policy';

// Set userData path to use name instead of productName - must be set before app is ready
const userDataPath = path.join(app.getPath('appData'), 'unicef-pdca');
app.setPath('userData', userDataPath);
// Read before Chromium creates anything in userData: tells a first launch
// from the first launch of an upgraded install (analytics-main.recordLaunch).
const hadUserDataBeforeLaunch = hadUserData(userDataPath);

const gotTheLock = app.requestSingleInstanceLock();
// Main-process crashes go to Sentry with the stack; PostHog gets a capped count
// per run, so the dashboard shows which versions crash without a flood.
const MAX_MAIN_ERROR_EVENTS = 10;
let mainErrorEvents = 0;
// Graceful handling of unhandled errors.
unhandled({
  logger: (e) => {
    console.error(e);
    captureException(e);
    console.log('there is an error occurs');
    if (mainErrorEvents < MAX_MAIN_ERROR_EVENTS) {
      mainErrorEvents++;
      sendTelemetry('main_process_error', {
        error_type: (e as Error)?.name ?? typeof e,
        error_message: sanitizeForTelemetry((e as Error)?.message ?? e),
      });
    }
  },
  showDialog: false,
  reportButton: (error) => {
    console.log('Report Button Initialized');
    captureException(error);
  },
});

let mainWindow = null;
let isDownloaded = false;

/**
 * Sends a telemetry event to the renderer, which publishes it to PostHog.
 *
 * The renderer SDK (posthog-js) persists its queue in localStorage and survives
 * restarts; `posthog-node` in the main process does not, and these machines
 * spend hours without network. That is why the main process does not talk to
 * PostHog directly: only the auto-update lifecycle, which is the one thing
 * neither the renderer nor the backend sees (a machine that fails to update
 * stops sending measurements and disappears from adoption queries).
 *
 * Events wait in `pendingTelemetry` until the renderer says its PostHog bridge
 * is listening ('telemetry-ready'): a send to a page that is still loading, or
 * has not subscribed yet, is dropped. Without PostHog configured the renderer
 * never says so, and the queue stops growing at MAX_PENDING_TELEMETRY.
 *
 * If the window is gone the event is lost, and that is acceptable: update
 * failures already go to Sentry separately.
 */
const MAX_PENDING_TELEMETRY = 50;
const pendingTelemetry: {
  event: string;
  properties: Record<string, any>;
  sendNow?: boolean;
}[] = [];
let telemetryReady = false;

/**
 * `sendNow` asks the renderer to send the event at once instead of with its
 * next batch: for events sent right before the app quits.
 */
function sendTelemetry(
  event: string,
  properties: Record<string, any> = {},
  options: { sendNow?: boolean } = {}
) {
  try {
    // Look the window up each time: `mainWindow` stays undefined, because
    // myCapacitorApp.init() returns nothing.
    const win = myCapacitorApp.getMainWindow();
    const canSend =
      telemetryReady &&
      win &&
      !win.isDestroyed() &&
      win.webContents &&
      !win.webContents.isDestroyed();
    const sendNow = options.sendNow === true;
    if (!canSend) {
      if (pendingTelemetry.length < MAX_PENDING_TELEMETRY) {
        pendingTelemetry.push({ event, properties, sendNow });
      }
      return;
    }
    win.webContents.send('telemetry-event', { event, properties, sendNow });
  } catch (error) {
    console.warn('[telemetry] send failed:', error);
  }
}

// Define our menu templates (these are optional)
const trayMenuTemplate: (MenuItemConstructorOptions | MenuItem)[] = [
  new MenuItem({
    label: 'Open',
    click: function () {
      myCapacitorApp.getMainWindow().show();
    },
  }),
  new MenuItem({
    label: 'Quit App',
    click: function () {
      setIsQuiting(true);
      myCapacitorApp.cleanup();
      app.quit();
    },
  }),
];
const appMenuBarMenuTemplate: (MenuItemConstructorOptions | MenuItem)[] = [
  { role: process.platform === 'darwin' ? 'appMenu' : 'fileMenu' },
  { role: 'viewMenu' },
];

// Get Config options from capacitor.config
const capacitorFileConfig: CapacitorElectronConfig =
  getCapacitorElectronConfig();

// Initialize our app. You can pass menu templates into the app here.
// const myCapacitorApp = new ElectronCapacitorApp(capacitorFileConfig);
const myCapacitorApp = new ElectronCapacitorApp(
  capacitorFileConfig,
  trayMenuTemplate,
  appMenuBarMenuTemplate
);

// If deeplinking is enabled then we will set it up here.
if (capacitorFileConfig.electron?.deepLinkingEnabled) {
  setupElectronDeepLinking(myCapacitorApp, {
    customProtocol:
      capacitorFileConfig.electron.deepLinkingCustomProtocol ??
      'mycapacitorapp',
  });
}

// If we are in Dev mode, use the file watcher components.
if (electronIsDev) {
  setupReloadWatcher(myCapacitorApp);
}

// Run Application
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    // Someone tried to run a second instance, we should focus our window.
    if (mainWindow) {
      if (mainWindow.isMinimized()) {
        mainWindow.restore();
      } else {
        mainWindow.show();
      }
      mainWindow.focus();
      if (getIsQuiting()) {
        // mainWindow.close();
        app.quit();
      }
    }
  });
  // Wait for electron app to be ready.
  app.whenReady().then(async () => {
    mainWindow = await myCapacitorApp.init();

    // Background only: keeps the first speed test from waiting on cold reads.
    warmUpDeviceReads();

    // First launch on this PC, or first launch after an update. The update
    // is only visible from here: the old process is gone once it installed.
    const scope = installScope(app.getPath('exe'));
    const launch = recordLaunch(
      userDataPath,
      app.getVersion(),
      hadUserDataBeforeLaunch
    );
    if (launch.event) {
      sendTelemetry(launch.event, { ...launch.properties, install_scope: scope });
    }

    // Get and log system hardware ID
    try {
      console.log('🔍 [Electron] Retrieving system hardware ID...');
      const systemData = await si.system();
      const osData = await si.osInfo();

      console.log('=== SYSTEM HARDWARE ID ===');
      console.log('System UUID:', systemData.uuid);
      console.log('System Serial:', systemData.serial);
      console.log('System SKU:', systemData.sku);
      console.log('Manufacturer:', systemData.manufacturer);
      console.log('Model:', systemData.model);
      console.log('OS Serial:', osData.serial);
      console.log('=========================');

      // Primary Hardware ID (most reliable across Windows users)
      const hardwareId =
        systemData.uuid || systemData.serial || 'NO_UUID_AVAILABLE';
      console.log('\n🔑 PRIMARY HARDWARE ID (use this):', hardwareId);

      // Recover in the background when the logon-time probe had no UUID, so the
      // renderer gets one without waiting for a manual restart.
      if (!isUsableHardwareId(hardwareId)) {
        sendTelemetry('hardware_id_unavailable', { where: 'main_startup' });
        scheduleHardwareIdRetry();
      }

      // The PC's identity (distinct_id) and school group are set by the
      // renderer, which is the side that talks to PostHog.
      sendTelemetry('app_launched', {
        manufacturer: systemData.manufacturer,
        model: systemData.model,
        os: osData.distro,
        install_scope: scope,
      });

      // Send hardware ID to renderer process when ready
      if (mainWindow && mainWindow.webContents) {
        const hardwareData = {
          hardwareId,
          uuid: systemData.uuid,
          serial: systemData.serial,
          sku: systemData.sku,
          manufacturer: systemData.manufacturer,
          model: systemData.model,
          osSerial: osData.serial,
          timestamp: new Date().toISOString(),
        };

        // Try to send immediately if already loaded
        if (mainWindow.webContents.isLoading()) {
          mainWindow.webContents.once('did-finish-load', () => {
            mainWindow.webContents.send('system-hardware-id', hardwareData);
            console.log(
              '✅ [Electron] Hardware ID sent to renderer (after load)'
            );
          });
        } else {
          // Already loaded, send immediately
          mainWindow.webContents.send('system-hardware-id', hardwareData);
          console.log('✅ [Electron] Hardware ID sent to renderer (immediate)');
        }
      }
    } catch (error) {
      console.error('❌ [Electron] Error getting system hardware ID:', error);
      captureException(error);
      sendTelemetry('hardware_id_unavailable', {
        where: 'main_startup',
        error_message: sanitizeForTelemetry(error?.message),
      });
      scheduleHardwareIdRetry();

      // Send error event to renderer
      if (mainWindow && mainWindow.webContents) {
        const errorData = {
          error: 'Failed to retrieve hardware ID',
          message: error.message || 'Unknown error',
          timestamp: new Date().toISOString(),
        };

        if (mainWindow.webContents.isLoading()) {
          mainWindow.webContents.once('did-finish-load', () => {
            mainWindow.webContents.send('system-hardware-id-error', errorData);
            console.log(
              '❌ [Electron] Hardware ID error sent to renderer (after load)'
            );
          });
        } else {
          mainWindow.webContents.send('system-hardware-id-error', errorData);
          console.log(
            '❌ [Electron] Hardware ID error sent to renderer (immediate)'
          );
        }
      }
    }
  });
  /*
      app.on('ready', () => {
        updateApp = require('update-electron-app');
      
        updateApp({          
            updateInterval: '5 minute',
            notifyUser: true
        });      
      });
  
      */
  // Auto-update is only wired up for production builds. In `stg`/`dev` builds
  // (see electron/scripts/generate-build-mode.js) we skip the updater entirely
  // so test/staging installs never try to download or install releases.
  if (!AUTO_UPDATE_ENABLED) {
    console.log(
      `[auto-update] disabled for build mode "${BUILD_MODE}" — skipping updater setup`
    );
  } else {
  autoUpdater.autoDownload = true;

  // Where the update lifecycle is, so a failure says which step failed.
  let updatePhase: 'check' | 'download' | 'install' = 'check';
  let updateToVersion: string | null = null;
  // The answer to the restart prompt. "Restart" is sent at once and the
  // install waits a moment for it: quitAndInstall ends the process.
  const handleRestartAnswer = (response: number) => {
    const restart = response === 0;
    sendTelemetry(
      'update_prompt_answered',
      {
        action: restart ? 'restart' : 'later',
        from_version: app.getVersion(),
        to_version: updateToVersion,
      },
      { sendNow: restart }
    );
    if (restart) {
      updatePhase = 'install';
      setTimeout(() => autoUpdater.quitAndInstall(false, true), 500);
    }
  };

  setInterval(() => {
    autoUpdater.checkForUpdates();
  }, 3600000);

  autoUpdater.on('checking-for-update', () => {
    updatePhase = 'check';
  });

  // The version already reported as skipped: the check runs every hour.
  let skippedVersion: string | null = null;

  autoUpdater.on('update-available', (info: any) => {
    // electron-updater reads autoDownload right after this event, so this
    // decides whether the version just found is downloaded.
    autoUpdater.autoDownload = canInstallUpdate(info?.version);
    if (!autoUpdater.autoDownload) {
      if (skippedVersion !== info?.version) {
        skippedVersion = info?.version;
        sendTelemetry('update_skipped', {
          from_version: app.getVersion(),
          to_version: skippedVersion,
          reason: 'windows_32_bit',
        });
      }
      return;
    }
    updatePhase = 'download';
    updateToVersion = info?.version ?? null;
    sendTelemetry('update_available', {
      from_version: app.getVersion(),
      to_version: updateToVersion,
    });
  });

  autoUpdater.on('update-downloaded', (_event, releaseNotes, releaseName) => {
    // electron-updater passes the update info as the first argument.
    updateToVersion = (_event as any)?.version ?? updateToVersion;
    sendTelemetry('update_downloaded', {
      from_version: app.getVersion(),
      to_version: updateToVersion,
    });
    const dialogOpts = {
      type: 'info' as const,
      buttons: ['Restart / Reinicie. / Перезапуск', 'Later / Después / Позже'],
      title: 'Giga Meter Update',
      message: process.platform === 'win32' ? releaseNotes : releaseName,
      detail: `A new version of UNICEF's Giga Meter has been downloaded. Restart the application to apply the updates.\n\nUna nueva version de la aplicación Giga Meter de UNICEF ha sido descargada. Reinicie la aplicación para aplicar los cambios.\n\nНовая версия приложения Giga Meter  загружена . Перезапустите приложение, чтобы применить обновления.`,
    };
    /*
    if (isDownloaded === false) {
      dialog.showMessageBox(dialogOpts).then((returnValue) => {
        isDownloaded = true;
        if (returnValue.response === 0) autoUpdater.quitAndInstall(true, true)
      })
    }
    */
    if (!isDownloaded) {
      isDownloaded = true;
      try {
        // autoUpdater.quitAndInstall(true, true)

        //for auto update comment the below codes, and uncomment the above line of code

        const dialogOpts = {
          type: 'info' as const,
          buttons: [
            'Restart / Reinicie. / Перезапуск',
            'Later / Después / Позже',
          ],
          title: 'Giga Meter Update',
          message: process.platform === 'win32' ? releaseNotes : releaseName,
          detail: `A new version of UNICEF's Giga Meter  has been downloaded. Restart the application to apply the updates.\n\nUna nueva version de la aplicación Giga Meter de UNICEF ha sido descargada. Reinicie la aplicación para aplicar los cambios.\n\nНовая версия приложения Giga Meter  загружена . Перезапустите приложение, чтобы применить обновления.`,
        };
        dialog
          .showMessageBox(dialogOpts)
          .then((returnValue) => handleRestartAnswer(returnValue.response));

        //throw new Error("opps there is unexpected error")
      } catch (error) {
        console.error('Error during update installation:', error);
        captureException(error);
        const dialogOpts = {
          type: 'info' as const,
          buttons: [
            'Restart / Reinicie. / Перезапуск',
            'Later / Después / Позже',
          ],
          title: 'Giga Meter Update',
          message: process.platform === 'win32' ? releaseNotes : releaseName,
          detail: `A new version of UNICEF's Giga Meter  has been downloaded. Restart the application to apply the updates.\n\nUna nueva version de la aplicación Giga Meter de UNICEF  ha sido descargada. Reinicie la aplicación para aplicar los cambios.\n\nНовая версия приложения Giga Meter  загружена . Перезапустите приложение, чтобы применить обновления.`,
        };
        dialog
          .showMessageBox(dialogOpts)
          .then((returnValue) => handleRestartAnswer(returnValue.response));
      }
    }
  });
  autoUpdater.on('error', (error) => {
    console.error('Update Error:', error);
    captureException(error);
    sendTelemetry('update_failed', {
      phase: updatePhase,
      from_version: app.getVersion(),
      to_version: updateToVersion,
      error_code: classifyUpdateError(error?.message),
      error_message: sanitizeForTelemetry(error?.message),
    });
  });
  }
  /*
    autoUpdater.on('error', (error) => {
      console.error('Update Error:', error);
    
      const dialogOpts = {
        type: 'info',
        buttons: ['Restart / Reinicie / Перезапустить', 'Later / Después / Позже'],
        title: 'PCDC Update',
       
        message:  `A new version of PCDC has been downloaded. Restart the application to apply the updates.\n\nUna nueva version de PCDC ha sido descargada. Reinicie la aplicación para aplicar los cambios.\n\nБыла загружена новая версия PCDC. Перезапустите приложение, чтобы применить обновления.`
      };
      dialog.showMessageBox(dialogOpts).then((returnValue) => {
        if (returnValue.response === 0) autoUpdater.quitAndInstall(false, true)
      })
  
    });
  
  */

  // Security - Set Content-Security-Policy based on whether or not we are in dev mode.
  // setupContentSecurityPolicy(myCapacitorApp.getCustomURLScheme());
  // Initialize our app, build windows, and load content.
  // await myCapacitorApp.init();
  // Check for updates if we are in a packaged app.
  // autoUpdater.checkForUpdatesAndNotify();
}
// Handle when all of our windows are close (platforms have their own expectations).
app.on('window-all-closed', function () {
  // On OS X it is common for applications and their menu bar
  // to stay active until the user quits explicitly with Cmd + Q
  if (process.platform !== 'darwin') {
    setIsQuiting(true);
    myCapacitorApp.cleanup(); // Cleanup resources before quitting
    app.quit();
  }
});

// When the dock icon is clicked.
app.on('activate', async function () {
  // On OS X it's common to re-create a window in the app when the
  // dock icon is clicked and there are no other windows open.
  const mainWindow = myCapacitorApp.getMainWindow();
  if (mainWindow && mainWindow.isDestroyed()) {
    await myCapacitorApp.init();
  } else if (mainWindow) {
    // Just show the existing window instead of recreating everything
    mainWindow.show();
    mainWindow.focus();
  }
});

// Handle app quitting to cleanup resources
app.on('before-quit', () => {
  setIsQuiting(true);
  // Before cleanup(): sendTelemetry needs the window alive. posthog-js
  // persists its queue in localStorage, so if the process dies before sending
  // it, the event goes out on the next launch.
  sendTelemetry('app_quit', {}, { sendNow: true });
  myCapacitorApp.cleanup();
});

// Place all ipc or other electron api calls and custom functionality under this line

// The renderer's PostHog bridge is listening: send what waited (sendTelemetry).
ipcMain.on('telemetry-ready', (event) => {
  telemetryReady = true;
  for (const payload of pendingTelemetry.splice(0)) {
    try {
      event.sender.send('telemetry-event', payload);
    } catch (error) {
      console.warn('[telemetry] send failed:', error);
    }
  }
});

ipcMain.addListener('closeFromUi', (ev) => {
  myCapacitorApp.getMainWindow().hide();
});

// Receive the renderer's PostHog identity (anonymous distinct_id + school
// GigaID) so main-process analytics share the same person and school group.
// IPC handler to get Windows username from renderer process
ipcMain.handle('get-windows-username', async () => {
  try {
    console.log('📤 [Electron] Windows username requested via IPC');
    const userInfo = os.userInfo();
    const username = userInfo.username;

    console.log('✅ [Electron] Windows username returned via IPC:', username);
    return { username };
  } catch (error) {
    console.error(
      '❌ [Electron] Error getting Windows username via IPC:',
      error
    );
    captureException(error);
    return { error: error.message };
  }
});

// IPC handler to get application installed path from renderer process
ipcMain.handle('get-installed-path', async () => {
  try {
    console.log('📤 [Electron] Installed path requested via IPC');
    const installedPath = app.getAppPath();

    console.log(
      '✅ [Electron] Installed path returned via IPC:',
      installedPath
    );
    return { installedPath };
  } catch (error) {
    console.error('❌ [Electron] Error getting installed path via IPC:', error);
    captureException(error);
    return { error: error.message };
  }
});

// IPC handler to get WiFi connections from renderer process.
//
// On Windows 11 24H2+ `netsh wlan` — which systeminformation wraps — returns
// nothing while the Location services toggle is off, so this comes back EMPTY on a
// machine that is connected over Wi-Fi. When that happens the
// handler says why, and recovers the SSID through the ungated NLM profile so the
// row is not left with no network name at all. Both extra calls only run on the
// empty path, so a healthy machine pays nothing for them.
ipcMain.handle('get-wifi-connections', async () => {
  try {
    console.log('📤 [Electron] WiFi connections requested via IPC');
    const wifiConnections = await si.wifiConnections();

    if (Array.isArray(wifiConnections) && wifiConnections.length > 0) {
      console.log(
        '✅ [Electron] WiFi connections returned via IPC:',
        wifiConnections
      );
      return { wifiConnections, ssidSource: 'wlan' };
    }

    const wifiUnavailableReason = await classifyWifiUnavailable();
    const fallbackSsid = await getSsidFromNlm();
    console.warn(
      `⚠️ [Electron] WiFi connections empty (${wifiUnavailableReason}); ` +
        `NLM SSID fallback: ${fallbackSsid ?? 'none'}`
    );

    return {
      wifiConnections,
      wifiUnavailableReason,
      // Only claim the NLM source when it actually produced a name.
      ssidSource: fallbackSsid ? 'nlm' : undefined,
      fallbackSsid,
    };
  } catch (error) {
    console.error(
      '❌ [Electron] Error getting WiFi connections via IPC:',
      error
    );
    captureException(error);
    return { error: error.message };
  }
});

// IPC handler for the volatile network/system context stored alongside the
// measurement. Never throws: a machine where PowerShell or
// the registry is locked down returns whatever fields it could read.
ipcMain.handle('get-device-context', async () => {
  try {
    console.log('📤 [Electron] Device network information requested via IPC');
    const deviceContext = await getDeviceContext();

    console.log(
      '✅ [Electron] Device network information returned via IPC:',
      deviceContext
    );
    return { deviceContext };
  } catch (error) {
    console.error(
      '❌ [Electron] Error getting device network information via IPC:',
      error
    );
    captureException(error);
    return { error: error.message };
  }
});

// IPC handler for the device identity columns the backend already accepts
// (device_name / device_model / device_manufacturer) plus the build number.
// These barely move, so systeminformation is only asked once per app run.
let cachedDeviceIdentity: {
  deviceName: string;
  deviceModel: string;
  deviceManufacturer: string;
  appBuildNumber: string;
  osVersion: string | null;
} | null = null;
/** A read still running, so a call that arrives meanwhile joins it. */
let deviceIdentityRead: Promise<typeof cachedDeviceIdentity> | null = null;

async function readDeviceIdentity(): Promise<typeof cachedDeviceIdentity> {
  if (cachedDeviceIdentity) {
    return cachedDeviceIdentity;
  }
  // The launch warm-up and a test can ask at the same time: read once.
  if (!deviceIdentityRead) {
    deviceIdentityRead = querySystemIdentity();
  }
  const read = deviceIdentityRead;
  try {
    return await read;
  } finally {
    if (deviceIdentityRead === read) {
      deviceIdentityRead = null;
    }
  }
}

async function querySystemIdentity(): Promise<typeof cachedDeviceIdentity> {
  const [systemData, osData] = await Promise.all([si.system(), si.osInfo()]);

  // Edition plus build, e.g. "Microsoft Windows 11 Home 10.0.26200". Both
  // halves matter: the edition is what a reader recognises, the build is what
  // distinguishes 24H2 from 23H2. os.release() is the fallback for the case
  // where systeminformation cannot read the registry.
  const osVersion =
    [osData?.distro, osData?.release].filter(Boolean).join(' ').trim() ||
    os.release() ||
    null;

  const identity = {
    deviceName: os.hostname(),
    deviceModel: systemData.model,
    deviceManufacturer: systemData.manufacturer,
    // The commit the build came from; falls back to the app version when the
    // build ran outside a git checkout (see generate-build-mode.js).
    appBuildNumber: BUILD_COMMIT ?? app.getVersion(),
    osVersion,
  };
  // A blank WMI read (not answering yet at Windows logon) is not kept for the
  // whole run: the next call reads again.
  if (systemData.model || systemData.manufacturer) {
    cachedDeviceIdentity = identity;
  }
  return identity;
}

ipcMain.handle('get-device-identity', async () => {
  try {
    if (cachedDeviceIdentity) {
      return cachedDeviceIdentity;
    }
    console.log('📤 [Electron] Device identity requested via IPC');
    const identity = await readDeviceIdentity();
    console.log('✅ [Electron] Device identity returned via IPC:', identity);
    return identity;
  } catch (error) {
    console.error('❌ [Electron] Error getting device identity via IPC:', error);
    captureException(error);
    return { error: error.message };
  }
});

// --- Device read warm-up ----------------------------------------------------
//
// Every speed test reads the device identity and context before it starts.
// Cold, those reads take ~8–9 s (PowerShell/WMI starting up), and the first
// test of a run sat on an empty gauge for that long. Reading them once shortly
// after launch fills the caches here and in device-context.ts and warms
// PowerShell/WMI, so the test's own reads come back in ~2 s. Both reads fail
// soft: if the warm-up gets nothing, the test reads them itself, as before.
const DEVICE_READS_WARMUP_DELAY_MS = 10000;

function warmUpDeviceReads(): void {
  setTimeout(async () => {
    const started = Date.now();
    try {
      await Promise.all([readDeviceIdentity(), getDeviceContext()]);
      console.log(
        `✅ [Electron] Device reads warmed up in ${Date.now() - started} ms`
      );
    } catch (error) {
      console.warn('⚠️ [Electron] Device read warm-up failed:', error?.message);
    }
  }, DEVICE_READS_WARMUP_DELAY_MS);
}

// --- Hardware ID retry ------------------------------------------------------
//
// si.system() reads WMI, which is frequently not answering yet when the app is
// started by the Windows logon Run key: the probe comes back with no UUID (or
// throws), the renderer's registration lookup runs with nothing usable, and
// auto-registration is skipped until someone restarts the app by hand.
//
// Keep probing in the background whenever that happens and push the value to
// the renderer as soon as one succeeds. This is additive: the first probe, and
// everything the IPC handler returns, are unchanged.
const HARDWARE_ID_UNAVAILABLE = 'NO_UUID_AVAILABLE';
const HARDWARE_ID_RETRY_DELAYS_MS = [2000, 5000, 10000, 20000, 30000, 60000];

let cachedHardwareData: any = null;
let hardwareIdRetryRunning = false;

function isUsableHardwareId(hardwareId?: string): boolean {
  return !!hardwareId && hardwareId !== HARDWARE_ID_UNAVAILABLE;
}

// How long the hardware ID waits for the serials (TECH-8828). They are read
// together with the rest; this only keeps a slow WMI read from holding up the
// hardware ID, which never depended on them. On a timeout they are read again
// in the background (startSerialRetry).
const HARDWARE_IDENTIFIERS_TIMEOUT_MS = 5000;

function hardwareIdentifiersInTime(): Promise<HardwareIdentifiers> {
  return Promise.race([
    getHardwareIdentifiers(),
    new Promise<HardwareIdentifiers>((resolve) =>
      setTimeout(() => resolve({}), HARDWARE_IDENTIFIERS_TIMEOUT_MS)
    ),
  ]);
}

async function probeHardwareData(): Promise<any> {
  const [systemData, osData, hardwareIds] = await Promise.all([
    si.system(),
    si.osInfo(),
    hardwareIdentifiersInTime(),
  ]);

  // si.uuid() reads the hardware/OS UUIDs through a different code path, so it
  // can still answer when si.system() comes back blank.
  let uuid = systemData.uuid;
  if (!uuid) {
    try {
      const uuidData = await si.uuid();
      uuid = uuidData?.hardware || uuidData?.os || '';
    } catch (error) {
      console.warn('⚠️ [Electron] si.uuid() fallback failed:', error?.message);
    }
  }

  // This probe may have stopped waiting before a background read found the
  // serials; use those. Without serials, keep reading them in the background.
  const known = getCachedHardwareIdentifiers();
  const ids =
    hasHardwareSerials(hardwareIds) || !hasHardwareSerials(known)
      ? hardwareIds
      : known;
  if (!hasHardwareSerials(ids)) {
    startSerialRetry();
  }

  return {
    hardwareId: uuid || systemData.serial || HARDWARE_ID_UNAVAILABLE,
    uuid,
    serial: systemData.serial,
    sku: systemData.sku,
    manufacturer: systemData.manufacturer,
    model: systemData.model,
    osSerial: osData.serial,
    // Sent with the registration; the backend works out the device ID.
    baseboard_serial: ids.baseboard_serial,
    disk_serial: ids.disk_serial,
    machine_guid: ids.machine_guid,
    timestamp: new Date().toISOString(),
  };
}

/**
 * The serials missed the 5 s wait, or WMI wasn't answering yet at Windows
 * logon. Keep reading them in the background on the hardware ID's retry steps;
 * once they're read, add them to the kept hardware copy and send it to the
 * window, so a registration later in this session carries them (TECH-8828).
 * Without a kept copy yet, the next probe picks them up instead.
 */
function startSerialRetry(): void {
  retryHardwareSerials(HARDWARE_ID_RETRY_DELAYS_MS, (ids) => {
    console.log('✅ [Electron] Hardware serials read in the background');
    if (!cachedHardwareData || hasHardwareSerials(cachedHardwareData)) {
      return;
    }
    cachedHardwareData = {
      ...cachedHardwareData,
      baseboard_serial: ids.baseboard_serial,
      disk_serial: ids.disk_serial,
      machine_guid: ids.machine_guid ?? cachedHardwareData.machine_guid,
    };
    pushHardwareDataToRenderer(cachedHardwareData);
  });
}

// The module-level `mainWindow` is assigned from init(), which returns void, so
// it is always undefined. Ask the app object for the live window instead.
function pushHardwareDataToRenderer(hardwareData: any): void {
  try {
    const targetWindow = myCapacitorApp.getMainWindow();
    if (!targetWindow || targetWindow.isDestroyed()) {
      return;
    }
    const contents = targetWindow.webContents;
    if (!contents || contents.isDestroyed()) {
      return;
    }

    if (contents.isLoading()) {
      contents.once('did-finish-load', () =>
        contents.send('system-hardware-id', hardwareData)
      );
    } else {
      contents.send('system-hardware-id', hardwareData);
    }
  } catch (error) {
    console.warn(
      '⚠️ [Electron] Could not push hardware ID to renderer:',
      error?.message
    );
  }
}

function scheduleHardwareIdRetry(): void {
  if (hardwareIdRetryRunning || cachedHardwareData) {
    return;
  }
  hardwareIdRetryRunning = true;

  const attempt = (index: number): void => {
    if (index >= HARDWARE_ID_RETRY_DELAYS_MS.length) {
      hardwareIdRetryRunning = false;
      console.warn(
        '⚠️ [Electron] Hardware ID still unavailable after all retries'
      );
      sendTelemetry('hardware_id_unavailable', {
        where: 'main_retries_exhausted',
        attempts: HARDWARE_ID_RETRY_DELAYS_MS.length,
      });
      return;
    }

    setTimeout(async () => {
      try {
        const hardwareData = await probeHardwareData();
        if (isUsableHardwareId(hardwareData.hardwareId)) {
          cachedHardwareData = hardwareData;
          hardwareIdRetryRunning = false;
          console.log(
            `✅ [Electron] Hardware ID resolved on retry ${index + 1}:`,
            hardwareData.hardwareId
          );
          sendTelemetry('hardware_id_resolved', { retry: index + 1 });
          pushHardwareDataToRenderer(hardwareData);
          return;
        }
        console.warn(
          `⚠️ [Electron] Hardware ID retry ${index + 1} returned no UUID`
        );
      } catch (error) {
        console.warn(
          `⚠️ [Electron] Hardware ID retry ${index + 1} failed:`,
          error?.message
        );
      }
      attempt(index + 1);
    }, HARDWARE_ID_RETRY_DELAYS_MS[index]);
  };

  attempt(0);
}

// IPC handler to get hardware ID from renderer process
ipcMain.handle('get-hardware-id', async () => {
  try {
    console.log('📤 [Electron] Hardware ID requested via IPC');
    if (cachedHardwareData) {
      console.log(
        '✅ [Electron] Hardware ID served from cache:',
        cachedHardwareData.hardwareId
      );
      return cachedHardwareData;
    }
    // Same probe as the background retry, so the renderer's own retries also
    // get the si.uuid() fallback when si.system() comes back blank.
    const hardwareData = await probeHardwareData();
    const hardwareId = hardwareData.hardwareId;

    if (isUsableHardwareId(hardwareId)) {
      cachedHardwareData = hardwareData;
    } else {
      scheduleHardwareIdRetry();
    }

    console.log('✅ [Electron] Hardware ID returned via IPC:', hardwareId);
    return hardwareData;
  } catch (error) {
    console.error('❌ [Electron] Error getting hardware ID via IPC:', error);
    captureException(error);
    scheduleHardwareIdRetry();
    return {
      error: 'Failed to get hardware ID',
      message: error.message || 'Unknown error',
      timestamp: new Date().toISOString(),
    };
  }
});
