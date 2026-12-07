import { Component, ElementRef, Inject, NgZone, OnDestroy, OnInit, ViewChild } from '@angular/core';
import { Router } from '@angular/router';
import { Capacitor } from '@capacitor/core';
import { Browser } from '@capacitor/browser';
import { Geolocation } from '@capacitor/geolocation';
import { TranslateService } from '@ngx-translate/core';
import { environment } from 'src/environments/environment';
import { LoadingService } from '../services/loading.service';
import { SettingsService } from '../services/settings.service';
import { LocationService } from '../services/location.service';
import {
  GIGA_APP_PLUGIN,
  GigaAppPluginType,
} from '../android/giga-app-android-plugin';

/** How the "one more step" sheet was closed. */
type SheetDecision = 'settings' | 'skip' | 'back';

/**
 * The native location-flow flag expires after 2 minutes. Refresh it while the
 * sheet stays open so the battery prompt does not appear in between.
 */
const LOCATION_FLOW_REFRESH_MS = 60_000;
const LABEL_TOKEN = '{{label}}';

/**
 * Browser timers, not Angular's patched ones. A patched interval never settles
 * the test zone, so the permission flow would hang in unit tests.
 */
function unpatched<T>(name: string, fallback: T): T {
  const symbol = `__zone_symbol__${name}`;
  const win = window as unknown as Record<string, T>;
  const proto = (window.constructor?.prototype ?? {}) as Record<string, T>;
  return win[symbol] ?? proto[symbol] ?? fallback;
}

/**
 * Android prominent disclosure, shown before any system location prompt.
 * Continue asks for foreground location, then (Android 11+) shows the
 * "one more step" sheet and opens the system location settings.
 * Not now continues registration without asking.
 */
@Component({
  selector: 'app-location-disclosure',
  templateUrl: './location-disclosure.page.html',
  styleUrls: ['./location-disclosure.page.scss'],
  standalone: false,
})
export class LocationDisclosurePage implements OnInit, OnDestroy {
  @ViewChild('openSettingsButton')
  openSettingsButton?: ElementRef<HTMLButtonElement>;

  busy = false;
  oneMoreStepOpen = false;
  approximateOnly = false;
  optionLabel = '';
  oneMoreStepBefore = '';
  oneMoreStepAfter = '';

  /** Seam for specs: the Capacitor plugin Proxy cannot be spied on. */
  private readonly geolocation: Pick<
    typeof Geolocation,
    'checkPermissions' | 'requestPermissions'
  > = Geolocation;

  /** Set when the sheet is dismissed by leaving the page, so registration is not forced forward. */
  private aborted = false;

  private destroyed = false;

  private sheetDecision: ((decision: SheetDecision) => void) | null = null;

