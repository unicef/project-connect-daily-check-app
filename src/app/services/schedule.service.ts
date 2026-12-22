/* eslint-disable @typescript-eslint/naming-convention */
/* eslint-disable @typescript-eslint/member-ordering */
import { Injectable } from '@angular/core';
import { StorageService } from '../services/storage.service';
import { SettingsService } from '../services/settings.service';
import { SharedService } from '../services/shared-service.service';
import { NetworkService } from './network.service';
import { MeasurementClientService } from './measurement-client.service';
import { MeasurementOrchestrationService } from './measurement-orchestration.service';
import { PosthogService } from './posthog.service';
import { AnalyticsEvent } from '../analytics/analytics-events';

/** The three daily windows, named as the backend stores them. */
export type DailySlot = 'morning' | 'afternoon' | 'evening';

/**
 * Slot codes used before the windows were named. A semaphore persisted by an
 * older build can still be in flight when the app is upgraded mid-window, so
 * its code is mapped on read rather than written to the measurement.
 */
const LEGACY_SLOT_CODES: Record<string, DailySlot> = {
  A: 'morning',
  B: 'afternoon',
  C: 'evening',
};

@Injectable({
  providedIn: 'root',
})
export class ScheduleService {
  // Constants for slot timings and retry mechanism
  private readonly MORNING_START = 8; // 8 AM
  private readonly AFTERNOON_START = 12; // 12 PM
  private readonly EVENING_START = 16; // 4 PM
  private readonly SLOT_DURATION = 4 * 60 * 60 * 1000; // 4 hours in milliseconds
  private readonly NO_NETWORK_RETRY_DELAY = 60 * 1000; // 1 minute in milliseconds
  private readonly RETRY_BASE_DELAY = 60 * 1000; // 1 minute in milliseconds
  private readonly RETRY_BACKOFF_FACTOR = 1.2;
  private readonly RETRY_MAX_DELAY = 10 * 60 * 1000; // 10 minutes in milliseconds
  private readonly STARTUP_TEST_DELAY = 15 * 60 * 1000; // 15 minutes in milliseconds
  private readonly STARTUP_TEST_KEY = 'lastStartupTest';
  private readonly STARTUP_TEST_SCHEDULED_KEY = 'startupTestScheduled';
  private readonly TEN_MINUTE = 60 * 1000 * 10; // 10 minutes in milliseconds
  private startupNoNetworkReported = false;

  constructor(
    private storageService: StorageService,
    private measurementClientService: MeasurementClientService,
    private settingsService: SettingsService,
    private sharedService: SharedService,
    private networkService: NetworkService,
    private measurementOrchestrationService: MeasurementOrchestrationService,
    // Optional so the specs that build this service by hand keep working.
    private posthog?: PosthogService
  ) {
    console.log('ScheduleService constructor called');
  }

  /**
   * A scheduled test that will not run in its window. `reason`:
   * slot_ended_before_run (the PC was off or asleep when the slot's time came),
   * no_network or test_failed (every try in the window failed).
   */
  private captureMissed(semaphore: any, reason: string): void {
    this.posthog?.capture(AnalyticsEvent.ScheduledTestMissed, {
      slot: this.normalizeSlot(semaphore?.slot),
      reason,
      retry_attempts: semaphore?.retryAttempts ?? 0,
    });
  }

  async initiate() {
    console.log('ScheduleService initiate called');
    try {
      if (!this.storageService.get('schoolId')) {
        return console.log('No schoolId found, skipping schedule service');
      }

      this.scheduleStartupTestIfNeeded();
      await this.watch();
    } catch (error) {
      console.error('Error during ScheduleService initiation:', error);
    }
  }

  // Calculate start times for all slots on a given date
  private getSlotTimes(date: Date): Record<DailySlot, number> {
    console.log(`Getting slot times for date: ${date.toISOString()}`);
    const result: Record<DailySlot, number> = {
      morning: new Date(
        date.getFullYear(),
        date.getMonth(),
        date.getDate(),
        this.MORNING_START
      ).getTime(),
      afternoon: new Date(
        date.getFullYear(),
        date.getMonth(),
        date.getDate(),
        this.AFTERNOON_START
      ).getTime(),
      evening: new Date(
        date.getFullYear(),
        date.getMonth(),
        date.getDate(),
        this.EVENING_START
      ).getTime(),
    };
    console.log('Slot times:', result);
    return result;
  }

