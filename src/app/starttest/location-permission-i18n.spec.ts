describe('locationPermission i18n keys', () => {
  const codes = ['en', 'es', 'fr', 'mn', 'pt', 'ru', 'uz'];
  const keys = [
    'denied',
    'servicesOff',
    'approximate',
    'backgroundMissing',
    'openSettings',
    'explainerTitle',
    'explainerMessage',
    'explainerApproximate',
    'explainerContinue',
    'reminder',
  ];
  const locales: Record<string, any> = {};

  beforeAll(async () => {
    for (const code of codes) {
      const response = await fetch(`/assets/i18n/${code}.json`);
      expect(response.ok).withContext(`${code}.json is served`).toBeTrue();
      locales[code] = await response.json();
    }
  });

  codes.forEach((code) => {
    it(`${code} has every locationPermission key as a non-empty string and no extras`, () => {
      const section = locales[code].locationPermission;

      expect(section).toBeDefined();
      expect(Object.keys(section).sort()).toEqual([...keys].sort());
      keys.forEach((key) => {
        expect(typeof section[key]).toBe('string');
        expect(section[key].trim().length).toBeGreaterThan(0);
      });
    });
  });

  // Non-English entries are English placeholders until translated, so they must
  // never be empty and must never fall back to showing the raw key.
  codes.forEach((code) => {
    it(`${code} never shows a raw key`, () => {
      keys.forEach((key) => {
        expect(locales[code].locationPermission[key]).not.toContain(
          'locationPermission.',
        );
      });
    });
  });

  it('the English background message names the Settings path and "Allow all the time"', () => {
    const text: string = locales['en'].locationPermission.backgroundMissing;

    expect(text).toContain('Settings > Permissions > Location');
    expect(text).toContain('"Allow all the time"');
    expect(text).toContain('when the app is closed');
    expect(text).toContain('then go back to the app');
    expect(text.trim().endsWith('then go back to the app.')).toBeTrue();
  });

  it('the English explainer keys carry the expected text', () => {
    const section = locales['en'].locationPermission;

    expect(section.explainerTitle).toBe('Allow location all the time');
    expect(section.explainerMessage).toBe(
      'On the next screen, choose "{{label}}", then tap Back to return to Giga Meter.',
    );
    expect(section.explainerApproximate).toBe(
      'Keep "Use precise location" turned on.',
    );
    expect(section.explainerContinue).toBe('Continue');
    expect(section.reminder).toBe(
      'You can change this later in Settings. Giga Meter will remind you on the home page.',
    );
  });

  // The interpolation placeholder must survive in every locale, or the native
  // label would never appear in the explainer.
  codes.forEach((code) => {
    it(`${code} keeps the {{label}} placeholder in explainerMessage`, () => {
      expect(locales[code].locationPermission.explainerMessage).toContain(
        '{{label}}',
      );
    });
  });

  // Native AlertDialog.setMessage is plain text; leftover Ionic markup would
  // show as literal characters on the explainer.
  const explainerKeys = [
    'explainerTitle',
    'explainerMessage',
    'explainerApproximate',
    'explainerContinue',
  ];
  codes.forEach((code) => {
    it(`${code} explainer copy is plain text (no HTML tags)`, () => {
      explainerKeys.forEach((key) => {
        expect(locales[code].locationPermission[key]).not.toMatch(/<[^>]+>/);
      });
    });
  });
});
