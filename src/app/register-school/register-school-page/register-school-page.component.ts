import { Component, Inject, OnDestroy, OnInit, ViewChild } from '@angular/core';
import { LoadingService } from '../../services/loading.service';
import { Router } from '@angular/router';
import { SettingsService } from 'src/app/services/settings.service';
import { TranslateService } from '@ngx-translate/core';
import { environment } from 'src/environments/environment';
import {
  AlertController,
  IonAccordionGroup,
  IonSlides,
  ToastController,
} from '@ionic/angular';
import { Capacitor } from '@capacitor/core';
import { Browser } from '@capacitor/browser';
import { Geolocation } from '@capacitor/geolocation';
import { LocationService } from 'src/app/services/location.service';
import {
  GIGA_APP_PLUGIN,
  GigaAppPluginType,
} from 'src/app/android/giga-app-android-plugin';

/** English fallback for the system's "Allow all the time" text; the native label normally replaces it. */
const DEFAULT_BACKGROUND_OPTION_LABEL = 'Allow all the time';

/** Well under the native 2-minute expiry of the location flow flag. */
const FLOW_ACTIVE_REFRESH_MS = 30_000;

/** How long the "change this later" reminder stays on screen. */
const BACKGROUND_REMINDER_TOAST_MS = 5000;

@Component({
  selector: 'app-register-school-page',
  templateUrl: './register-school-page.component.html',
  styleUrls: ['./register-school-page.component.scss'],
  standalone: false,
})
export class RegisterSchoolPageComponent implements OnInit, OnDestroy {
  @ViewChild(IonAccordionGroup, { static: true })
  accordionGroup: IonAccordionGroup;

  @ViewChild('mySlider') slides: IonSlides;

  schools: any;
  schoolId: any;

  slideOpts = {
    initialSlide: 0,
    speed: 400,
    pagination: {
      el: '.swiper-pagination',
      clickable: true,
    },
    watchSlidesProgress: true,
    observeSlideChildren: true,
    observer: true,
    observeParents: true,
  };

  isFirst = true;
  isLast = false;
  appName = environment.appName;
  tncURL = environment.tncURL;
  privacyUrl1 = 'https://opendatacommons.org/licenses/odbl/1-0/';
  privacyUrl2 = 'https://www.measurementlab.net/privacy/';
  targetUrl = '_blank';
  isNative: boolean;

  private _isPrivacyChecked = false;

  /** Seam for specs: the Capacitor plugin Proxy cannot be spied on. */
  private readonly geolocation: Pick<
    typeof Geolocation,
    'checkPermissions' | 'requestPermissions'
  > = Geolocation;

  /** Set while the Android location permission flow runs; stops duplicate runs when the checkbox is toggled. */
  private locationFlowInFlight: Promise<void> | null = null;

  /** The background step opens a system dialog or the settings page, so it runs once per screen visit. */
  private backgroundLocationRequested = false;

  /** Set on destroy so the permission flow never presents an alert or toast on a gone page. */
  private destroyed = false;

  get isPrivacyChecked(): boolean {
    return this._isPrivacyChecked;
  }

  set isPrivacyChecked(value: boolean) {
    this._isPrivacyChecked = value;

    if (value) {
      this.handlePrivacyChecked();
    }
  }

  constructor(
    public loading: LoadingService,
    private readonly router: Router,
    private settingsService: SettingsService,
    private translate: TranslateService,
    private locationService: LocationService,
    @Inject(GIGA_APP_PLUGIN) private gigaAppPlugin: GigaAppPluginType,
    private alertController: AlertController,
    private toastController: ToastController,
  ) {
    const appLang = this.settingsService.get('applicationLanguage');
    this.translate.use(appLang.code);
    this.isNative = Capacitor.getPlatform() === 'android';
  }

  ngOnInit() {}

  ngOnDestroy() {
    this.destroyed = true;
  }

  /** Android only; never rejects. Toggling the checkbox while a run is in flight reuses that run. */
  private handlePrivacyChecked(): Promise<void> {
    if (Capacitor.getPlatform() !== 'android') {
      return Promise.resolve();
    }

    if (!this.locationFlowInFlight) {
      this.locationFlowInFlight = this.runLocationPermissionFlow().finally(
        () => {
          this.locationFlowInFlight = null;
        },
      );
    }

    return this.locationFlowInFlight;
  }

  /**
   * Foreground request, then the background step, then the onboarding battery
   * prompt. Every failure or denial is swallowed so registration can continue.
   */
  private async runLocationPermissionFlow(): Promise<void> {
    // Set before the foreground dialog opens so native onResume does not show
    // the battery prompt between the two permission steps.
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
      await this.locationService.setLocationFlowActive(false);
    }