  private flowRefreshTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private loading: LoadingService,
    private readonly router: Router,
    private settingsService: SettingsService,
    private translate: TranslateService,
    private locationService: LocationService,
    @Inject(GIGA_APP_PLUGIN) private gigaAppPlugin: GigaAppPluginType,
    private ngZone: NgZone,
  ) {
    const appLang = this.settingsService.get('applicationLanguage');
    this.translate.use(appLang?.code);
  }

  ngOnInit() {
    if (Capacitor.getPlatform() !== 'android') {
      this.router.navigate(['/searchcountry'], { replaceUrl: true });
    }
  }

  ngOnDestroy() {
    this.destroyed = true;
    this.finishSheet('back');
  }

  /** Starts the permission flow. A second tap while it is running does nothing. */
  async continue(): Promise<void> {
    if (this.busy || this.destroyed) {
      return;
    }

    if (Capacitor.getPlatform() !== 'android') {
      this.goToCountrySearch();
      return;
    }

    this.busy = true;
    this.aborted = false;
    // Set before the foreground dialog so native onResume does not show the
    // battery prompt between the permission steps.
    await this.locationService.setLocationFlowActive(true);

    try {
      try {
        const permissionStatus = await this.geolocation.checkPermissions();
        this.locationService.setLocationPermissionAskedStatus(true);

        if (
          permissionStatus.location === 'prompt' ||
          permissionStatus.location === 'prompt-with-rationale'
        ) {
          await this.geolocation.requestPermissions();
        }
      } catch (error) {
        console.error('Location permission check/request failed', error);
      }

      await this.requestBackgroundLocationIfNeeded();
    } finally {
      this.stopFlowRefresh();
      await this.locationService.setLocationFlowActive(false);
    }

    if (this.destroyed || this.aborted) {
      this.ngZone.run(() => {
        this.busy = false;
      });
      return;
    }

    await this.rememberDisclosureOutcome();
    await this.finishRegistration();
  }

  /**
   * Leaves registration going, with no system location dialog and no
   * background request. The decline is recorded so the measurements page
   * can show the location message instead of staying silent.
   */
  async notNow(): Promise<void> {
    if (this.busy || this.destroyed) {
      return;
    }

    this.busy = true;
    this.locationService.setLocationPermissionAskedStatus(true);
    this.locationService.setLocationDisclosureDeclined(true);
    await this.finishRegistration();
  }

  /** Keeps the measurements reminder when location is still incomplete. */
  private async rememberDisclosureOutcome(): Promise<void> {
    try {
      const status =
        await this.locationService.getAndroidLocationPermissionStatus();
      const incomplete =
        status.foreground !== 'precise' || status.background !== true;
      this.locationService.setLocationDisclosureDeclined(incomplete);
    } catch (error) {
      console.error('Location disclosure outcome failed', error);
      this.locationService.setLocationDisclosureDeclined(true);
    }
  }

  /** Sheet primary button: open the system location settings. */
  openSettings(): void {
    this.finishSheet('settings');
  }

  /** Sheet secondary button: continue without opening settings. */
  dismissOneMoreStep(): void {
    this.finishSheet('skip');
  }

  openPrivacyPolicy(): void {
    const href = environment.tncURL;
    if (!href) {
      return;
    }
    this.openExternalUrl(href);
  }

  private async requestBackgroundLocationIfNeeded(): Promise<void> {
    try {
      const status =
        await this.locationService.getAndroidLocationPermissionStatus();

      if (this.destroyed) {
        this.aborted = true;
        return;
      }

      if (status.foreground === 'denied' || status.background) {
        return;
      }

      // Settings-page flow (API 30+) only. The label is null on API 29, where
      // the system shows a real dialog and this sheet would be wrong.
      const optionLabel =
        await this.locationService.getBackgroundLocationOptionLabelAndroid();

      if (this.destroyed) {
        this.aborted = true;
        return;
      }

      if (optionLabel) {
        this.approximateOnly = status.foreground === 'approximate';
        this.prepareSheetCopy(optionLabel);
        const decision = await this.showOneMoreStep();

        if (decision === 'back' || this.destroyed) {
          this.aborted = true;
          return;
        }

        if (decision !== 'settings') {
          return;
        }
      }

      // Restart the native expiry before the settings page. The sheet can stay open a while.
      await this.locationService.setLocationFlowActive(true);

      if (this.destroyed) {
        this.aborted = true;
        return;
      }

      await this.locationService.requestBackgroundLocationAndroid();
    } catch (error) {
      console.error('Background location request failed', error);
    }
  }

  private prepareSheetCopy(label: string): void {
    this.optionLabel = label;
    const template = this.translate.instant('locationDisclosure.oneMoreStepBody');
    const text = typeof template === 'string' ? template : '';
    const index = text.indexOf(LABEL_TOKEN);

    if (index === -1) {
      this.oneMoreStepBefore = text;
      this.oneMoreStepAfter = '';
      return;
    }

    this.oneMoreStepBefore = text.slice(0, index);
    this.oneMoreStepAfter = text.slice(index + LABEL_TOKEN.length);
  }

  private showOneMoreStep(): Promise<SheetDecision> {
    if (this.destroyed) {
      return Promise.resolve('back');
    }

    this.ngZone.run(() => {
      this.oneMoreStepOpen = true;
    });
    void this.locationService.setLocationFlowActive(true);
    this.startFlowRefresh();
    unpatched('setTimeout', setTimeout)(() => {
      if (!this.destroyed && this.oneMoreStepOpen) {
        this.openSettingsButton?.nativeElement?.focus();
      }
    });

    return new Promise((resolve) => {
      this.sheetDecision = resolve;
    });
  }

  private finishSheet(decision: SheetDecision): void {
    const decide = this.sheetDecision;
    this.sheetDecision = null;
    this.stopFlowRefresh();
    this.ngZone.run(() => {
      this.oneMoreStepOpen = false;
    });
    decide?.(decision);
  }

  private startFlowRefresh(): void {
    this.stopFlowRefresh();
    this.ngZone.runOutsideAngular(() => {
      this.flowRefreshTimer = unpatched('setInterval', setInterval)(() => {
        void this.locationService.setLocationFlowActive(true);
      }, LOCATION_FLOW_REFRESH_MS);
    });
  }

  private stopFlowRefresh(): void {
    if (this.flowRefreshTimer !== null) {
      unpatched('clearInterval', clearInterval)(this.flowRefreshTimer);
      this.flowRefreshTimer = null;
    }
  }

  private async finishRegistration(): Promise<void> {
    if (Capacitor.getPlatform() === 'android') {
      try {
        await this.gigaAppPlugin.requestOnboardingBatteryPrompt();
      } catch (error) {
        console.error('Onboarding battery prompt failed', error);
      }
    }

    if (!this.destroyed) {
      this.goToCountrySearch();
    }
  }

  private goToCountrySearch(): void {
    const translatedText = this.translate.instant('searchCountry.check');
    const loadingMsg =
      // eslint-disable-next-line max-len
      `<div class="loadContent"><ion-img src="assets/loader/new_loader.gif" class="loaderGif"></ion-img><p class="green_loader" >${translatedText}</p></div>`;
    this.loading.present(loadingMsg, 3000, 'pdcaLoaderClass', 'null');
    this.router.navigate(['/searchcountry']);
  }

  private openExternalUrl(href: string): void {
    if (Capacitor.getPlatform() === 'android') {
      void Browser.open({ url: href, windowName: '_system' });
      return;
    }

    this.settingsService.getShell().shell.openExternal(href);
  }
}
