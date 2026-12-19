// factory: the workflow package's builder with this repository's labels, gate, conventions file, base branch (`main`)
// test commands and denied deploy script, and no tracker rule.
import { factory } from 'sail-workflows/workflows/factory/builder';

export default factory({
  labelSuffix: 'app',
  gate: 'sh scripts/test.sh',
  conventions: 'CLAUDE.md',
  tracker: null,
  base: 'main',
  testCommands: ['npm test *', 'npm run test *'],
  deny: ['*deploy.sh *'],
});