    try {
      await this.gigaAppPlugin.requestOnboardingBatteryPrompt();
    } catch (error) {
      console.error('Onboarding battery prompt failed', error);
    }
  }

  private async requestBackgroundLocationIfNeeded(): Promise<void> {
    if (this.backgroundLocationRequested) {
      return;
    }

    try {
      const status =
        await this.locationService.getAndroidLocationPermissionStatus();

      if (status.foreground === 'denied' || status.background) {
        return;
      }

      this.backgroundLocationRequested = true;

      // Settings-page flow (API 30+) only: the native label is null on API 29
      // and below, where a real system dialog appears instead.
      const optionLabel =
        await this.locationService.getBackgroundLocationOptionLabelAndroid();

      if (optionLabel !== null && optionLabel !== undefined) {
        await this.showBackgroundExplainer(
          optionLabel,
          status.foreground === 'approximate',
        );
      }

      // Restart the native expiry before the longer background step; the
      // explainer can stay open for a while.
      await this.locationService.setLocationFlowActive(true);
      const result = await this.locationService.requestBackgroundLocationAndroid();

      if (!result?.background) {
        await this.showBackgroundReminder();
      }
    } catch (error) {
      console.error('Background location request failed', error);
    }
  }

  /**
   * Android only. One-button alert telling the user what to pick on the system
   * location page. Resolves after it is dismissed. Never rejects: if it cannot
   * be shown, the flow continues straight to the request.
   */
  private async showBackgroundExplainer(
    optionLabel: string | null,
    approximateOnly: boolean,
  ): Promise<void> {
    if (Capacitor.getPlatform() !== 'android' || this.destroyed) {
      return;
    }

    // The native flow flag expires after about 2 minutes. Keep refreshing it
    // while the alert is open so coming back to a long-open alert never lets
    // the battery prompt appear on top of it.
    const keepFlowActive = setInterval(() => {
      void this.locationService.setLocationFlowActive(true);
    }, FLOW_ACTIVE_REFRESH_MS);

    try {
      const label = this.escapeHtml(optionLabel || DEFAULT_BACKGROUND_OPTION_LABEL);
      let message: string = this.translate.instant(
        'locationPermission.explainerMessage',
        { label },
      );

      if (approximateOnly) {
        message += `<br><br>${this.translate.instant('locationPermission.explainerApproximate')}`;
      }

      const alert = await this.alertController.create({
        header: this.translate.instant('locationPermission.explainerTitle'),
        message,
        backdropDismiss: false,
        buttons: [
          {
            text: this.translate.instant('locationPermission.explainerContinue'),
            role: 'confirm',
          },
        ],
      });

      await alert.present();
      await alert.onDidDismiss();
    } catch (error) {
      console.error('Background location explainer failed', error);
    } finally {
      clearInterval(keepFlowActive);
    }
  }

  /**
   * Android only. Brief toast after the user returned without granting
   * "Allow all the time". Never rejects; registration continues either way.
   */
  private async showBackgroundReminder(): Promise<void> {
    if (Capacitor.getPlatform() !== 'android' || this.destroyed) {
      return;
    }

    try {
      const toast = await this.toastController.create({
        message: this.translate.instant('locationPermission.reminder'),
        duration: BACKGROUND_REMINDER_TOAST_MS,
        position: 'bottom',
      });

      await toast.present();
    } catch (error) {
      console.error('Background location reminder failed', error);
    }
  }

  /** The label comes from the device; keep it from being read as markup by the alert. */
  private escapeHtml(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  swipeNext() {
    this.slides.slideNext();
  }

  reachedEnd() {
    this.isLast = true;
  }

  isNativeApp(): boolean {
    return Capacitor.getPlatform() === 'android';
  }

  moveToStartTest() {
    const translatedText = this.translate.instant('searchCountry.check');

    const loadingMsg =
      // eslint-disable-next-line max-len
      `<div class="loadContent"><ion-img src="assets/loader/new_loader.gif" class="loaderGif"></ion-img><p class="green_loader" >${translatedText}</p></div>`;
    this.loading.present(loadingMsg, 3000, 'pdcaLoaderClass', 'null');
    this.router.navigate(['/searchcountry']);
  }

  redirectToCountry() {
    const translatedText = this.translate.instant('searchCountry.check');

    const loadingMsg =
      // eslint-disable-next-line max-len
      `<div class="loadContent"><ion-img src="assets/loader/new_loader.gif" class="loaderGif"></ion-img><p class="green_loader" >${translatedText}</p></div>`;
    this.loading.present(loadingMsg, 3000, 'pdcaLoaderClass', 'null');
    this.router.navigate(['/searchcountry']);
  }

  openExternalUrl(href) {
    if (Capacitor.getPlatform() === 'android') {
      this.openNativeAppBrowser(href);
    } else {
      this.settingsService.getShell().shell.openExternal(href);
    }
  }

  async openNativeAppBrowser(href) {
    await Browser.open({
      url: href,
      windowName: '_system',
    });
  }

  async checkCurrentSlide() {
    const index = await this.slides.getActiveIndex();
    const total = await this.slides.length();

    this.isFirst = index === 0;
    this.isLast = index === total - 1;
    console.log(this.isFirst, this.isLast, index);
  }

  updatePaginationIndexClass(index: number) {
    const paginationEl = document.querySelector('.swiper-pagination');
    if (paginationEl) {
      paginationEl.classList.forEach((cls) => {
        if (cls.startsWith('index-')) {
          paginationEl.classList.remove(cls);
        }
      });

      paginationEl.classList.add(`index-${index}`);
    }
  }

  handleBackClick() {
    this.slides.getActiveIndex().then((index) => {
      if (index === 0) {
        this.router.navigate(['/home']);
      } else {
        this.slides.slidePrev();
      }
    });
  }
}
