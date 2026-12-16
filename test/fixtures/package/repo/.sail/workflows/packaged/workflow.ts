// packaged: a ticket in, one stage of the repository's own and one of its workflow package's out.
import { workflow } from 'sail';
import { ticket } from 'sail/intakes';
import { hello } from 'sail-fixture-package/stages/hello/stage.ts';
import { local } from './stages/local/stage';

export default workflow('packaged', { intake: ticket, version: 1 }, async (run) => {
  const first = await run.stage(local);
  if (first.outcome === 'failed') return run.fail('local failed');
  const greeted = await run.stage(hello);
  if (greeted.outcome === 'failed') return run.fail('hello failed');
  return { text: greeted.output.text };
});
