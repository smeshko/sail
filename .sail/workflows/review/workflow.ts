// review: sail's own review, the workflow package's builder (packages/sail-workflows/workflows/review/builder.ts) with
// sail's leak check, which stays sail's own: its rule names sail's tracker and its denylist. Its settings.json is sail's,
// beside this file.
import { reviewWorkflow } from 'sail-workflows/workflows/review/builder';
import { leakCheck } from '../../stages/leak-check/stage';

export default reviewWorkflow({ leakCheck });
