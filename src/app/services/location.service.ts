import { Inject, Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { environment } from 'src/environments/environment';
import { Capacitor } from '@capacitor/core';
import { Geolocation } from '@capacitor/geolocation';
import {
  GIGA_APP_PLUGIN,
  GigaAppPluginType,
  NativeForegroundLocation,
} from '../android/giga-app-android-plugin';
import {
  catchError,
  defer,
  from,
  map,
  Observable,
  of,
  retry,
  switchMap,
  tap,
} from 'rxjs';

/** Android location permission state: foreground precision plus background access. */
export interface LocationPermissionStatus {
  foreground: NativeForegroundLocation;
  background: boolean;
}

/** Returned whenever the status cannot be read (not Android, plugin missing, call failed). */
const DENIED_LOCATION_PERMISSION_STATUS: Readonly<LocationPermissionStatus> =
  Object.freeze({ foreground: 'denied', background: false });

@Injectable({
  providedIn: 'root',
})
export class LocationService {
  private readonly STORAGE_KEY_GEO = 'geolocation';
  private readonly STORAGE_KEY_WIFI = 'wifiAccessPoints';
  // This key is getting used for Mobile app
  private readonly STORAGE_KEY_IS_LOCATION_PERMISSION_ASKED =
    'isLocationPermissionAsked';
  /** Set when the user leaves the disclosure without granting location. */
  private readonly STORAGE_KEY_LOCATION_DISCLOSURE_DECLINED =
    'locationDisclosureDeclined';

  /** The background request must never run twice at the same time. */
  private backgroundRequestInFlight: Promise<LocationPermissionStatus> | null =
    null;

  constructor(
    private http: HttpClient,
    @Inject(GIGA_APP_PLUGIN) private gigaAppPlugin: GigaAppPluginType,
  ) {}

  /**
   * Android only. Reads the foreground precision and background grant from the
   * native layer without prompting. Returns denied/false on any other platform,
   * when the plugin is missing, or when the call fails. Never throws.
   */
  async getAndroidLocationPermissionStatus(): Promise<LocationPermissionStatus> {
    if (Capacitor.getPlatform() !== 'android') {
      return { ...DENIED_LOCATION_PERMISSION_STATUS };
    }

    try {
      return this.normalizeLocationPermissionStatus(
        await this.gigaAppPlugin.getLocationPermissionStatus(),
      );
    } catch (err) {
      console.warn('[Location] getLocationPermissionStatus failed:', err);
      return { ...DENIED_LOCATION_PERMISSION_STATUS };
    }
  }

  /**
   * Android only. Requests ONLY the background location permission and resolves
   * with the fresh status. A rejection from the native side is treated as "not
   * granted": the current status is read instead. Never throws. Concurrent calls
   * share one request. A no-op returning denied/false on other platforms.
   */
  requestBackgroundLocationAndroid(): Promise<LocationPermissionStatus> {
    if (Capacitor.getPlatform() !== 'android') {
      return Promise.resolve({ ...DENIED_LOCATION_PERMISSION_STATUS });
    }

    if (!this.backgroundRequestInFlight) {
      this.backgroundRequestInFlight = this.runBackgroundLocationRequest().finally(
        () => {
          this.backgroundRequestInFlight = null;
        },
      );
    }

    return this.backgroundRequestInFlight;
  }

  /**
   * Android only. The device's localized "Allow all the time" text from the
   * app's location settings page (API 30+). Returns null on any other platform,
   * below API 30, when the text is blank, when the plugin is missing, or when
   * the call fails. Never prompts and never throws.
   */
  async getBackgroundLocationOptionLabelAndroid(): Promise<string | null> {
    if (Capacitor.getPlatform() !== 'android') {
      return null;
    }

    try {
      const result = await this.gigaAppPlugin.getBackgroundLocationOptionLabel();
      const label = result?.label;

      return typeof label === 'string' && label.trim().length > 0
        ? label.trim()
        : null;
    } catch (err) {
      console.warn('[Location] getBackgroundLocationOptionLabel failed:', err);
      return null;
    }
  }

  /**
   * Android only. Tells the native side the location permission flow is running
   * (or finished) so the onboarding battery prompt waits. Never throws.
   */
  async setLocationFlowActive(active: boolean): Promise<void> {
    if (Capacitor.getPlatform() !== 'android') {
      return;
    }

    try {
      await this.gigaAppPlugin.setLocationFlowActive({ active });
    } catch (err) {
      console.warn('[Location] setLocationFlowActive failed:', err);
    }
  }

  /**
   * Android only. Shows the native background-location explainer dialog.
   * Resolves when the user dismisses it (or immediately if it cannot be shown).
   * A no-op on any other platform, when the plugin method is missing, or when
   * the call fails. Never throws.
   */
  async showBackgroundLocationExplainerAndroid(options: {
    title: string;
    message: string;
    button: string;
  }): Promise<void> {
    if (Capacitor.getPlatform() !== 'android') {
      return;
    }

    try {
      await this.gigaAppPlugin.showBackgroundLocationExplainer(options);
    } catch (err) {
      console.warn('[Location] showBackgroundLocationExplainer failed:', err);
    }
  }

  private async runBackgroundLocationRequest(): Promise<LocationPermissionStatus> {
    try {
      return this.normalizeLocationPermissionStatus(
        await this.gigaAppPlugin.requestBackgroundLocation(),
      );
    } catch (err) {
      console.warn('[Location] requestBackgroundLocation failed:', err);
      return this.getAndroidLocationPermissionStatus();
    }
  }

  /** Never trust the native payload shape: anything unexpected counts as denied/false. */
  private normalizeLocationPermissionStatus(
    raw: Partial<LocationPermissionStatus> | null | undefined,
  ): LocationPermissionStatus {
    const foreground =
      raw?.foreground === 'precise' || raw?.foreground === 'approximate'
        ? raw.foreground
        : 'denied';

    return { foreground, background: raw?.background === true };
  }

  async getWifiAccessPoints(): Promise<
    { macAddress: string; signalStrength: number }[]
  > {
    const wifiList = await (window as any).electronAPI.getWifiList();
    return wifiList.map((wifi: any) => ({
      macAddress: wifi.macAddress,
      signalStrength: wifi.signal,
    }));
  }

  resolveGeolocation(wifiAccessPoints: any) {
    return this.http
      .post(`${environment.restAPI}geolocation/geolocate`, {
        considerIp: false,
        wifiAccessPoints,
      })
      .pipe(
        //  Retry once with 1 second delay
        retry({
          count: 1,
          delay: 1000,
        }),

        map((response: any) => ({
          ...response,
          timestamp: Date.now(),
        })),
      );
  }

  /** Save geolocation in localStorage */
  setLocationPermissionAskedStatus(status: boolean) {
    try {
      const value = status ? 'YES' : 'NO';
      localStorage.setItem(
        this.STORAGE_KEY_IS_LOCATION_PERMISSION_ASKED,
        value,
      );
    } catch (err) {
      console.warn('[Location] saveGeolocation failed:', err);
    }
  }

  /** Get geolocation from localStorage */
  getLocationPermissionAskedStatus(): boolean {
    try {
      const data = localStorage.getItem(
        this.STORAGE_KEY_IS_LOCATION_PERMISSION_ASKED,
      );
      return data === 'YES';
    } catch (err) {
      console.warn('[Location] getSavedGeolocation failed:', err);
      return false;
    }
  }

  /** Remember a disclosure Not now so the measurements page can show it. */
  setLocationDisclosureDeclined(declined: boolean): void {
    try {
      if (declined) {
        localStorage.setItem(
          this.STORAGE_KEY_LOCATION_DISCLOSURE_DECLINED,
          'YES',
        );
        return;
      }
      localStorage.removeItem(this.STORAGE_KEY_LOCATION_DISCLOSURE_DECLINED);
    } catch (err) {
      console.warn('[Location] disclosure decline save failed:', err);
    }
  }

  wasLocationDisclosureDeclined(): boolean {
    try {
      return (
        localStorage.getItem(this.STORAGE_KEY_LOCATION_DISCLOSURE_DECLINED) ===
        'YES'
      );
    } catch (err) {
      console.warn('[Location] disclosure decline read failed:', err);
      return false;
    }
  }

  /** Save geolocation in localStorage */
  saveGeolocation(geo: any | null) {
    try {
      localStorage.setItem(this.STORAGE_KEY_GEO, JSON.stringify(geo));
    } catch (err) {
      console.warn('[Location] saveGeolocation failed:', err);
    }
  }

  /** Get geolocation from localStorage */
  getSavedGeolocation(): any | null {
    try {
      const data = localStorage.getItem(this.STORAGE_KEY_GEO);
      console.log('GeoLocation Get Save Location', `${data}`);

      return data ? JSON.parse(data) : null;
    } catch (err) {
      console.warn('[Location] getSavedGeolocation failed:', err);
      return null;
    }
  }

  /** Save the sorted MAC address list that was used to resolve geolocation. */
  saveWifiAccessPoints(macs: string[]): void {
    try {
      localStorage.setItem(this.STORAGE_KEY_WIFI, JSON.stringify(macs));
    } catch (err) {
      console.warn('[Location] saveWifiAccessPoints failed:', err);
    }
  }

  /** Get the sorted MAC address list previously used to resolve geolocation. */
  getSavedWifiAccessPoints(): string[] {
    try {
      const data = localStorage.getItem(this.STORAGE_KEY_WIFI);
      return data ? JSON.parse(data) : [];
    } catch (err) {
      console.warn('[Location] getSavedWifiAccessPoints failed:', err);
      return [];
    }
  }

  /**
   * Reads the current position only when location is already granted.
   * Does not request permission: the disclosure screen is the only place that asks.
   * A missing grant fails the stream, and the caller keeps the cached location.
   */
  private getNativeCurrentLocation(): Observable<any | null> {
    return defer(() =>
      from(Geolocation.checkPermissions()).pipe(
        switchMap((permission) => {
          if (permission.location !== 'granted') {
            throw new Error('Location permission was not granted');
          }

          return from(
            Geolocation.getCurrentPosition({
              enableHighAccuracy: true,
              timeout: 15000,
              maximumAge: 30000,
            }),
          );
        }),
        map((position) =>
          position
            ? {
                location: {
                  lat: position.coords.latitude,
                  lng: position.coords.longitude,
                },
                accuracy: position.coords.accuracy,
              }
            : null,
        ),
      ),
    );
  }
  /**
   * Fetch geolocation using a WiFi-based cache:
   *  - If no WiFi APs are available → return cached geolocation (or null). No backend call.
   *  - If current WiFi MACs match the cached list AND a cached geolocation exists → return cached. No backend call.
   *  - Otherwise → call backend, cache the result + the new MAC list.
   *
   * Never throws. On any failure it emits the last known cached value (or null).
   */
  fetchAndSaveGeolocation(): Observable<any | null> {
    const savedGeo = this.getSavedGeolocation();

    if (Capacitor.getPlatform() === 'android') {
      return this.getNativeCurrentLocation().pipe(
        tap((geo) => {
          if (geo) {
            this.saveGeolocation(geo);

            console.log('[Location] Native device geolocation refreshed:', geo);
          }
        }),
        catchError((err) => {
          console.warn(
            '[Location] Native geolocation failed; using cached geolocation:',
            err,
          );

          return of(savedGeo);
        }),
      );
    }

    const wifiPromise: Promise<
      { macAddress: string; signalStrength: number }[]
    > = this.getWifiAccessPoints().catch((err) => {
      console.warn('[Location] getWifiAccessPoints failed:', err);
      return [];
    });

    return from(wifiPromise).pipe(
      switchMap((wifiList) => {
        const currentMacs = this.extractSortedMacs(wifiList);
        const savedGeo = this.getSavedGeolocation();

        // No WiFi APs available → backend can't help, use cache
        if (currentMacs.length === 0) {
          console.log(
            '[Location] No WiFi access points available; using cached geolocation.',
          );
          return of(savedGeo);
        }

        const savedMacs = this.getSavedWifiAccessPoints();

        // WiFi environment unchanged and we already have a geolocation → reuse
        if (savedGeo && this.areWifiListsEqual(currentMacs, savedMacs)) {
          console.log('[Location] WiFi unchanged; reusing cached geolocation.');
          return of(savedGeo);
        }

        // Cache miss → ask backend
        return this.resolveGeolocation(wifiList).pipe(
          tap((geo: any) => {
            this.saveGeolocation(geo);
            this.saveWifiAccessPoints(currentMacs);
            console.log('[Location] Geolocation refreshed from backend:', geo);
          }),
          catchError((err) => {
            console.warn(
              '[Location] Backend resolve failed; falling back to cached geolocation:',
              err,
            );
            return of(savedGeo);
          }),
        );
      }),
      catchError((err) => {
        console.warn(
          '[Location] fetchAndSaveGeolocation failed entirely; returning cache:',
          err,
        );
        return of(this.getSavedGeolocation());
      }),
    );
  }

  /** Extract a sorted, de-duplicated list of MAC addresses from a WiFi scan. */
  private extractSortedMacs(
    wifiList: { macAddress: string; signalStrength: number }[],
  ): string[] {
    try {
      if (!Array.isArray(wifiList) || wifiList.length === 0) {
        return [];
      }
      const macs = wifiList
        .map((w) => (w?.macAddress || '').toLowerCase())
        .filter((m) => m.length > 0);
      return Array.from(new Set(macs)).sort();
    } catch (err) {
      console.warn('[Location] extractSortedMacs failed:', err);
      return [];
    }
  }

  /** Compare two sorted MAC lists for equality. */
  private areWifiListsEqual(a: string[], b: string[]): boolean {
    if (!Array.isArray(a) || !Array.isArray(b)) {
      return false;
    }
    if (a.length === 0 || b.length === 0) {
      return false;
    }
    if (a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) {
        return false;
      }
    }
    return true;
  }
}
