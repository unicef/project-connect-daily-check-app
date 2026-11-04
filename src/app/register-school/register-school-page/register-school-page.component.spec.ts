import { TestBed } from '@angular/core/testing';
import { AlertController, ToastController } from '@ionic/angular';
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
  let alertController: jasmine.SpyObj<AlertController>;
  let toastController: jasmine.SpyObj<ToastController>;
  let alertElement: { present: jasmine.Spy; onDidDismiss: jasmine.Spy };
  let toastElement: { present: jasmine.Spy };
  let callOrder: string[];

  /** English copy, interpolated the way ngx-translate does it, so specs assert real text. */
  const EN: Record<string, string> = {
    'locationPermission.explainerTitle': 'Allow location all the time',
    'locationPermission.explainerMessage':
      'On the next screen, choose "{{label}}", then tap Back to return to Giga Meter.',
    'locationPermission.explainerApproximate':
      'Keep "Use precise location" turned on.',
    'locationPermission.explainerContinue': 'Continue',
    'locationPermission.reminder':
      'You can change this later in Settings. Giga Meter will remind you on the home page.',
  };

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
      'getBackgroundLocationOptionLabelAndroid',
    ]);
    // Default: API 29 and below (no settings page), so the explainer is skipped.
    locationService.getBackgroundLocationOptionLabelAndroid.and.resolveTo(null);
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

    alertElement = {
      present: jasmine.createSpy('alert.present').and.callFake(async () => {
        callOrder.push('alert:present');
      }),
      onDidDismiss: jasmine
        .createSpy('alert.onDidDismiss')
        .and.callFake(async () => {
          callOrder.push('alert:dismissed');
          return { role: 'confirm' };
        }),
    };
    toastElement = {
      present: jasmine.createSpy('toast.present').and.callFake(async () => {
        callOrder.push('toast:present');
      }),
    };
    alertController = jasmine.createSpyObj('AlertController', ['create']);
    alertController.create.and.resolveTo(alertElement as any);
    toastController = jasmine.createSpyObj('ToastController', ['create']);
    toastController.create.and.resolveTo(toastElement as any);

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
        { provide: AlertController, useValue: alertController },
        { provide: ToastController, useValue: toastController },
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

    const translate = TestBed.inject(
      TranslateService,
    ) as jasmine.SpyObj<TranslateService>;
    translate.instant.and.callFake(((key: string, params?: any) =>
      (EN[key] ?? key).replace(
        '{{label}}',
        params?.label ?? '',
      )) as any);

    component = new RegisterSchoolPageComponent(
      TestBed.inject(LoadingService),
      TestBed.inject(Router),
      TestBed.inject(SettingsService),
      TestBed.inject(TranslateService),
      TestBed.inject(LocationService),
      TestBed.inject(GIGA_APP_PLUGIN),
      TestBed.inject(AlertController),
      TestBed.inject(ToastController),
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

    describe('"Allow all the time" explainer and reminder', () => {
      beforeEach(() => {
        locationService.getBackgroundLocationOptionLabelAndroid.and.resolveTo(
          'Allow all the time',
        );
      });

      it('shows the explainer, with the native label interpolated, after the foreground step and before the background request', async () => {
        await tickPrivacyCheckbox();

        expect(alertController.create).toHaveBeenCalledTimes(1);
        const options = alertController.create.calls.mostRecent().args[0]!;
        expect(options.header).toBe('Allow location all the time');
        expect(options.message).toBe(
          'On the next screen, choose "Allow all the time", then tap Back to return to Giga Meter.',
        );
        expect(options.backdropDismiss).toBeFalse();
        expect(options.buttons!.length).toBe(1);
        expect((options.buttons![0] as any).text).toBe('Continue');
        expect(callOrder.indexOf('foreground')).toBeLessThan(
          callOrder.indexOf('alert:present'),
        );
        expect(callOrder.indexOf('alert:dismissed')).toBeLessThan(
          callOrder.indexOf('background'),
        );
      });

      it('uses the device label, not the English text, when the device is in another language', async () => {
        locationService.getBackgroundLocationOptionLabelAndroid.and.resolveTo(
          'Permitir siempre',
        );

        await tickPrivacyCheckbox();

        const message = alertController.create.calls.mostRecent().args[0]!
          .message as string;
        expect(message).toContain('choose "Permitir siempre", then tap Back');
        expect(message).not.toContain('Allow all the time');
      });

      it('falls back to the English "Allow all the time" text when the explainer is built without a label', async () => {
        await (component as any).showBackgroundExplainer(null, false);

        expect(alertController.create.calls.mostRecent().args[0]!.message).toBe(
          'On the next screen, choose "Allow all the time", then tap Back to return to Giga Meter.',
        );
      });

      it('escapes markup in a device-supplied label', async () => {
        locationService.getBackgroundLocationOptionLabelAndroid.and.resolveTo(
          '<img src=x onerror=alert(1)> & co',
        );

        await tickPrivacyCheckbox();

        const message = alertController.create.calls.mostRecent().args[0]!
          .message as string;
        expect(message).not.toContain('<img');
        expect(message).toContain('&lt;img src=x onerror=alert(1)&gt; &amp; co');
      });

      it('skips the explainer and requests background directly when the label is null (API 29 and below)', async () => {
        locationService.getBackgroundLocationOptionLabelAndroid.and.resolveTo(
          null,
        );

        await tickPrivacyCheckbox();

        expect(alertController.create).not.toHaveBeenCalled();
        expect(
          locationService.requestBackgroundLocationAndroid,
        ).toHaveBeenCalledTimes(1);
        expect(callOrder).toEqual([
          'flow:true',
          'foreground',
          'flow:true',
          'background',
          'flow:false',
          'battery',
        ]);
      });

      it('adds the precise-location line only when foreground is approximate-only', async () => {
        locationService.getAndroidLocationPermissionStatus.and.resolveTo(
          status('approximate', false),
        );

        await tickPrivacyCheckbox();

        const message = alertController.create.calls.mostRecent().args[0]!
          .message as string;
        expect(message).toContain('Keep "Use precise location" turned on.');
        expect(message).toContain('choose "Allow all the time"');
      });

      it('leaves the precise-location line out when foreground is precise', async () => {
        await tickPrivacyCheckbox();

        expect(
          alertController.create.calls.mostRecent().args[0]!.message,
        ).not.toContain('Use precise location');
      });

      it('requests background exactly once, and only after the user dismissed the alert', async () => {
        let dismiss!: () => void;
        alertElement.onDidDismiss.and.callFake(
          () =>
            new Promise((resolve) => {
              dismiss = () => {
                callOrder.push('alert:dismissed');
                resolve({ role: 'confirm' });
              };
            }),
        );

        component.isPrivacyChecked = true;
        const inFlight = (component as any).locationFlowInFlight;
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(alertElement.present).toHaveBeenCalledTimes(1);
        expect(
          locationService.requestBackgroundLocationAndroid,
        ).not.toHaveBeenCalled();

        dismiss();
        await inFlight;

        expect(
          locationService.requestBackgroundLocationAndroid,
        ).toHaveBeenCalledTimes(1);
        expect(callOrder.indexOf('alert:dismissed')).toBeLessThan(
          callOrder.indexOf('background'),
        );
      });

      it('keeps refreshing the flow flag while the alert stays open, and stops once it is dismissed', async () => {
        jasmine.clock().install();

        try {
          let dismiss!: () => void;
          alertElement.onDidDismiss.and.callFake(
            () => new Promise((resolve) => (dismiss = () => resolve({}))),
          );

          component.isPrivacyChecked = true;
          const inFlight = (component as any).locationFlowInFlight;
          for (let i = 0; i < 30; i++) await Promise.resolve();

          expect(alertElement.present).toHaveBeenCalledTimes(1);
          const before = locationService.setLocationFlowActive.calls.count();

          jasmine.clock().tick(90_000);

          // 30 s refresh interval: three refreshes in 90 s, all "true".
          const refreshes = locationService.setLocationFlowActive.calls
            .allArgs()
            .slice(before);
          expect(refreshes).toEqual([[true], [true], [true]]);

          dismiss();
          await inFlight;
          const afterDismiss = locationService.setLocationFlowActive.calls.count();

          jasmine.clock().tick(120_000);

          expect(locationService.setLocationFlowActive.calls.count()).toBe(
            afterDismiss,
          );
          expect(
            locationService.setLocationFlowActive.calls.mostRecent().args,
          ).toEqual([false]);
        } finally {
          jasmine.clock().uninstall();
        }
      });

      it('sets the flow flag again right after the alert is dismissed and still clears it at the end', async () => {
        await tickPrivacyCheckbox();

        expect(callOrder).toEqual([
          'flow:true',
          'foreground',
          'alert:present',
          'alert:dismissed',
          'flow:true',
          'background',
          'flow:false',
          'battery',
        ]);
      });

      it('clears the flow flag when the explainer cannot be dismissed cleanly', async () => {
        alertElement.onDidDismiss.and.rejectWith(new Error('boom'));
        spyOn(console, 'error');

        await tickPrivacyCheckbox();

        expect(locationService.setLocationFlowActive).toHaveBeenCalledWith(
          false,
        );
        expect(plugin.requestOnboardingBatteryPrompt).toHaveBeenCalledTimes(1);
      });

      it('still requests background and continues when the alert fails to present', async () => {
        alertElement.present.and.rejectWith(new Error('overlay failed'));
        spyOn(console, 'error');

        await tickPrivacyCheckbox();
        component.moveToStartTest();

        expect(
          locationService.requestBackgroundLocationAndroid,
        ).toHaveBeenCalledTimes(1);
        expect(plugin.requestOnboardingBatteryPrompt).toHaveBeenCalledTimes(1);
        expect(router.navigate).toHaveBeenCalledOnceWith(['/searchcountry']);
      });

      it('still requests background when the alert cannot even be created', async () => {
        alertController.create.and.rejectWith(new Error('no overlay'));
        spyOn(console, 'error');

        await tickPrivacyCheckbox();

        expect(
          locationService.requestBackgroundLocationAndroid,
        ).toHaveBeenCalledTimes(1);
      });

      it('still requests background when reading the native label fails unexpectedly', async () => {
        locationService.getBackgroundLocationOptionLabelAndroid.and.rejectWith(
          new Error('boom'),
        );
        spyOn(console, 'error');

        await tickPrivacyCheckbox();

        expect(alertController.create).not.toHaveBeenCalled();
        expect(plugin.requestOnboardingBatteryPrompt).toHaveBeenCalledTimes(1);
        expect(locationService.setLocationFlowActive).toHaveBeenCalledWith(
          false,
        );
      });

      it('shows no explainer when background is already granted', async () => {
        locationService.getAndroidLocationPermissionStatus.and.resolveTo(
          status('precise', true),
        );

        await tickPrivacyCheckbox();

        expect(
          locationService.getBackgroundLocationOptionLabelAndroid,
        ).not.toHaveBeenCalled();
        expect(alertController.create).not.toHaveBeenCalled();
        expect(toastController.create).not.toHaveBeenCalled();
      });

      it('shows no explainer, no background request and no toast when foreground is denied, and registration continues', async () => {
        geolocation.requestPermissions.and.resolveTo({ location: 'denied' });
        locationService.getAndroidLocationPermissionStatus.and.resolveTo(
          status('denied', false),
        );

        await tickPrivacyCheckbox();
        component.moveToStartTest();

        expect(
          locationService.getBackgroundLocationOptionLabelAndroid,
        ).not.toHaveBeenCalled();
        expect(alertController.create).not.toHaveBeenCalled();
        expect(
          locationService.requestBackgroundLocationAndroid,
        ).not.toHaveBeenCalled();
        expect(toastController.create).not.toHaveBeenCalled();
        expect(locationService.setLocationFlowActive.calls.allArgs()).toEqual([
          [true],
          [false],
        ]);
        expect(router.navigate).toHaveBeenCalledOnceWith(['/searchcountry']);
      });

      it('does not show the explainer a second time when the checkbox is ticked again', async () => {
        await tickPrivacyCheckbox();
        component.isPrivacyChecked = false;
        await tickPrivacyCheckbox();

        expect(alertController.create).toHaveBeenCalledTimes(1);
      });

      it('presents no alert or toast once the page is destroyed', async () => {
        locationService.requestBackgroundLocationAndroid.and.resolveTo(
          status('precise', false),
        );
        component.ngOnDestroy();

        await tickPrivacyCheckbox();

        expect(alertController.create).not.toHaveBeenCalled();
        expect(toastController.create).not.toHaveBeenCalled();
        expect(locationService.setLocationFlowActive).toHaveBeenCalledWith(
          false,
        );
      });

      it('shows no toast when the page is destroyed while the alert is open', async () => {
        locationService.requestBackgroundLocationAndroid.and.resolveTo(
          status('precise', false),
        );
        alertElement.onDidDismiss.and.callFake(async () => {
          component.ngOnDestroy();
          return { role: 'confirm' };
        });

        await tickPrivacyCheckbox();

        expect(toastController.create).not.toHaveBeenCalled();
        expect(plugin.requestOnboardingBatteryPrompt).toHaveBeenCalledTimes(1);
      });

      describe('reminder toast', () => {
        it('is shown when background is still not granted after the user returns, and registration continues', async () => {
          locationService.requestBackgroundLocationAndroid.and.callFake(
            async () => {
              callOrder.push('background');
              return status('precise', false);
            },
          );

          await tickPrivacyCheckbox();
          component.moveToStartTest();

          expect(toastController.create).toHaveBeenCalledTimes(1);
          const options = toastController.create.calls.mostRecent().args[0]!;
          expect(options.message).toBe(
            'You can change this later in Settings. Giga Meter will remind you on the home page.',
          );
          expect(options.duration).toBeGreaterThanOrEqual(3000);
          expect(options.duration).toBeLessThanOrEqual(8000);
          expect(toastElement.present).toHaveBeenCalledTimes(1);
          expect(callOrder.indexOf('background')).toBeLessThan(
            callOrder.indexOf('toast:present'),
          );
          expect(plugin.requestOnboardingBatteryPrompt).toHaveBeenCalledTimes(1);
          expect(router.navigate).toHaveBeenCalledOnceWith(['/searchcountry']);
        });

        it('is shown once, never looping back into the request, when the user still declines', async () => {
          locationService.requestBackgroundLocationAndroid.and.resolveTo(
            status('precise', false),
          );

          await tickPrivacyCheckbox();

          expect(
            locationService.requestBackgroundLocationAndroid,
          ).toHaveBeenCalledTimes(1);
          expect(alertController.create).toHaveBeenCalledTimes(1);
          expect(toastController.create).toHaveBeenCalledTimes(1);
        });

        it('is also shown on API 29 and below (no explainer) when the dialog was declined', async () => {
          locationService.getBackgroundLocationOptionLabelAndroid.and.resolveTo(
            null,
          );
          locationService.requestBackgroundLocationAndroid.and.resolveTo(
            status('precise', false),
          );

          await tickPrivacyCheckbox();

          expect(alertController.create).not.toHaveBeenCalled();
          expect(toastController.create).toHaveBeenCalledTimes(1);
        });

        it('is not shown when background was granted', async () => {
          await tickPrivacyCheckbox();

          expect(toastController.create).not.toHaveBeenCalled();
        });

        it('does not stop registration when the toast fails to present', async () => {
          locationService.requestBackgroundLocationAndroid.and.resolveTo(
            status('precise', false),
          );
          toastElement.present.and.rejectWith(new Error('overlay failed'));
          spyOn(console, 'error');

          await tickPrivacyCheckbox();

          expect(plugin.requestOnboardingBatteryPrompt).toHaveBeenCalledTimes(1);
          expect(locationService.setLocationFlowActive).toHaveBeenCalledWith(
            false,
          );
        });
      });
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
        expect(
          locationService.getBackgroundLocationOptionLabelAndroid,
        ).not.toHaveBeenCalled();
        expect(alertController.create).not.toHaveBeenCalled();
        expect(toastController.create).not.toHaveBeenCalled();
        expect(router.navigate).not.toHaveBeenCalled();
      });

      it('never presents the explainer or the reminder even if they are called directly', async () => {
        await (component as any).showBackgroundExplainer('Allow all the time', true);
        await (component as any).showBackgroundReminder();

        expect(alertController.create).not.toHaveBeenCalled();
        expect(toastController.create).not.toHaveBeenCalled();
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
