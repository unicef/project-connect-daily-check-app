import {
  canInstallUpdate,
  is32BitWindows,
} from '../../../electron/src/update-policy';

describe('update policy (Electron main process)', () => {
  it('tells a 32-bit Windows from a 32-bit app on a 64-bit Windows', () => {
    expect(is32BitWindows('win32', 'ia32', {})).toBeTrue();
    expect(
      is32BitWindows('win32', 'ia32', { PROCESSOR_ARCHITEW6432: 'AMD64' })
    ).toBeFalse();
    expect(is32BitWindows('win32', 'x64', {})).toBeFalse();
    expect(is32BitWindows('darwin', 'x64', {})).toBeFalse();
  });

  it('keeps a 32-bit PC on version 2, and still updates it there', () => {
    expect(canInstallUpdate('2.0.6', true)).toBeTrue();
    expect(canInstallUpdate('2.10.0', true)).toBeTrue();
    expect(canInstallUpdate('3.0.0', true)).toBeFalse();
    expect(canInstallUpdate('3.0.0-beta.1', true)).toBeFalse();
    expect(canInstallUpdate('10.0.0', true)).toBeFalse();
    expect(canInstallUpdate(undefined, true)).toBeFalse();
  });

  it('takes every version on a 64-bit PC', () => {
    expect(canInstallUpdate('2.0.6', false)).toBeTrue();
    expect(canInstallUpdate('3.0.0', false)).toBeTrue();
  });
});