  /**
   * Slot name to send with a measurement. Maps the pre-naming A/B/C codes so a
   * semaphore written by an older build still reports a name the backend knows.
   */
  private normalizeSlot(slot: string | null | undefined): string | null {
    if (!slot) {
      return null;
    }
    return LEGACY_SLOT_CODES[slot] ?? slot;
  }

  // Create a semaphore for the next available slot
  async createIntervalSemaphore(start: number, interval_ms: number) {
    const now = new Date();
    const lastMeasurementTime = await this.getLastMeasurementTime();
    const { morning, afternoon, evening } = this.getSlotTimes(now);
    const tomorrow = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() + 1
    );
    const nextDayMorning = this.getSlotTimes(tomorrow).morning;

    if (lastMeasurementTime < morning && now.getTime() < afternoon) {
      return this.createSlotSemaphore(morning, 'morning');
    } else if (lastMeasurementTime < afternoon && now.getTime() < evening) {
      return this.createSlotSemaphore(afternoon, 'afternoon');
    } else if (
      lastMeasurementTime < evening &&
      // An evening already over would be reported missed and cleared by
      // decide(), then created again at the next check, until midnight.
      now.getTime() < evening + this.SLOT_DURATION
    ) {
      return this.createSlotSemaphore(evening, 'evening');
    } else if (lastMeasurementTime < nextDayMorning) {
      return this.createSlotSemaphore(nextDayMorning, 'morning');
    } else {
      // If lastMeasurementTime is in the future, reset to next available slot
      console.warn(
        'Last measurement time is in the future. Resetting to next available slot.'
      );
      return this.createSlotSemaphore(nextDayMorning, 'morning');
    }
  }

  // Create a semaphore for a specific slot
  private createSlotSemaphore(start: number, slotName: DailySlot) {
    const end = start + this.SLOT_DURATION;
    const choice = start + Math.floor(Math.random() * this.SLOT_DURATION);
    console.log(
      `Scheduling for slot ${slotName}: ${new Date(choice).toISOString()}`
    );
    return {
      start,
      end,
      choice,
      // choice moves with every retry; scheduledAt keeps the originally
      // planned run time for the measurement record
      scheduledAt: choice,
      slot: slotName,
      intervalType: 'daily',
      retryAttempts: 0,
      backoffLevel: 0,
    };
  }

  // Get the timestamp of the last measurement
  private async getLastMeasurementTime(): Promise<number> {
    const lastMeasurement = await this.storageService.get('lastMeasurement');
    return lastMeasurement ? parseInt(lastMeasurement, 10) : 0;
  }

  async setSemaphore(semaphore: any): Promise<any> {
    try {
      await this.storageService.set(
        'scheduleSemaphore',
        JSON.stringify(semaphore)
      );
      return this.getCurrentSemaphore();
    } catch (error) {
      console.error('Error setting semaphore:', error);
      return null;
    }
  }

  async decide(scheduleSemaphore: any) {
    console.log(
      'Deciding whether to run measurement. Current semaphore:',
      scheduleSemaphore
    );
    const currentTime = Date.now();
    console.log(`Current time: ${new Date(currentTime).toISOString()}`);

    if (scheduleSemaphore.choice && currentTime > scheduleSemaphore.choice) {
      console.log("It's time to run the measurement");
      // This runs every minute, and the slot stays due until its test ends,
      // so a test that takes longer would otherwise get another started on
      // top of it. If the running test is a manual one, the slot's own test
      // runs at the first check after it ends.
      if (this.isTestRunning) {
        console.log('A test is already running; checking again next minute.');
        return;
      }
      const networkInfo = await this.getNetworkInfoSafe();
      if (!networkInfo) {
        console.log('Network not available, rescheduling measurement.');
        await this.rescheduleFailedMeasurement(scheduleSemaphore, 'no-network');
        return;
      }
      if (currentTime > scheduleSemaphore.end) {
        console.log('Slot ended, Skiping measurement.');
        this.captureMissed(
          scheduleSemaphore,
          scheduleSemaphore.lastFailReason === 'no-network'
            ? 'no_network'
            : scheduleSemaphore.lastFailReason === 'test-failed'
            ? 'test_failed'
            : 'slot_ended_before_run'
        );
        await this.setSemaphore({});
        return;
      }
      if (scheduleSemaphore.lastFailReason === 'no-network') {
        // Network is back: the failed-test backoff starts over
        scheduleSemaphore.backoffLevel = 0;
      }

      try {
        console.log('Running test...');
        await this.startMeasurementNow(
          scheduleSemaphore.intervalType,
          {
            slot: this.normalizeSlot(scheduleSemaphore.slot),
            scheduledAt:
              scheduleSemaphore.scheduledAt || scheduleSemaphore.choice,
          }
        );
        console.log('Measurement completed successfully');
        await this.storageService.set(
          'lastMeasurement',
          currentTime.toString()
        );
        await this.setSemaphore({});
      } catch (error) {
        console.error('Measurement failed:', error);
        await this.rescheduleFailedMeasurement(scheduleSemaphore, 'test-failed');
      }
    } else {
      console.log('Not time to run measurement yet');
    }
  }

  // getNetInfo() throws when fully offline (its geojs fallback fails too);
  // treat both the throw and an empty result as "no network"
  private async getNetworkInfoSafe(): Promise<any> {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      console.log('navigator.onLine is false, skipping network check');
      return null;
    }
    try {
      return await this.networkService.getNetInfo();
    } catch (error) {
      console.log('Network check failed:', error);
      return null;
    }
  }

  private async rescheduleFailedMeasurement(
    scheduleSemaphore: any,
    reason: 'no-network' | 'test-failed'
  ) {
    console.log(
      `Rescheduling failed measurement (${reason}). Current semaphore:`,
      scheduleSemaphore
    );
    const currentTime = Date.now();

    if (currentTime >= scheduleSemaphore.end) {
      console.log('Slot ended. Scheduling for next slot.');
      this.captureMissed(
        scheduleSemaphore,
        reason === 'no-network' ? 'no_network' : 'test_failed'
      );
      await this.setSemaphore({});
      return;
    }

    // no-network retries are free (no test traffic), so they stay at a fixed
    // 1-minute pace; failed tests consume real bandwidth, so they back off
    const backoffLevel = scheduleSemaphore.backoffLevel || 0;
    const delay =
      reason === 'no-network'
        ? this.NO_NETWORK_RETRY_DELAY
        : Math.min(
            this.RETRY_BASE_DELAY *
              Math.pow(this.RETRY_BACKOFF_FACTOR, backoffLevel),
            this.RETRY_MAX_DELAY
          );

    const newSemaphore = {
      ...scheduleSemaphore,
      choice: Math.min(currentTime + delay, scheduleSemaphore.end),
      retryAttempts: (scheduleSemaphore.retryAttempts || 0) + 1,
      backoffLevel: reason === 'test-failed' ? backoffLevel + 1 : backoffLevel,
      lastFailReason: reason,
    };
    await this.setSemaphore(newSemaphore);
    console.log(
      `Rescheduled measurement for ${new Date(
        newSemaphore.choice
      ).toISOString()}`
    );
    // Offline, this runs every minute: report only the first one in a row.
    if (
      reason === 'test-failed' ||
      scheduleSemaphore.lastFailReason !== 'no-network'
    ) {
      this.posthog?.capture(AnalyticsEvent.ScheduledTestRescheduled, {
        slot: this.normalizeSlot(scheduleSemaphore.slot),
        reason: reason === 'no-network' ? 'no_network' : 'test_failed',
        retry_attempt: newSemaphore.retryAttempts,
        delay_ms: delay,
      });
    }
  }

  async getSemaphore() {
    console.log('Getting semaphore');
    const scheduledTesting = await this.settingsService.get('scheduledTesting');
    console.log('Scheduled testing enabled:', scheduledTesting);
    if (!scheduledTesting) {
      console.log('Scheduled testing disabled, returning empty semaphore');
      this.sharedService.broadcast('semaphore:refresh', 'semaphore:refresh');
      return this.setSemaphore({});
    }

    const current = await this.getCurrentSemaphore();
    console.log('Current semaphore:', current);
    const next = await this.createIntervalSemaphore(
      Date.now(),
      24 * 60 * 60 * 1000
    );
    console.log('Next semaphore:', next);

    if (
      current &&
      current.choice &&
      current.intervalType === next.intervalType &&
      next.start >= current.start
    ) {
      console.log('Using current semaphore');
      return current;
    } else {
      console.log('Setting new semaphore');
      return this.setSemaphore(next);
    }
  }

  private async getCurrentSemaphore(): Promise<any> {
    const semaphoreString = await this.storageService.get('scheduleSemaphore');
    if (semaphoreString && this.isJsonString(semaphoreString)) {
      return JSON.parse(semaphoreString);
    }
    return null;
  }

  // Check if a string is valid JSON
  private isJsonString(str: string): boolean {
    try {
      JSON.parse(str);
      return true;
    } catch (e) {
      return false;
    }
  }

  // Main method to check and run scheduled measurements
  async watch() {
    try {
      const semaphore = await this.getSemaphore();
      await this.decide(semaphore);
      this.sharedService.broadcast('semaphore:refresh', 'semaphore:refresh');
    } catch (error) {
      console.error('Error in watch method:', error);
    }
  }

  // Keeping these methods to maintain compatibility with existing code
  initializeScheduleInitializers() {}
  async scheduleInitializers(type: string) {
    return this.createIntervalSemaphore(Date.now(), 24 * 60 * 60 * 1000);
  }
  async createScheduleSemaphore() {
    return this.createIntervalSemaphore(Date.now(), 24 * 60 * 60 * 1000);
  }
  getSpecialSemaphore() {
    return {};
  }
  setSpecialSemaphore(semaphore: any) {
    return semaphore;
  }

  // Schedule a startup test if it hasn't been run today
  private async scheduleStartupTestIfNeeded() {
    const lastStartupTest = await this.storageService.get(
      this.STARTUP_TEST_KEY
    );
    const startupTestScheduled = await this.storageService.get(
      this.STARTUP_TEST_SCHEDULED_KEY
    );
    console.log(`Startup test scheduled for: ${startupTestScheduled}`);
    if (parseInt(startupTestScheduled, 10) + this.TEN_MINUTE > Date.now()) {
      console.log('Startup test already scheduled, skipping.');
      return;
    }

    const now = new Date();
    const today = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate()
    ).getTime();
    console.log('Last startup test:', lastStartupTest);

    if (!lastStartupTest || parseInt(lastStartupTest, 10) < today) {
      const startupDelay = Math.floor(Math.random() * this.STARTUP_TEST_DELAY);
      const scheduledTime = new Date(Date.now() + startupDelay);
      this.storageService.set(
        this.STARTUP_TEST_SCHEDULED_KEY,
        scheduledTime.getTime().toString()
      );
      console.log(`Scheduling startup test for ${scheduledTime.toISOString()}`);
      setTimeout(() => this.runStartupTest(), startupDelay);
    } else {
      console.log('Startup test already run today, skipping.');
    }
  }

  // Run the startup test
  private async runStartupTest() {
    console.log('Running startup test');
    // Not counted as run, so it is scheduled again (scheduleStartupTestIfNeeded).
    if (this.isTestRunning) {
      console.log('A test is already running; startup test skipped for now.');
      return;
    }
    const networkInfo = await this.getNetworkInfoSafe();
    if (!networkInfo) {
      console.log('Network not available for startup test, skipping.');
      // Offline, it is tried again every 10-25 minutes until it runs:
      // report only the first one in a row.
      if (!this.startupNoNetworkReported) {
        this.startupNoNetworkReported = true;
        this.captureMissed({ slot: 'startup', retryAttempts: 0 }, 'no_network');
      }
      return;
    }
    this.startupNoNetworkReported = false;

    try {
      const scheduledFor = parseInt(
        await this.storageService.get(this.STARTUP_TEST_SCHEDULED_KEY),
        10
      );
      await this.startMeasurementNow('startup', {
        slot: 'startup',
        scheduledAt: isNaN(scheduledFor) ? null : scheduledFor,
      });
      console.log('Startup test completed successfully');
      this.storageService.set('lastMeasurement', Date.now().toString());
      this.storageService.set(this.STARTUP_TEST_KEY, Date.now().toString());
    } catch (error) {
      console.error('Startup test failed:', error);
      // Still counts as today's startup test, or initiate() would schedule
      // another one every few minutes at any hour. lastMeasurement stays as
      // it was, so the current window's scheduled test runs, with its retries.
      this.storageService.set(this.STARTUP_TEST_KEY, Date.now().toString());
    }
  }

  /** A sequence also counts while it waits between tests or runs Cloudflare. */
  private get isTestRunning(): boolean {
    return (
      this.measurementClientService.isTestRunning ||
      this.measurementOrchestrationService.isRunning
    );
  }

  /** Runs the configured speed tests; rejects when none of them succeeded. */
  async startMeasurementNow(
    notes: string,
    scheduleContext: { slot: string | null; scheduledAt: number | null } = null
  ) {
    const summary = await this.measurementOrchestrationService.runSequence(
      notes,
      { scheduleContext }
    );
    if (summary.overallStatus === 'failure') {
      throw new Error('Measurement sequence failed');
    }
  }
}
