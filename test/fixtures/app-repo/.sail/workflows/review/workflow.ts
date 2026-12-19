// review: the workflow package's builder with this repository's labels, gate, conventions file, base branch (`main`)
// and test commands, and no tracker rule.
import { reviewWorkflow } from 'sail-workflows/workflows/review/builder';

export default reviewWorkflow({
  labelSuffix: 'app',
  gate: 'sh scripts/test.sh',
  conventions: 'CLAUDE.md',
  tracker: null,
  base: 'main',
  testCommands: ['npm test *', 'npm run test *'],
});
