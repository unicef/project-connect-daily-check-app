import { fakeAsync, TestBed, tick } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { Capacitor } from '@capacitor/core';
import { firstValueFrom } from 'rxjs';
import { environment } from 'src/environments/environment';
import {
  GIGA_APP_PLUGIN,
  GigaAppPluginType,
} from '../android/giga-app-android-plugin';
import { LocationService } from './location.service';

describe('LocationService Android location permission wrappers', () => {
  let service: LocationService;
  let plugin: jasmine.SpyObj<
    Pick<
      GigaAppPluginType,
      | 'getLocationPermissionStatus'
      | 'requestBackgroundLocation'
      | 'setLocationFlowActive'
      | 'getBackgroundLocationOptionLabel'
      | 'showBackgroundLocationExplainer'
    >
  >;

  const DENIED = { foreground: 'denied', background: false };

  function setPlatform(platform: 'android' | 'web' | 'electron') {
    spyOn(Capacitor, 'getPlatform').and.returnValue(platform);
  }

  beforeEach(() => {
    plugin = jasmine.createSpyObj('GigaAppPlugin', [
      'getLocationPermissionStatus',
      'requestBackgroundLocation',
      'setLocationFlowActive',
      'getBackgroundLocationOptionLabel',
      'showBackgroundLocationExplainer',
    ]);
    plugin.getBackgroundLocationOptionLabel.and.resolveTo({
      label: 'Allow all the time',
    });
    plugin.showBackgroundLocationExplainer.and.resolveTo({});
    plugin.getLocationPermissionStatus.and.resolveTo({
      foreground: 'precise',
      background: true,
    });
    plugin.requestBackgroundLocation.and.resolveTo({
      foreground: 'precise',
      background: true,
    });
    plugin.setLocationFlowActive.and.resolveTo();

    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: GIGA_APP_PLUGIN, useValue: plugin },
      ],
    });
    service = TestBed.inject(LocationService);
  });

  describe('not Android', () => {
    ['web', 'electron'].forEach((platform) => {
      it(`${platform}: returns denied/false and never calls the plugin`, async () => {
        setPlatform(platform as 'web' | 'electron');

        expect(await service.getAndroidLocationPermissionStatus()).toEqual(
          DENIED as any,
        );
        expect(await service.requestBackgroundLocationAndroid()).toEqual(
          DENIED as any,
        );
        await service.setLocationFlowActive(true);

        expect(plugin.getLocationPermissionStatus).not.toHaveBeenCalled();
        expect(plugin.requestBackgroundLocation).not.toHaveBeenCalled();
        expect(plugin.setLocationFlowActive).not.toHaveBeenCalled();
        expect(plugin.showBackgroundLocationExplainer).not.toHaveBeenCalled();
      });

      it(`${platform}: the option label wrapper returns null and never calls the plugin`, async () => {
        setPlatform(platform as 'web' | 'electron');

        expect(await service.getBackgroundLocationOptionLabelAndroid()).toBeNull();
        expect(plugin.getBackgroundLocationOptionLabel).not.toHaveBeenCalled();
      });

      it(`${platform}: the explainer wrapper never throws and never calls the plugin`, async () => {
        setPlatform(platform as 'web' | 'electron');

        await expectAsync(
          service.showBackgroundLocationExplainerAndroid({
            title: 'Allow location all the time',
            message: 'Choose Allow all the time',
            button: 'Continue',
          }),
        ).toBeResolved();
        expect(plugin.showBackgroundLocationExplainer).not.toHaveBeenCalled();
      });
    });
  });

  describe('Android', () => {
    beforeEach(() => setPlatform('android'));

    describe('getBackgroundLocationOptionLabelAndroid', () => {
      it('returns the native label', async () => {
        plugin.getBackgroundLocationOptionLabel.and.resolveTo({
          label: 'Siempre permitir',
        });

        expect(await service.getBackgroundLocationOptionLabelAndroid()).toBe(
          'Siempre permitir',
        );
      });

      it('returns null when the native label is null (API 29 and below)', async () => {
        plugin.getBackgroundLocationOptionLabel.and.resolveTo({ label: null });

        expect(await service.getBackgroundLocationOptionLabelAndroid()).toBeNull();
      });

      it('returns null for a blank or malformed payload', async () => {
        for (const payload of [
          { label: '   ' },
          { label: '' },
          { label: 42 },
          {},
          null,
          undefined,
        ]) {
          plugin.getBackgroundLocationOptionLabel.and.resolveTo(payload as any);

          expect(await service.getBackgroundLocationOptionLabelAndroid()).toBeNull();
        }
      });

      it('returns null when the plugin call rejects', async () => {
        spyOn(console, 'warn');
        plugin.getBackgroundLocationOptionLabel.and.rejectWith(new Error('boom'));

        expect(await service.getBackgroundLocationOptionLabelAndroid()).toBeNull();
      });

      it('returns null when the plugin method is missing (older native build)', async () => {
        spyOn(console, 'warn');
        plugin.getBackgroundLocationOptionLabel.and.throwError('not implemented');

        expect(await service.getBackgroundLocationOptionLabelAndroid()).toBeNull();
      });
    });

    it('returns the native status', async () => {
      plugin.getLocationPermissionStatus.and.resolveTo({
        foreground: 'approximate',
        background: false,
      });

      expect(await service.getAndroidLocationPermissionStatus()).toEqual({
        foreground: 'approximate',
        background: false,
      });
    });

    it('returns denied/false when the status call rejects', async () => {
      spyOn(console, 'warn');
      plugin.getLocationPermissionStatus.and.rejectWith(new Error('boom'));

      expect(await service.getAndroidLocationPermissionStatus()).toEqual(
        DENIED as any,
      );
    });

    it('returns denied/false when the plugin throws synchronously (method missing)', async () => {
      spyOn(console, 'warn');
      plugin.getLocationPermissionStatus.and.throwError('not implemented');

      expect(await service.getAndroidLocationPermissionStatus()).toEqual(
        DENIED as any,
      );
    });

    it('treats a malformed native payload as denied/false', async () => {
      plugin.getLocationPermissionStatus.and.resolveTo({
        foreground: 'bogus',
        background: 'yes',
      } as any);

      expect(await service.getAndroidLocationPermissionStatus()).toEqual(
        DENIED as any,
      );

      plugin.getLocationPermissionStatus.and.resolveTo(undefined as any);

      expect(await service.getAndroidLocationPermissionStatus()).toEqual(
        DENIED as any,
      );
    });

    it('requestBackgroundLocationAndroid returns the fresh status', async () => {
      plugin.requestBackgroundLocation.and.resolveTo({
        foreground: 'precise',
        background: false,
      });

      expect(await service.requestBackgroundLocationAndroid()).toEqual({
        foreground: 'precise',
        background: false,
      });
      expect(plugin.requestBackgroundLocation).toHaveBeenCalledTimes(1);
    });

    it('treats a rejected background request as not granted and re-reads the status', async () => {
      spyOn(console, 'warn');
      plugin.requestBackgroundLocation.and.rejectWith(new Error('failed'));
      plugin.getLocationPermissionStatus.and.resolveTo({
        foreground: 'precise',
        background: false,
      });

      expect(await service.requestBackgroundLocationAndroid()).toEqual({
        foreground: 'precise',
        background: false,
      });
    });

    it('returns denied/false when both the request and the re-read fail', async () => {
      spyOn(console, 'warn');
      plugin.requestBackgroundLocation.and.rejectWith(new Error('failed'));
      plugin.getLocationPermissionStatus.and.rejectWith(new Error('failed'));

      expect(await service.requestBackgroundLocationAndroid()).toEqual(
        DENIED as any,
      );
    });

    it('shares one request between concurrent callers and allows a later one', async () => {
      let resolveRequest!: (value: any) => void;
      plugin.requestBackgroundLocation.and.returnValue(
        new Promise((resolve) => (resolveRequest = resolve)),
      );

      const first = service.requestBackgroundLocationAndroid();
      const second = service.requestBackgroundLocationAndroid();
      resolveRequest({ foreground: 'precise', background: true });

      expect(await first).toEqual({ foreground: 'precise', background: true });
      expect(await second).toEqual({ foreground: 'precise', background: true });
      expect(plugin.requestBackgroundLocation).toHaveBeenCalledTimes(1);

      plugin.requestBackgroundLocation.and.resolveTo({
        foreground: 'precise',
        background: true,
      });
      await service.requestBackgroundLocationAndroid();

      expect(plugin.requestBackgroundLocation).toHaveBeenCalledTimes(2);
    });

    it('setLocationFlowActive forwards the flag and never rejects', async () => {
      spyOn(console, 'warn');
      await service.setLocationFlowActive(true);
      expect(plugin.setLocationFlowActive).toHaveBeenCalledWith({
        active: true,
      });

      plugin.setLocationFlowActive.and.rejectWith(new Error('boom'));
      await expectAsync(service.setLocationFlowActive(false)).toBeResolved();

      plugin.setLocationFlowActive.and.throwError('not implemented');
      await expectAsync(service.setLocationFlowActive(false)).toBeResolved();
    });

    describe('showBackgroundLocationExplainerAndroid', () => {
      const copy = {
        title: 'Allow location all the time',
        message: 'On the next screen, choose "Allow all the time".',
        button: 'Continue',
      };

      it('forwards title, message and button', async () => {
        await service.showBackgroundLocationExplainerAndroid(copy);

        expect(plugin.showBackgroundLocationExplainer).toHaveBeenCalledOnceWith(
          copy,
        );
      });

      it('never rejects when the plugin call rejects', async () => {
        spyOn(console, 'warn');
        plugin.showBackgroundLocationExplainer.and.rejectWith(new Error('boom'));

        await expectAsync(
          service.showBackgroundLocationExplainerAndroid(copy),
        ).toBeResolved();
      });

      it('never rejects when the plugin method is missing (older native build)', async () => {
        spyOn(console, 'warn');
        plugin.showBackgroundLocationExplainer.and.throwError('not implemented');

        await expectAsync(
          service.showBackgroundLocationExplainerAndroid(copy),
        ).toBeResolved();
      });
    });
  });

  /**
   * Regression guard for the Windows/Electron path: the Wi-Fi + backend geolocation
   * flow must behave exactly as before and never touch the Android plugin.
   */
  describe('Wi-Fi/Electron geolocation path (non-Android, unchanged)', () => {
    let http: HttpTestingController;
    let wifiList: jasmine.Spy;
    const GEO_KEY = 'geolocation';
    const WIFI_KEY = 'wifiAccessPoints';
    const URL = `${environment.restAPI}geolocation/geolocate`;
    const APS = [
      { macAddress: 'BB:BB', signal: -40 },
      { macAddress: 'aa:aa', signal: -50 },
    ];
    const SENT_APS = [
      { macAddress: 'BB:BB', signalStrength: -40 },
      { macAddress: 'aa:aa', signalStrength: -50 },
    ];

    function expectNoPluginCalls() {
      expect(plugin.getLocationPermissionStatus).not.toHaveBeenCalled();
      expect(plugin.requestBackgroundLocation).not.toHaveBeenCalled();
      expect(plugin.setLocationFlowActive).not.toHaveBeenCalled();
      expect(plugin.showBackgroundLocationExplainer).not.toHaveBeenCalled();
    }

    beforeEach(() => {
      http = TestBed.inject(HttpTestingController);
      wifiList = jasmine.createSpy('getWifiList').and.resolveTo(APS);
      (window as any).electronAPI = { getWifiList: wifiList };
      localStorage.removeItem(GEO_KEY);
      localStorage.removeItem(WIFI_KEY);
      spyOn(console, 'log');
      spyOn(console, 'warn');
    });

    afterEach(() => {
      delete (window as any).electronAPI;
      localStorage.removeItem(GEO_KEY);
      localStorage.removeItem(WIFI_KEY);
    });

    ['web', 'electron'].forEach((platform) => {
      it(`${platform}: cache miss posts the sorted-MAC scan to the backend, caches the result and never calls the plugin`, async () => {
        setPlatform(platform as 'web' | 'electron');

        const result = firstValueFrom(service.fetchAndSaveGeolocation());
        await new Promise((resolve) => setTimeout(resolve));
        const req = http.expectOne(URL);
        expect(req.request.method).toBe('POST');
        expect(req.request.body).toEqual({
          considerIp: false,
          wifiAccessPoints: SENT_APS,
        });
        req.flush({ location: { lat: 1, lng: 2 }, accuracy: 30 });

        const geo = await result;
        expect(geo.location).toEqual({ lat: 1, lng: 2 });
        expect(typeof geo.timestamp).toBe('number');
        expect(service.getSavedGeolocation().location).toEqual({ lat: 1, lng: 2 });
        expect(service.getSavedWifiAccessPoints()).toEqual(['aa:aa', 'bb:bb']);
        expectNoPluginCalls();
      });
    });

    it('reuses the cached geolocation, with no backend call, when the Wi-Fi environment is unchanged', async () => {
      setPlatform('electron');
      const cached = { location: { lat: 9, lng: 9 }, accuracy: 5 };
      service.saveGeolocation(cached);
      service.saveWifiAccessPoints(['aa:aa', 'bb:bb']);

      expect(await firstValueFrom(service.fetchAndSaveGeolocation())).toEqual(cached);
      http.expectNone(URL);
      expectNoPluginCalls();
    });

    it('returns the cache without a backend call when no access points are visible', async () => {
      setPlatform('electron');
      wifiList.and.resolveTo([]);
      const cached = { location: { lat: 3, lng: 4 } };
      service.saveGeolocation(cached);

      expect(await firstValueFrom(service.fetchAndSaveGeolocation())).toEqual(cached);
      http.expectNone(URL);
      expectNoPluginCalls();
    });

    it('returns null, not an error, when the Wi-Fi scan fails and nothing is cached', async () => {
      setPlatform('electron');
      wifiList.and.rejectWith(new Error('no wifi adapter'));

      expect(await firstValueFrom(service.fetchAndSaveGeolocation())).toBeNull();
      http.expectNone(URL);
    });

    it('falls back to the cached geolocation when the backend keeps failing (after one retry)', fakeAsync(() => {
      setPlatform('electron');
      const cached = { location: { lat: 7, lng: 7 } };
      service.saveGeolocation(cached);
      service.saveWifiAccessPoints(['zz:zz']);

      let emitted: any = 'unset';
      service.fetchAndSaveGeolocation().subscribe((geo) => (emitted = geo));
      tick();
      http.expectOne(URL).flush('boom', { status: 500, statusText: 'Server Error' });
      tick(1000);
      http.expectOne(URL).flush('boom', { status: 500, statusText: 'Server Error' });
      tick();

      expect(emitted).toEqual(cached);
      expect(service.getSavedWifiAccessPoints()).toEqual(['zz:zz']);
      expectNoPluginCalls();
    }));

    it('resolveGeolocation posts considerIp:false with the access points and stamps the response', async () => {
      setPlatform('electron');
      const result = firstValueFrom(service.resolveGeolocation(SENT_APS));
      const req = http.expectOne(URL);
      expect(req.request.body).toEqual({ considerIp: false, wifiAccessPoints: SENT_APS });
      req.flush({ location: { lat: 1, lng: 1 }, accuracy: 10 });

      const geo = await result;
      expect(geo.accuracy).toBe(10);
      expect(typeof geo.timestamp).toBe('number');
    });
  });
});
