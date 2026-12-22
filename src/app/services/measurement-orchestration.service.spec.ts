import { TestBed, fakeAsync, tick } from '@angular/core/testing';
import { MeasurementOrchestrationService } from './measurement-orchestration.service';
import { SettingsService } from './settings.service';
import { MeasurementClientService } from './measurement-client.service';
import { CloudflareMeasurementService } from './measurment-cloudflare-client.service';
import { SharedService } from './shared-service.service';
import { MeasurementRunOutcome } from './measurement.types';
import { PingService } from './ping.service';
import { SyncService } from './sync.service';

describe('MeasurementOrchestrationService', () => {
  let service: MeasurementOrchestrationService;
  let settingsService: jasmine.SpyObj<SettingsService>;
  let mlabService: jasmine.SpyObj<MeasurementClientService>;
  let cloudflareService: jasmine.SpyObj<CloudflareMeasurementService>;
  let sharedService: jasmine.SpyObj<SharedService>;
  let pingService: jasmine.SpyObj<PingService>;
  let syncService: jasmine.SpyObj<SyncService>;

  const successMlab: MeasurementRunOutcome = {
    provider: 'mlab',
    status: 'success',
  };
  const failureMlab: MeasurementRunOutcome = {
    provider: 'mlab',
    status: 'failure',
    error: 'mlab failed',
  };
  const successCloudflare: MeasurementRunOutcome = {
    provider: 'cloudflare',
    status: 'success',
  };
  const failureCloudflare: MeasurementRunOutcome = {
    provider: 'cloudflare',
    status: 'failure',
    error: 'cloudflare failed',
  };

  beforeEach(() => {
    settingsService = jasmine.createSpyObj('SettingsService', ['getProtocolConfig']);
    mlabService = jasmine.createSpyObj('MeasurementClientService', [
      'runToCompletion',
    ]);
    cloudflareService = jasmine.createSpyObj('CloudflareMeasurementService', [
      'runToCompletion',
    ]);
    sharedService = jasmine.createSpyObj('SharedService', ['broadcast']);
    pingService = jasmine.createSpyObj('PingService', ['pingBeforeSpeedTest']);
    pingService.pingBeforeSpeedTest.and.resolveTo();
    syncService = jasmine.createSpyObj('SyncService', ['syncPingResults']);
    syncService.syncPingResults.and.resolveTo();

    TestBed.configureTestingModule({
      providers: [
        MeasurementOrchestrationService,
        { provide: SettingsService, useValue: settingsService },
        { provide: MeasurementClientService, useValue: mlabService },
        { provide: CloudflareMeasurementService, useValue: cloudflareService },
        { provide: SharedService, useValue: sharedService },
        { provide: PingService, useValue: pingService },
        { provide: SyncService, useValue: syncService },
      ],
    });

    service = TestBed.inject(MeasurementOrchestrationService);
  });

  it('runs only mlab when provider is mlab', async () => {
    settingsService.getProtocolConfig.and.resolveTo({
      measurementProviders: ['mlab'],
      betweenTestsDelaySec: 0,
      configSource: 'default',
    });
    mlabService.runToCompletion.and.resolveTo(successMlab);

    const summary = await service.runSequence('manual');

    expect(mlabService.runToCompletion).toHaveBeenCalledWith('manual', null);
    // The M-Lab test sends its own ping.
    expect(pingService.pingBeforeSpeedTest).not.toHaveBeenCalled();
    expect(cloudflareService.runToCompletion).not.toHaveBeenCalled();
    expect(summary.overallStatus).toBe('success');
    expect(summary.stages).toEqual([successMlab]);
  });

  it('runs only cloudflare when provider is cloudflare', async () => {
    settingsService.getProtocolConfig.and.resolveTo({
      measurementProviders: ['cloudflare'],
      betweenTestsDelaySec: 0,
      configSource: 'default',
    });
    cloudflareService.runToCompletion.and.resolveTo(successCloudflare);

    const summary = await service.runSequence('scheduled');

    expect(cloudflareService.runToCompletion).toHaveBeenCalledWith('scheduled');
    expect(pingService.pingBeforeSpeedTest).toHaveBeenCalledBefore(
      cloudflareService.runToCompletion
    );
    expect(syncService.syncPingResults).toHaveBeenCalledTimes(1);
    expect(mlabService.runToCompletion).not.toHaveBeenCalled();
    expect(summary.overallStatus).toBe('success');
    expect(summary.stages).toEqual([successCloudflare]);
  });

  it('runs mlab then cloudflare in both mode and respects delay', fakeAsync(() => {
    settingsService.getProtocolConfig.and.resolveTo({
      measurementProviders: ['mlab', 'cloudflare'],
      betweenTestsDelaySec: 2,
      configSource: 'school',
    });
    mlabService.runToCompletion.and.resolveTo(successMlab);
    cloudflareService.runToCompletion.and.resolveTo(successCloudflare);

    let summary: Awaited<ReturnType<typeof service.runSequence>> | undefined;
    service.runSequence('manual').then((result) => {
      summary = result;
    });

    tick();
    expect(mlabService.runToCompletion).toHaveBeenCalled();
    expect(cloudflareService.runToCompletion).not.toHaveBeenCalled();

    tick(2000);
    expect(cloudflareService.runToCompletion).toHaveBeenCalledWith('manual');
    expect(summary?.overallStatus).toBe('success');
    expect(summary?.stages).toEqual([successMlab, successCloudflare]);
  }));

  it('still runs cloudflare when mlab fails in both mode', async () => {
    settingsService.getProtocolConfig.and.resolveTo({
      measurementProviders: ['mlab', 'cloudflare'],
      betweenTestsDelaySec: 0,
      configSource: 'default',
    });
    mlabService.runToCompletion.and.resolveTo(failureMlab);
    cloudflareService.runToCompletion.and.resolveTo(successCloudflare);

    const summary = await service.runSequence('manual');

    expect(mlabService.runToCompletion).toHaveBeenCalled();
    expect(cloudflareService.runToCompletion).toHaveBeenCalled();
    expect(summary.overallStatus).toBe('partial_failure');
    expect(summary.stages).toEqual([failureMlab, successCloudflare]);
  });

  it('marks both failures as failure overall status', async () => {
    settingsService.getProtocolConfig.and.resolveTo({
      measurementProviders: ['mlab', 'cloudflare'],
      betweenTestsDelaySec: 0,
      configSource: 'default',
    });
    mlabService.runToCompletion.and.resolveTo(failureMlab);
    cloudflareService.runToCompletion.and.resolveTo(failureCloudflare);

    const summary = await service.runSequence('manual');

    expect(summary.overallStatus).toBe('failure');
    expect(summary.stages).toEqual([failureMlab, failureCloudflare]);
  });

  it('emits orchestration stage markers', async () => {
    settingsService.getProtocolConfig.and.resolveTo({
      measurementProviders: ['mlab'],
      betweenTestsDelaySec: 0,
      configSource: 'default',
    });
    mlabService.runToCompletion.and.resolveTo(successMlab);

    await service.runSequence('manual');

    expect(sharedService.broadcast).toHaveBeenCalledWith(
      'measurement:orchestration',
      'measurement:orchestration',
      jasmine.objectContaining({ stage: 'mlab:start', notes: 'manual' })
    );
    expect(sharedService.broadcast).toHaveBeenCalledWith(
      'measurement:orchestration',
      'measurement:orchestration',
      jasmine.objectContaining({ stage: 'mlab:done', notes: 'manual' })
    );
  });

  it('passes the scheduled window to the mlab test', async () => {
    settingsService.getProtocolConfig.and.resolveTo({
      measurementProviders: ['mlab'],
      betweenTestsDelaySec: 0,
      configSource: 'default',
    });
    mlabService.runToCompletion.and.resolveTo(successMlab);
    const scheduleContext = { slot: 'morning', scheduledAt: 1 };

    await service.runSequence('daily', { scheduleContext });

    expect(mlabService.runToCompletion).toHaveBeenCalledWith(
      'daily',
      scheduleContext
    );
  });

  it('stops counting a sequence that never ends as running', () => {
    jasmine.clock().install();
    try {
      jasmine.clock().mockDate(new Date(2026, 0, 1));
      settingsService.getProtocolConfig.and.returnValue(
        new Promise(() => undefined)
      );

      const stuck = service.runSequence('manual');
      expect(service.isRunning).toBeTrue();
      expect(service.runSequence('manual')).toBe(stuck);

      jasmine.clock().mockDate(new Date(2026, 0, 1, 0, 21));
      expect(service.isRunning).toBeFalse();
      expect(service.runSequence('manual')).not.toBe(stuck);
    } finally {
      jasmine.clock().uninstall();
    }
  });
});
