// review: the workflow package's builder with this repository's labels, gate, conventions file and no tracker rule.
import { reviewWorkflow } from 'sail-workflows/workflows/review/builder';

export default reviewWorkflow({
  labelSuffix: 'app',
  gate: 'sh scripts/test.sh',
  conventions: 'CLAUDE.md',
  tracker: null,
});
