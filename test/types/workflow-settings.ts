// A workflow's `settings` schema. test/types/expect-error.test.ts proves that each directive's line fails with the code
// it names.
import { workflow, z } from 'sail';
import { ticket } from 'sail/intakes';

workflow('tuned', { intake: ticket, settings: z.object({ threshold: z.number() }) }, async () => 'done');

// @ts-expect-error TS2322: setings is no workflow option, so it is typed never
workflow('misspelt', { intake: ticket, setings: z.object({}) }, async () => 'done');

// @ts-expect-error TS2353: settings is a zod schema, not a plain object
workflow('plain', { intake: ticket, settings: { threshold: 1 } }, async () => 'done');
