import { ComponentFixture, TestBed, waitForAsync } from '@angular/core/testing';
import { IonicModule } from '@ionic/angular';
import { RouterTestingModule } from '@angular/router/testing';
import { provideHttpClient, withInterceptorsFromDi } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';

import { TestDetailComponent } from './test-detail.component';
import { SharedService } from 'src/app/services/shared-service.service';
import { StorageService } from 'src/app/services/storage.service';
import { HistoryService } from 'src/app/services/history.service';
import { CountryService } from 'src/app/services/country.service';
import { LocationService } from 'src/app/services/location.service';
import { SettingsService } from 'src/app/services/settings.service';
import { Router } from '@angular/router';
import { TranslateModule } from '@ngx-translate/core';
import { of } from 'rxjs';

describe('TestDetailComponent', () => {
  let component: TestDetailComponent;
  let fixture: ComponentFixture<TestDetailComponent>;

  beforeEach(waitForAsync(() => {
    // The template renders `school.name`, and ngOnInit only fills `school`
    // when a registration is stored. Seed one so the first render has data.
    localStorage.setItem('schoolId', 'ext-1');
    localStorage.setItem(
      'schoolInfo',
      JSON.stringify({ name: 'Spain Test School 01', country: 'ES' })
    );

    TestBed.configureTestingModule({
      declarations: [TestDetailComponent],
      imports: [IonicModule.forRoot(), RouterTestingModule],
      providers: [
        provideHttpClient(withInterceptorsFromDi()),
        provideHttpClientTesting(),
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(TestDetailComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  }));

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('shows when the registration saved no readable school', () => {
    localStorage.setItem('schoolInfo', 'undefined');
    const withoutSchool = TestBed.createComponent(TestDetailComponent);

    expect(() => withoutSchool.detectChanges()).not.toThrow();
    expect(withoutSchool.componentInstance.school).toBeNull();
  });

  it('reloads the table when the history changes while it is open', () => {
    const loadData = spyOn(component, 'loadData');
    TestBed.inject(SharedService).broadcast('history:measurement:change');
    expect(loadData).toHaveBeenCalled();
  });

  it('stops listening once destroyed', () => {
    const loadData = spyOn(component, 'loadData');
    fixture.destroy();
    TestBed.inject(SharedService).broadcast('history:measurement:change');
    expect(loadData).not.toHaveBeenCalled();
  });

  afterEach(() => {
    localStorage.clear();
    TestBed.resetTestingModule();
  });
});

describe('TestDetailComponent measurements table', () => {
  let component: TestDetailComponent;
  let fixture: ComponentFixture<TestDetailComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      declarations: [TestDetailComponent],
      imports: [TranslateModule.forRoot()],
      providers: [
        {
          provide: StorageService,
          useValue: {
            get: (key: string) =>
              key === 'schoolId'
                ? 'school-1'
                : key === 'schoolInfo'
                  ? JSON.stringify({ name: 'Test School', country: 'ES' })
                  : null,
          },
        },
        {
          provide: HistoryService,
          useValue: {
            get: () => ({
              measurements: [
                {
                  timestamp: 2000,
                  provider: 'cloudflare',
                  results: {
                    summary: { download: 10485760, upload: 2097152, latency: 22 },
                  },
                  serverInformation: { city: 'London' },
                  accessInformation: { org: 'BT' },
                  uploaded: false,
                  uuid: 'b',
                  version: 1,
                  Notes: 'manual',
                  dataUsage: {},
                },
                {
                  timestamp: 1000,
                  provider: 'mlab',
                  results: {
                    'NDTResult.S2C': {
                      LastClientMeasurement: { MeanClientMbps: 10 },
                      LastServerMeasurement: { BBRInfo: { MinRTT: 20000 } },
                    },
                    'NDTResult.C2S': {
                      LastClientMeasurement: { MeanClientMbps: 5 },
                      LastServerMeasurement: { BBRInfo: { MinRTT: 22000 } },
                    },
                  },
                  mlabInformation: { label: 'Madrid' },
                  accessInformation: { org: 'Telecom' },
                  uploaded: false,
                  uuid: 'a',
                  version: 1,
                  Notes: 'manual',
                  dataUsage: {},
                },
              ],
            }),
          },
        },
        {
          provide: CountryService,
          useValue: {
            getPcdcCountryByCode: () => of([{ name: 'Spain' }]),
          },
        },
        { provide: LocationService, useValue: { getSavedGeolocation: () => null } },
        {
          provide: SettingsService,
          useValue: { openExternalUrl: () => {} },
        },
        { provide: Router, useValue: { events: of() } },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(TestDetailComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('should not render top ISP/server metadata block', () => {
    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelector('.horizontal-list')).toBeNull();
  });

  it('should sort by protocol when header clicked', () => {
    component.onSortColumn('protocol');
    expect(component.sortKey).toBe('protocol');
    expect(component.measurementsData[0].protocolLabel).toBe('Cloudflare');
    component.onSortColumn('protocol');
    expect(component.measurementsData[0].protocolLabel).toBe('Ndt 7');
  });
});
