// The registry of the built-in intakes' bodies: one per intake `sail/intakes` exports.
import { expect, test } from 'bun:test';
import { BUILTIN_INTAKES } from '../../../src/builtins/intakes/index';
import { prIntake } from '../../../src/builtins/intakes/pr/index';
import { scheduledIntake } from '../../../src/builtins/intakes/scheduled/index';
import { ticketIntake } from '../../../src/builtins/intakes/ticket/index';
import type { Intake } from '../../../src/sdk/intake';
import * as intakes from '../../../src/sdk/intakes';

const isIntake = (value: unknown): value is Intake =>
  typeof value === 'object' && value !== null && (value as { kind?: unknown }).kind === 'intake';

test('BUILTIN_INTAKES holds a body for every intake sail/intakes exports, and for nothing else', () => {
  const exported = Object.values<unknown>(intakes).filter(isIntake);
  // A module namespace lists its exports by name, so pr comes before ticket.
  expect(exported.map((intake) => intake.name)).toEqual(['pr', 'scheduled', 'ticket']);
  expect(new Set(BUILTIN_INTAKES.keys())).toEqual(new Set(exported));
  expect([
    BUILTIN_INTAKES.get(intakes.ticket),
    BUILTIN_INTAKES.get(intakes.pr),
    BUILTIN_INTAKES.get(intakes.scheduled),
  ]).toEqual([ticketIntake, prIntake, scheduledIntake]);
});
