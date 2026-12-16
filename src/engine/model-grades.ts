// A model alias's `rank` is a tier-list grade, best first. The order of `GRADES` is the order of the tiers: sota, then
// workhorse, then lightweight. No imports: `schemas.ts` and `config.ts` both read it.
export const GRADES = ['S+', 'S', 'A', 'B', 'C', 'D'] as const;
export type Grade = (typeof GRADES)[number];

export const TIERS = ['sota', 'workhorse', 'lightweight'] as const;
export type Tier = (typeof TIERS)[number];

const TIER_OF: Record<Grade, Tier> = {
  'S+': 'sota',
  S: 'sota',
  A: 'workhorse',
  B: 'workhorse',
  C: 'lightweight',
  D: 'lightweight',
};

export const tierOf = (grade: Grade): Tier => TIER_OF[grade];

/** The grades as the refusal names them: `S+, S, A, B, C or D`. */
export const GRADE_LIST = `${GRADES.slice(0, -1).join(', ')} or ${GRADES[GRADES.length - 1]}`;
