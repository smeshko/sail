import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { GRADE_LIST, GRADES, TIERS, tierOf } from '../../src/engine/model-grades';

test("the schema's rank enum equals GRADES", () => {
  const schema = JSON.parse(readFileSync(join(import.meta.dir, '..', '..', 'schemas', 'sail.project.v1.json'), 'utf8'));
  const object = schema.properties.models.additionalProperties.oneOf.find(
    (branch: { type?: string }) => branch.type === 'object',
  );
  expect(object.properties.rank.enum).toEqual([...GRADES]);
});

test('tierOf maps S+ and S to sota, A and B to workhorse, C and D to lightweight', () => {
  expect(GRADES.map((grade) => [grade, tierOf(grade)])).toEqual([
    ['S+', 'sota'],
    ['S', 'sota'],
    ['A', 'workhorse'],
    ['B', 'workhorse'],
    ['C', 'lightweight'],
    ['D', 'lightweight'],
  ]);
});

test('the tiers are ordered sota, workhorse, lightweight and the grade list reads S+, S, A, B, C or D', () => {
  expect([...TIERS]).toEqual(['sota', 'workhorse', 'lightweight']);
  expect(GRADE_LIST).toBe('S+, S, A, B, C or D');
});
