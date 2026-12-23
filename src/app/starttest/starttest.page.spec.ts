import { ComponentFixture, TestBed, waitForAsync } from '@angular/core/testing';
import { IonicModule } from '@ionic/angular';
import { StarttestPage } from './starttest.page';
import { RouterTestingModule } from '@angular/router/testing';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { Network } from '@awesome-cordova-plugins/network/ngx';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { provideHttpClient, withInterceptorsFromDi } from '@angular/common/http';
import { NetworkService } from '../services/network.service';
import { SharedService } from '../services/shared-service.service';
import { SettingsService } from '../services/settings.service';
import { HistoryService } from '../services/history.service';
import { StorageService } from '../services/storage.service';
import { ActivatedRoute, Router } from '@angular/router';
import { of } from 'rxjs';
import { NO_ERRORS_SCHEMA } from '@angular/core';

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
        provideHttpClientTesting(),
        // The IP lookup's request time limit is a timer, which waitForAsync
        // would wait for; an answer that never comes leaves none.
        {
          provide: NetworkService,
          useValue: { getNetInfo: () => new Promise(() => undefined) },
        },
    ]
}).compileComponents();
    // Same for the protocol config request.
    spyOn(TestBed.inject(SettingsService), 'getProtocolConfig').and.returnValue(
      new Promise(() => undefined)
    );

    fixture = TestBed.createComponent(StarttestPage);
    component = fixture.componentInstance;
    fixture.detectChanges();
  }));

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('reloads the Ping tile when a ping is stored, until the page is gone', () => {
    // Pings are stored while the window sits in the tray, and nothing enters
    // the page again when it is shown.
    const load = spyOn(component, 'loadLatestPingResult').and.resolveTo();
    const sharedService = TestBed.inject(SharedService);

    sharedService.broadcast('ping:saved');
    expect(load).toHaveBeenCalledTimes(1);

    fixture.destroy();
    sharedService.broadcast('ping:saved');
    expect(load).toHaveBeenCalledTimes(1);
  });

  describe('getStatusMessage', () => {
    // No translation loader is set up, so instant() returns the key itself.
    it('says the test is being prepared while it is starting', () => {
      component.currentState = 'Starting';
      expect(component.getStatusMessage()).toBe('startTest.preparingTest');
    });

    it('shows nothing once the download has started', () => {
      component.currentState = 'Starting';
      component.downloadStarted = true;
      expect(component.getStatusMessage()).toBeNull();
    });

    it('shows the current step between starting and the download', () => {
      component.currentState = 'Finding servers...';
      expect(component.getStatusMessage()).toBe('Finding servers...');
    });

    it('shows nothing when the test is completed or idle', () => {
      component.currentState = 'Completed';
      expect(component.getStatusMessage()).toBeNull();
      component.currentState = undefined;
      expect(component.getStatusMessage()).toBeNull();
    });
  });
});

describe('StarttestPage with several providers', () => {
  let component: StarttestPage;
  let fixture: ComponentFixture<StarttestPage>;

  const settingsSpy = jasmine.createSpyObj('SettingsService', [
    'get',
    'getProtocolConfig',
    'openExternalUrl',
  ]);
  settingsSpy.getProtocolConfig.and.resolveTo({
    measurementProviders: ['mlab', 'cloudflare'],
    betweenTestsDelaySec: 5,
    configSource: 'default',
  });

  const historySpy = jasmine.createSpyObj('HistoryService', ['get']);
  historySpy.get.and.returnValue({ measurements: [] });

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      declarations: [StarttestPage],
      imports: [IonicModule.forRoot(), TranslateModule.forRoot()],
      schemas: [NO_ERRORS_SCHEMA],
      providers: [
        Network,
        provideHttpClient(withInterceptorsFromDi()),
        provideHttpClientTesting(),
        {
          provide: NetworkService,
          useValue: { getNetInfo: () => new Promise(() => undefined) },
        },
        { provide: SettingsService, useValue: settingsSpy },
        { provide: HistoryService, useValue: historySpy },
        {
          provide: StorageService,
          useValue: {
            get: (key: string) =>
              key === 'schoolId'
                ? 'school-1'
                : key === 'schoolInfo'
                  ? JSON.stringify({ name: 'Test', country: 'ES' })
                  : null,
            getFirstTimeVisit: () => false,
            isRecentRegistration: () => false,
          },
        },
        { provide: ActivatedRoute, useValue: { params: of({}) } },
        { provide: Router, useValue: { navigate: () => {} } },
        TranslateService,
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(StarttestPage);
    component = fixture.componentInstance;
    await component.loadProtocolConfig();
    fixture.detectChanges();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('should show both-provider segment when mode is both', () => {
    expect(component.showBothProviders).toBeTrue();
  });

  it('should return unified docs translation key', () => {
    component.selectedProvider = 'mlab';
    expect(component.getProviderDocsTranslationKey()).toBe(
      'startTest.aboutYourMeasurements'
    );
    component.selectedProvider = 'cloudflare';
    expect(component.getProviderDocsTranslationKey()).toBe(
      'startTest.aboutYourMeasurements'
    );
  });
});
