import { ComponentFixture, TestBed, waitForAsync } from '@angular/core/testing';
import { IonicModule } from '@ionic/angular';
import { Router } from '@angular/router';
import { Capacitor } from '@capacitor/core';
import { StarttestPage } from './starttest.page';
import { RouterTestingModule } from '@angular/router/testing';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { Network } from '@awesome-cordova-plugins/network/ngx';
import { TranslateModule } from '@ngx-translate/core';
import { provideHttpClient, withInterceptorsFromDi } from '@angular/common/http';
import { GIGA_APP_PLUGIN } from '../android/giga-app-android-plugin';
import { LocationService } from '../services/location.service';

describe('StarttestPage', () => {
  let component: StarttestPage;
  let fixture: ComponentFixture<StarttestPage>;

  beforeEach(waitForAsync(() => {
    TestBed.configureTestingModule({
    declarations: [StarttestPage],
    imports: [IonicModule.forRoot(), RouterTestingModule, TranslateModule.forRoot()],
    providers: [
        Network,
        provideHttpClient(withInterceptorsFromDi()),
        provideHttpClientTesting()
    ]
}).compileComponents();

    fixture = TestBed.createComponent(StarttestPage);
    component = fixture.componentInstance;
    fixture.detectChanges();
  }));

  it('should create', () => {
    expect(component).toBeTruthy();
  });
});

