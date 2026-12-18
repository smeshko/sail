// groom: the workflow package's builder with this repository's labels, gate, conventions file and no tracker rule.
import { groom } from 'sail-workflows/workflows/groom/builder';

export default groom({ labelSuffix: 'app', gate: 'sh scripts/test.sh', conventions: 'CLAUDE.md', tracker: null });
