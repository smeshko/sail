// What the bug-finder workflow routes with, kept free of runtime imports so a test can load it: the follow-up a
// candidate becomes, and the candidate a selection chooses.
import type { z } from 'sail';
import type { FollowUp } from 'sail-workflows/stages/file-follow-ups/stage';
import type { Candidate, Selection } from './schemas';

/** The one follow-up the run files: a bug, its description ending with the evidence, one `file:line` per bullet. */
export function toFollowUp(candidate: Candidate): z.infer<typeof FollowUp> {
  const evidence = candidate.evidence.map((each) => `- \`${each.file}:${each.line}\`: ${each.shows}`);
  return {
    title: candidate.title,
    description: `${candidate.description}\n\nEvidence:\n${evidence.join('\n')}`,
    type: 'bug',
    trigger: candidate.trigger,
    fromReview: false,
  };
}

/**
 * The candidate `selection` selects, only when the index is a kept candidate and its judgment holds all five rubric
 * points. The prompt asks for this; the workflow enforces it.
 */
export function chosen(kept: Candidate[], selection: Selection): Candidate | null {
  const { selected } = selection;
  if (selected === null) return null;
  const candidate = kept[selected];
  const judgment = selection.judged.find((each) => each.candidate === selected);
  if (candidate === undefined || judgment === undefined) return null;
  const { real, shown, reached, uncovered, worth } = judgment;
  return real && shown && reached && uncovered && worth ? candidate : null;
}
