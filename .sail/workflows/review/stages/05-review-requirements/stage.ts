// review-requirements: one of review's five reviewers: does the change do what its requirements ask, all of it and
// nothing more? It reports findings with a severity and what it checked, and judges nothing: the judge decides what
// each finding becomes.
import { reviewer } from 'sail-workflows/lib/review/reviewer';

export const reviewRequirements = reviewer('review-requirements', 'default');
