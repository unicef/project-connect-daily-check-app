import { InjectionToken } from '@angular/core';
import { registerPlugin } from '@capacitor/core';

export interface NativePingResult {
  timestamp: string;
  isConnected: boolean;
  latency?: number;
  errorMessage?: string;
}

/** Foreground location grant as seen by the native layer (Android 12+ can grant approximate only). */
export type NativeForegroundLocation = 'precise' | 'approximate' | 'denied';

export interface NativeLocationPermissionStatus {
  foreground: NativeForegroundLocation;
  /** True when background location is granted, or not needed (below API 29). */
  background: boolean;
}

export interface GigaAppPluginType {
  getLatestPingResult(): Promise<{ result?: NativePingResult }>;
  runPingCheck(): Promise<{ result?: NativePingResult }>;
  getHistoricalSpeedTestData(): Promise<{ historicalData: any }>;
  getAndroidId(): Promise<{ androidId: string }>;
  getBatteryOptimizationStatus(): Promise<{ status: string }>;
  openBatterySettings(): Promise<void>;
  requestOnboardingBatteryPrompt(): Promise<void>;
  /** Never prompts and never rejects. */
  getLocationPermissionStatus(): Promise<NativeLocationPermissionStatus>;
  /**
   * Requests ONLY the background location permission. Resolves with the current
   * status without prompting when it is not needed or not possible. On Android 11+
   * it opens the app's location settings and resolves when the user returns.
   * May reject on unexpected failure; callers treat that as "not granted".
   * Never call it twice at the same time.
   */
  requestBackgroundLocation(): Promise<NativeLocationPermissionStatus>;
  /**
   * The device's localized "Allow all the time" text from the app's location settings
   * page (API 30+). `label` is null below API 30, when the system text is blank, or on
   * any failure. Never prompts and never rejects.
   */
  getBackgroundLocationOptionLabel(): Promise<{ label: string | null }>;
  /**
   * Tells the native side that the location permission flow is running, so the
   * onboarding battery prompt is not shown in between. Never rejects.
   */
  setLocationFlowActive(options: { active: boolean }): Promise<void>;
  /**
   * Native AlertDialog explainer (plain text, not cancelable, one button).
   * Always resolves `{}`, never rejects. Blank title or message → resolves
   * without showing. Blank button → native uses "Continue". A second call
   * while a dialog is up resolves immediately. Native keeps the location-flow
   * flag fresh while the dialog is open.
   */
  showBackgroundLocationExplainer(options: {
    title?: string;
    message?: string;
    button?: string;
  }): Promise<{}>;
}

export const GigaAppPlugin = registerPlugin<GigaAppPluginType>('GigaAppPlugin');

/**
 * DI seam for the native plugin. The Capacitor plugin object is a Proxy that
 * Jasmine cannot spy on, so services and components inject it through this token.
 */
export const GIGA_APP_PLUGIN = new InjectionToken<GigaAppPluginType>(
  'GigaAppPlugin',
  { providedIn: 'root', factory: () => GigaAppPlugin },
);