describe('StarttestPage location permission banner', () => {
  type FakePlugin = {
    getLocationPermissionStatus: jasmine.Spy;
    requestBackgroundLocation: jasmine.Spy;
    setLocationFlowActive: jasmine.Spy;
  };

  let component: StarttestPage;
  let fixture: ComponentFixture<StarttestPage>;
  let plugin: FakePlugin;
  let geolocation: {
    checkPermissions: jasmine.Spy;
    requestPermissions: jasmine.Spy;
  };
  let locationService: LocationService;
  let navigateSpy: jasmine.Spy;

  const PRECISE_AND_BACKGROUND = { foreground: 'precise', background: true };

  function setPlatform(platform: 'android' | 'web' | 'electron') {
    spyOn(Capacitor, 'getPlatform').and.returnValue(platform);
  }

  /** Runs the banner check as Android with the given Geolocation and native states. */
  async function checkOnAndroid(
    geoLocation: 'granted' | 'denied' | 'prompt' | 'prompt-with-rationale',
    nativeStatus: { foreground: string; background: boolean },
    asked = true,
  ) {
    setPlatform('android');
    spyOn(locationService, 'getLocationPermissionAskedStatus').and.returnValue(asked);
    spyOn(locationService, 'setLocationPermissionAskedStatus');
    geolocation.checkPermissions.and.resolveTo({ location: geoLocation });
    plugin.getLocationPermissionStatus.and.resolveTo(nativeStatus);
    await component.checkLocationPermissionOnInit();
  }

  beforeEach(waitForAsync(() => {
    plugin = {
      getLocationPermissionStatus: jasmine.createSpy('getLocationPermissionStatus'),
      requestBackgroundLocation: jasmine.createSpy('requestBackgroundLocation'),
      setLocationFlowActive: jasmine.createSpy('setLocationFlowActive'),
    };
    geolocation = {
      checkPermissions: jasmine.createSpy('checkPermissions'),
      requestPermissions: jasmine.createSpy('requestPermissions'),
    };

    TestBed.configureTestingModule({
      declarations: [StarttestPage],
      imports: [IonicModule.forRoot(), RouterTestingModule, TranslateModule.forRoot()],
      providers: [
        Network,
        provideHttpClient(withInterceptorsFromDi()),
        provideHttpClientTesting(),
        { provide: GIGA_APP_PLUGIN, useValue: plugin },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(StarttestPage);
    component = fixture.componentInstance;
    locationService = TestBed.inject(LocationService);
    navigateSpy = spyOn(TestBed.inject(Router), 'navigate');
    (component as any).geolocation = geolocation;
    fixture.detectChanges();
    // Ignore anything triggered while the page initialised (web platform).
    navigateSpy.calls.reset();
    plugin.getLocationPermissionStatus.calls.reset();
  }));

  afterEach(() => fixture.destroy());

  it('hides the banner when precise and background location are granted', async () => {
    await checkOnAndroid('granted', PRECISE_AND_BACKGROUND);

    expect(component.showLocationPermissionMessage).toBeFalse();
    expect(component.locationPermissionMessageKey).toBe('');
    expect(locationService.setLocationPermissionAskedStatus).toHaveBeenCalledWith(true);
  });

  it('shows the background message for a foreground-only grant', async () => {
    await checkOnAndroid('granted', { foreground: 'precise', background: false });

    expect(component.showLocationPermissionMessage).toBeTrue();
    expect(component.locationPermissionMessageKey).toBe('locationPermission.backgroundMissing');
  });

  it('shows the approximate message for an approximate-only grant', async () => {
    await checkOnAndroid('granted', { foreground: 'approximate', background: true });

    expect(component.showLocationPermissionMessage).toBeTrue();
    expect(component.locationPermissionMessageKey).toBe('locationPermission.approximate');
  });

  it('shows the approximate message when Capacitor reports denied but the native status is approximate', async () => {
    await checkOnAndroid('denied', { foreground: 'approximate', background: false });

    expect(component.showLocationPermissionMessage).toBeTrue();
    expect(component.locationPermissionMessageKey).toBe('locationPermission.approximate');
  });

  it('shows the denied message when location is denied', async () => {
    await checkOnAndroid('denied', { foreground: 'denied', background: false });

    expect(component.showLocationPermissionMessage).toBeTrue();
    expect(component.locationPermissionDenied).toBeTrue();
    expect(component.locationPermissionMessageKey).toBe('locationPermission.denied');
  });

  it('shows the banner when the native plugin call throws', async () => {
    setPlatform('android');
    spyOn(locationService, 'getLocationPermissionAskedStatus').and.returnValue(true);
    spyOn(locationService, 'setLocationPermissionAskedStatus');
    spyOn(console, 'warn');
    geolocation.checkPermissions.and.resolveTo({ location: 'granted' });
    plugin.getLocationPermissionStatus.and.rejectWith(new Error('not implemented'));

    await component.checkLocationPermissionOnInit();

    expect(component.showLocationPermissionMessage).toBeTrue();
    expect(component.locationPermissionMessageKey).toBe('locationPermission.denied');
  });

  it('shows the services-off message when the permission check fails', async () => {
    setPlatform('android');
    spyOn(locationService, 'getLocationPermissionAskedStatus').and.returnValue(true);
    spyOn(console, 'error');
    geolocation.checkPermissions.and.rejectWith(new Error('Location services are not enabled'));

    await component.checkLocationPermissionOnInit();

    expect(component.showLocationPermissionMessage).toBeTrue();
    expect(component.locationServicesDisabled).toBeTrue();
    expect(component.locationPermissionMessageKey).toBe('locationPermission.servicesOff');
  });

  it('keeps the "only if asked" gating: no banner when the permission was never asked and is denied', async () => {
    await checkOnAndroid('denied', { foreground: 'denied', background: false }, false);

    expect(component.showLocationPermissionMessage).toBeFalse();
  });

  it('shows the banner for an existing install that was granted foreground before the flag existed', async () => {
    await checkOnAndroid('granted', { foreground: 'precise', background: false }, false);

    expect(locationService.setLocationPermissionAskedStatus).toHaveBeenCalledWith(true);
    expect(component.showLocationPermissionMessage).toBeTrue();
    expect(component.locationPermissionMessageKey).toBe('locationPermission.backgroundMissing');
  });

  it('hides the banner when the check runs again after the user granted background in Settings', async () => {
    await checkOnAndroid('granted', { foreground: 'precise', background: false });
    expect(component.showLocationPermissionMessage).toBeTrue();

    plugin.getLocationPermissionStatus.and.resolveTo(PRECISE_AND_BACKGROUND);
    await component.checkLocationPermissionOnInit();

    expect(component.showLocationPermissionMessage).toBeFalse();
    expect(component.locationPermissionMessageKey).toBe('');
  });

  it('lets a newer check win over an older one that is still waiting for the native layer', async () => {
    setPlatform('android');
    spyOn(locationService, 'getLocationPermissionAskedStatus').and.returnValue(true);
    spyOn(locationService, 'setLocationPermissionAskedStatus');
    geolocation.checkPermissions.and.resolveTo({ location: 'granted' });
    let resolveStale!: (value: unknown) => void;
    plugin.getLocationPermissionStatus.and.returnValues(
      new Promise((resolve) => (resolveStale = resolve)),
      Promise.resolve(PRECISE_AND_BACKGROUND),
    );

    const stale = component.checkLocationPermissionOnInit();
    await Promise.resolve();
    await component.checkLocationPermissionOnInit();
    resolveStale({ foreground: 'precise', background: false });
    await stale;

    expect(component.showLocationPermissionMessage).toBeFalse();
  });

  it('does not add a system prompt when the permission was already asked', async () => {
    await checkOnAndroid('prompt', { foreground: 'denied', background: false });

    expect(geolocation.requestPermissions).not.toHaveBeenCalled();
    expect(plugin.requestBackgroundLocation).not.toHaveBeenCalled();
  });

  it('removes the app state listener on destroy', () => {
    const remove = jasmine.createSpy('remove');
    (component as any).appStateChangeListener = { remove };

    component.ngOnDestroy();

    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('does not touch the banner when a pending check finishes after the page is destroyed', async () => {
    setPlatform('android');
    spyOn(locationService, 'getLocationPermissionAskedStatus').and.returnValue(true);
    spyOn(locationService, 'setLocationPermissionAskedStatus');
    geolocation.checkPermissions.and.resolveTo({ location: 'granted' });
    let resolveStatus!: (value: unknown) => void;
    plugin.getLocationPermissionStatus.and.returnValue(
      new Promise((resolve) => (resolveStatus = resolve)),
    );

    const pending = component.checkLocationPermissionOnInit();
    await Promise.resolve();
    component.ngOnDestroy();
    resolveStatus({ foreground: 'precise', background: false });
    await pending;

    expect(component.showLocationPermissionMessage).toBeFalse();
  });

  it('prompts once for foreground location only when it was never asked and is promptable, then applies the native status', async () => {
    setPlatform('android');
    spyOn(locationService, 'getLocationPermissionAskedStatus').and.returnValue(false);
    spyOn(locationService, 'setLocationPermissionAskedStatus');
    geolocation.checkPermissions.and.resolveTo({ location: 'prompt' });
    geolocation.requestPermissions.and.resolveTo({ location: 'granted' });
    plugin.getLocationPermissionStatus.and.resolveTo({ foreground: 'precise', background: false });

    await component.checkLocationPermissionOnInit();

    expect(geolocation.requestPermissions).toHaveBeenCalledTimes(1);
    expect(plugin.requestBackgroundLocation).not.toHaveBeenCalled();
    expect(component.locationPermissionMessageKey).toBe('locationPermission.backgroundMissing');
  });

  describe('app state listener (real Capacitor App web plugin, driven by document visibility)', () => {
    const settle = () => new Promise((resolve) => setTimeout(resolve));

    function setDocumentHidden(hidden: boolean) {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
      document.dispatchEvent(new Event('visibilitychange'));
    }

    beforeEach(async () => {
      await settle(); // let the listeners registered by ngOnInit settle
    });

    afterEach(() => {
      delete (document as any).hidden; // restore the prototype getter
    });

    it('re-checks the location permission when the app returns to the foreground, not when it goes to the background', async () => {
      const check = spyOn(component, 'checkLocationPermissionOnInit').and.resolveTo();
      spyOn(component as any, 'checkBatteryOptimizationNotice').and.resolveTo();

      setDocumentHidden(true);
      expect(check).not.toHaveBeenCalled();

      setDocumentHidden(false);
      expect(check).toHaveBeenCalledTimes(1);
    });

    it('banner clears after returning from Settings with background granted', async () => {
      await checkOnAndroid('granted', { foreground: 'precise', background: false });
      expect(component.showLocationPermissionMessage).toBeTrue();
      spyOn(component as any, 'checkBatteryOptimizationNotice').and.resolveTo();

      plugin.getLocationPermissionStatus.and.resolveTo(PRECISE_AND_BACKGROUND);
      setDocumentHidden(false);
      await settle();

      expect(component.showLocationPermissionMessage).toBeFalse();
      expect(component.locationPermissionMessageKey).toBe('');
    });

    it('removes the listener on destroy', async () => {
      component.ngOnDestroy();
      const check = spyOn(component, 'checkLocationPermissionOnInit').and.resolveTo();

      setDocumentHidden(false);

      expect(check).not.toHaveBeenCalled();
    });

    it('removes the listener at once when the page was destroyed while addListener was pending', async () => {
      component.ngOnDestroy(); // removes the listener registered by ngOnInit
      (component as any).isDestroyed = false;
      (component as any).appStateChangeListener = undefined;
      const check = spyOn(component, 'checkLocationPermissionOnInit').and.resolveTo();

      const registered = component.handleAppStateChange();
      component.ngOnDestroy(); // destroyed before addListener resolved
      await registered;

      expect((component as any).appStateChangeListener).toBeUndefined();
      setDocumentHidden(false);
      expect(check).not.toHaveBeenCalled();
    });
  });

  it('renders the translation keys for the banner text and the button on Android', () => {
    setPlatform('android');
    component.showLocationPermissionMessage = true;
    component.locationPermissionMessageKey = 'locationPermission.backgroundMissing';

    fixture.detectChanges();

    const card: HTMLElement | null = fixture.nativeElement.querySelector('.location-permission-card');
    expect(card).not.toBeNull();
    expect(card!.textContent).toContain('locationPermission.backgroundMissing');
    expect(card!.textContent).toContain('locationPermission.openSettings');
    expect(card!.textContent).not.toContain('Location permission is denied');
  });

  it('does not render the banner on a non-Android platform even when the flag is set', () => {
    setPlatform('web');
    component.showLocationPermissionMessage = true;
    component.locationPermissionMessageKey = 'locationPermission.denied';

    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('.location-permission-card')).toBeNull();
  });

  ['web', 'electron'].forEach((platform) => {
    it(`${platform}: no plugin call, no prompt, no banner, no navigation`, async () => {
      setPlatform(platform as 'web' | 'electron');
      component.showLocationPermissionMessage = true;
      component.locationPermissionMessageKey = 'locationPermission.denied';

      await component.checkLocationPermissionOnInit();

      expect(geolocation.checkPermissions).not.toHaveBeenCalled();
      expect(geolocation.requestPermissions).not.toHaveBeenCalled();
      expect(plugin.getLocationPermissionStatus).not.toHaveBeenCalled();
      expect(plugin.requestBackgroundLocation).not.toHaveBeenCalled();
      expect(plugin.setLocationFlowActive).not.toHaveBeenCalled();
      expect(component.showLocationPermissionMessage).toBeFalse();
      expect(component.isNativeApp()).toBeFalse();
      expect(navigateSpy).not.toHaveBeenCalled();
    });
  });
});
