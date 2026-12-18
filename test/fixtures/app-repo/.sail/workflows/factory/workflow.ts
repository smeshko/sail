// factory: the workflow package's builder with this repository's labels, gate, conventions file and no tracker rule.
import { factory } from 'sail-workflows/workflows/factory/builder';

export default factory({ labelSuffix: 'app', gate: 'sh scripts/test.sh', conventions: 'CLAUDE.md', tracker: null });
