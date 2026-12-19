// review-light: sail's own light review, the workflow package's builder
// (packages/sail-workflows/workflows/review-light/builder.ts) with sail's leak check, as the full review has. Its
// settings.json is sail's, beside this file.
import { reviewLight } from 'sail-workflows/workflows/review-light/builder';
import { leakCheck } from '../../stages/leak-check/stage';

export default reviewLight({ leakCheck });
