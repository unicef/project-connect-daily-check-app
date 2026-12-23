/**
 * Which updates this PC can take.
 *
 * Version 3 is 64-bit only, and it is published in the same releases as this
 * app. A 32-bit PC that downloaded it could not install it, and would ask the
 * user to restart for nothing, so it stays on version 2.
 */

/** The first version with no 32-bit build. */
const FIRST_64_BIT_ONLY_MAJOR = 3;

/**
 * Whether Windows itself is 32-bit. A 32-bit app on a 64-bit Windows does not
 * count: Windows tells it so with PROCESSOR_ARCHITEW6432, and version 3 runs
 * there.
 */
export function is32BitWindows(
  platform: string = process.platform,
  arch: string = process.arch,
  env: Record<string, string | undefined> = process.env
): boolean {
  return platform === 'win32' && arch === 'ia32' && !env.PROCESSOR_ARCHITEW6432;
}

/** Whether this PC can install `version`, such as `2.0.6` or `3.0.0-beta.1`. */
export function canInstallUpdate(
  version: string | null | undefined,
  is32Bit: boolean = is32BitWindows()
): boolean {
  if (!is32Bit) {
    return true;
  }
  const major = parseInt(version ?? '', 10);
  // An unreadable version is not taken either: it cannot be told from 3.
  return major < FIRST_64_BIT_ONLY_MAJOR;
}
