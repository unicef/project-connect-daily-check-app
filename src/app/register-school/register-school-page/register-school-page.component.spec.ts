import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { Capacitor } from '@capacitor/core';
import { TranslateService } from '@ngx-translate/core';
import { LoadingService } from '../../services/loading.service';
import { SettingsService } from 'src/app/services/settings.service';
import {
  LocationPermissionStatus,
  LocationService,
} from 'src/app/services/location.service';
import {
  GIGA_APP_PLUGIN,
  GigaAppPluginType,
} from 'src/app/android/giga-app-android-plugin';
import { RegisterSchoolPageComponent } from './register-school-page.component';

describe('RegisterSchoolPageComponent', () => {
  let component: RegisterSchoolPageComponent;
  let router: jasmine.SpyObj<Router>;
  let locationService: jasmine.SpyObj<LocationService>;
  let plugin: jasmine.SpyObj<
    Pick<GigaAppPluginType, 'requestOnboardingBatteryPrompt'>
  >;
  let geolocation: jasmine.SpyObj<{
    checkPermissions: () => Promise<{ location: string }>;
    requestPermissions: () => Promise<{ location: string }>;
  }>;
  let callOrder: string[];

  const status = (
    foreground: LocationPermissionStatus['foreground'],
    background: boolean,
  ): LocationPermissionStatus => ({ foreground, background });

  function setPlatform(platform: 'android' | 'web' | 'electron') {
    spyOn(Capacitor, 'getPlatform').and.returnValue(platform);
  }

  /** Ticks the consent checkbox and waits for the permission flow to settle. */
  async function tickPrivacyCheckbox() {
    component.isPrivacyChecked = true;
    await (component as any).locationFlowInFlight;
  }

  beforeEach(() => {
    callOrder = [];
    router = jasmine.createSpyObj('Router', ['navigate']);
    locationService = jasmine.createSpyObj('LocationService', [
      'setLocationPermissionAskedStatus',
      'getAndroidLocationPermissionStatus',
      'requestBackgroundLocationAndroid',
      'setLocationFlowActive',
    ]);
    locationService.setLocationFlowActive.and.callFake(async (active) => {
      callOrder.push(`flow:${active}`);
    });
    locationService.getAndroidLocationPermissionStatus.and.resolveTo(
      status('precise', false),
    );
    locationService.requestBackgroundLocationAndroid.and.callFake(async () => {
      callOrder.push('background');
      return status('precise', true);
    });

    plugin = jasmine.createSpyObj('GigaAppPlugin', [
      'requestOnboardingBatteryPrompt',
    ]);
    plugin.requestOnboardingBatteryPrompt.and.callFake(async () => {
      callOrder.push('battery');
    });

    geolocation = jasmine.createSpyObj('Geolocation', [
      'checkPermissions',
      'requestPermissions',
    ]);
    geolocation.checkPermissions.and.resolveTo({ location: 'prompt' });
    geolocation.requestPermissions.and.callFake(async () => {
      callOrder.push('foreground');
      return { location: 'granted' };
    });

    TestBed.configureTestingModule({
      providers: [
        { provide: Router, useValue: router },
        { provide: LocationService, useValue: locationService },
        { provide: GIGA_APP_PLUGIN, useValue: plugin },
        {
          provide: LoadingService,
          useValue: jasmine.createSpyObj('LoadingService', ['present']),
        },
        {
          provide: SettingsService,
          useValue: {
            get: () => ({ code: 'en' }),
            getShell: () => ({}),
          },
        },
        {
          provide: TranslateService,
          useValue: jasmine.createSpyObj('TranslateService', [
            'use',
            'instant',
          ]),
        },
      ],
    });

    component = new RegisterSchoolPageComponent(
      TestBed.inject(LoadingService),
      TestBed.inject(Router),
      TestBed.inject(SettingsService),
      TestBed.inject(TranslateService),
      TestBed.inject(LocationService),
      TestBed.inject(GIGA_APP_PLUGIN),
    );
    (component as any).geolocation = geolocation;
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  describe('on Android', () => {
    beforeEach(() => setPlatform('android'));

    it('requests foreground, then background once, then the battery prompt, with the flow flag set around it', async () => {
      await tickPrivacyCheckbox();

      expect(geolocation.requestPermissions).toHaveBeenCalledTimes(1);
      expect(
        locationService.setLocationPermissionAskedStatus,
      ).toHaveBeenCalledWith(true);
      expect(
        locationService.requestBackgroundLocationAndroid,
      ).toHaveBeenCalledTimes(1);
      expect(plugin.requestOnboardingBatteryPrompt).toHaveBeenCalledTimes(1);
      expect(callOrder).toEqual([
        'flow:true',
        'foreground',
        'flow:true', // restarts the native expiry before the background step
        'background',
        'flow:false',
        'battery',
      ]);
    });

    it('does not ask the foreground permission again when it is already granted, but still asks for background', async () => {
      geolocation.checkPermissions.and.resolveTo({ location: 'granted' });

      await tickPrivacyCheckbox();

      expect(geolocation.requestPermissions).not.toHaveBeenCalled();
      expect(
        locationService.requestBackgroundLocationAndroid,
      ).toHaveBeenCalledTimes(1);
    });

    it('asks for background when only approximate location was granted', async () => {
      locationService.getAndroidLocationPermissionStatus.and.resolveTo(
        status('approximate', false),
      );

      await tickPrivacyCheckbox();

      expect(
        locationService.requestBackgroundLocationAndroid,
      ).toHaveBeenCalledTimes(1);
    });

    it('does not request background when the foreground permission is denied', async () => {
      locationService.getAndroidLocationPermissionStatus.and.resolveTo(
        status('denied', false),
      );

      await tickPrivacyCheckbox();

      expect(
        locationService.requestBackgroundLocationAndroid,
      ).not.toHaveBeenCalled();
      expect(locationService.setLocationFlowActive.calls.allArgs()).toEqual([
        [true],
        [false],
      ]);
      expect(plugin.requestOnboardingBatteryPrompt).toHaveBeenCalledTimes(1);
    });

    it('does not request background when it is already granted', async () => {
      locationService.getAndroidLocationPermissionStatus.and.resolveTo(
        status('precise', true),
      );

      await tickPrivacyCheckbox();

      expect(
        locationService.requestBackgroundLocationAndroid,
      ).not.toHaveBeenCalled();
      expect(plugin.requestOnboardingBatteryPrompt).toHaveBeenCalledTimes(1);
    });

    it('still requests background and continues when the foreground request throws', async () => {
      geolocation.requestPermissions.and.rejectWith(new Error('boom'));
      spyOn(console, 'error');

      await tickPrivacyCheckbox();

      expect(
        locationService.requestBackgroundLocationAndroid,
      ).toHaveBeenCalledTimes(1);
      expect(plugin.requestOnboardingBatteryPrompt).toHaveBeenCalledTimes(1);
    });

    it('continues to the battery prompt and clears the flow flag when the background request rejects', async () => {
      locationService.requestBackgroundLocationAndroid.and.rejectWith(
        new Error('boom'),
      );
      spyOn(console, 'error');

      await tickPrivacyCheckbox();

      expect(locationService.setLocationFlowActive).toHaveBeenCalledWith(
        false,
      );
      expect(plugin.requestOnboardingBatteryPrompt).toHaveBeenCalledTimes(1);
    });

    it('clears the flow flag when reading the status throws', async () => {
      locationService.getAndroidLocationPermissionStatus.and.rejectWith(
        new Error('boom'),
      );
      spyOn(console, 'error');

      await tickPrivacyCheckbox();

      expect(
        locationService.requestBackgroundLocationAndroid,
      ).not.toHaveBeenCalled();
      expect(locationService.setLocationFlowActive).toHaveBeenCalledWith(
        false,
      );
      expect(plugin.requestOnboardingBatteryPrompt).toHaveBeenCalledTimes(1);
    });

    it('survives a failing battery prompt', async () => {
      plugin.requestOnboardingBatteryPrompt.and.rejectWith(new Error('boom'));
      spyOn(console, 'error');

      await expectAsync(tickPrivacyCheckbox()).toBeResolved();
    });

    it('runs the chain once when the checkbox is toggled while a run is in flight', async () => {
      let releaseForeground!: () => void;
      geolocation.requestPermissions.and.returnValue(
        new Promise((resolve) => {
          releaseForeground = () => resolve({ location: 'granted' });
        }),
      );

      component.isPrivacyChecked = true;
      component.isPrivacyChecked = false;
      component.isPrivacyChecked = true;
      const inFlight = (component as any).locationFlowInFlight;
      releaseForeground();
      await inFlight;

      expect(geolocation.checkPermissions).toHaveBeenCalledTimes(1);
      expect(geolocation.requestPermissions).toHaveBeenCalledTimes(1);
      expect(
        locationService.requestBackgroundLocationAndroid,
      ).toHaveBeenCalledTimes(1);
      expect(plugin.requestOnboardingBatteryPrompt).toHaveBeenCalledTimes(1);
    });

    it('does not open the background step again when the checkbox is ticked again later', async () => {
      await tickPrivacyCheckbox();
      component.isPrivacyChecked = false;
      await tickPrivacyCheckbox();

      expect(
        locationService.requestBackgroundLocationAndroid,
      ).toHaveBeenCalledTimes(1);
    });

    it('registration still continues to the country search after a denied foreground permission', async () => {
      geolocation.checkPermissions.and.resolveTo({ location: 'denied' });
      locationService.getAndroidLocationPermissionStatus.and.resolveTo(
        status('denied', false),
      );

      await tickPrivacyCheckbox();
      component.moveToStartTest();

      expect(
        locationService.requestBackgroundLocationAndroid,
      ).not.toHaveBeenCalled();
      expect(plugin.requestOnboardingBatteryPrompt).toHaveBeenCalledTimes(1);
      expect(router.navigate).toHaveBeenCalledOnceWith(['/searchcountry']);
    });

    it('registration still continues when every native location call fails', async () => {
      geolocation.checkPermissions.and.rejectWith(new Error('no geolocation'));
      locationService.getAndroidLocationPermissionStatus.and.rejectWith(
        new Error('plugin missing'),
      );
      plugin.requestOnboardingBatteryPrompt.and.rejectWith(
        new Error('plugin missing'),
      );
      spyOn(console, 'error');

      await tickPrivacyCheckbox();
      component.moveToStartTest();

      expect(locationService.setLocationFlowActive.calls.allArgs()).toEqual([
        [true],
        [false],
      ]);
      expect(router.navigate).toHaveBeenCalledOnceWith(['/searchcountry']);
    });

    it('sets the flow flag before the foreground check and clears it after the last step', async () => {
      geolocation.checkPermissions.and.callFake(async () => {
        callOrder.push('foreground-check');
        return { location: 'prompt' };
      });

      await tickPrivacyCheckbox();

      expect(callOrder[0]).toBe('flow:true');
      expect(callOrder.indexOf('foreground-check')).toBeGreaterThan(0);
      expect(callOrder.lastIndexOf('flow:false')).toBeLessThan(
        callOrder.indexOf('battery'),
      );
    });

    it('does nothing when the checkbox is unticked', () => {
      component.isPrivacyChecked = false;

      expect(geolocation.checkPermissions).not.toHaveBeenCalled();
      expect(locationService.setLocationFlowActive).not.toHaveBeenCalled();
    });
  });

  ['web', 'electron'].forEach((platform) => {
    describe(`on ${platform}`, () => {
      beforeEach(() => setPlatform(platform as 'web' | 'electron'));

      it('makes no plugin call, no prompt and no navigation when the privacy checkbox is ticked', async () => {
        component.isPrivacyChecked = true;
        await Promise.resolve();

        expect((component as any).locationFlowInFlight).toBeNull();
        expect(geolocation.checkPermissions).not.toHaveBeenCalled();
        expect(geolocation.requestPermissions).not.toHaveBeenCalled();
        expect(
          locationService.setLocationPermissionAskedStatus,
        ).not.toHaveBeenCalled();
        expect(locationService.setLocationFlowActive).not.toHaveBeenCalled();
        expect(
          locationService.getAndroidLocationPermissionStatus,
        ).not.toHaveBeenCalled();
        expect(
          locationService.requestBackgroundLocationAndroid,
        ).not.toHaveBeenCalled();
        expect(plugin.requestOnboardingBatteryPrompt).not.toHaveBeenCalled();
        expect(router.navigate).not.toHaveBeenCalled();
      });

      it('still navigates to the country search exactly as before when registration continues', () => {
        component.isPrivacyChecked = true;
        component.moveToStartTest();

        expect(router.navigate).toHaveBeenCalledOnceWith(['/searchcountry']);
        expect(
          locationService.requestBackgroundLocationAndroid,
        ).not.toHaveBeenCalled();
      });
    });
  });
});
