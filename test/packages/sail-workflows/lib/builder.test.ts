import { expect, test } from 'bun:test';
import { builderSettings, SAIL_BUILDER_DEFAULTS } from '../../../../packages/sail-workflows/lib/builder';

test("builderSettings() with no arguments is sail's own: no suffix, AGENTS.md and no extra stages", () => {
  const settings = builderSettings();
  expect({
    labelSuffix: settings.labelSuffix,
    conventions: settings.conventions,
    stages: settings.stages,
  }).toEqual({ labelSuffix: '', conventions: 'AGENTS.md', stages: { before: {}, after: {} } });
  expect(settings.conventions).toBe(SAIL_BUILDER_DEFAULTS.conventions);
});

test('label() leaves the name alone with no suffix and joins a suffix with a dash', () => {
  expect(builderSettings().label('factory')).toBe('factory');
  expect(builderSettings({ labelSuffix: 'web' }).label('factory')).toBe('factory-web');
});

test('each argument given replaces only its own default: conventions, and one side of the extra stages', () => {
  const settings = builderSettings({ conventions: 'CLAUDE.md', stages: { after: { build: [] } } });
  expect(settings.conventions).toBe('CLAUDE.md');
  expect(settings.stages).toEqual({ before: {}, after: { build: [] } });
  expect(settings.labelSuffix).toBe('');
});
