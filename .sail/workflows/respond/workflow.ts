// respond: sail's own answer to people's comments on a pull request, the workflow package's builder
// (packages/sail-workflows/workflows/respond/builder.ts). The repository is public, so only its maintainer's comments
// are asks. Its settings.json is sail's, beside this file.
import { respond } from 'sail-workflows/workflows/respond/builder';

export default respond({ people: ['smeshko'] });
