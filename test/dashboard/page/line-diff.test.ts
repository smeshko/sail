// lineDiff(): the line diff the drawer draws for the rendered prompt against its stage's source prompt.
import { expect, test } from 'bun:test';
import { lineDiff } from '../../../src/dashboard/page/line-diff';

test('equal texts are all context', () => {
  expect(lineDiff('a\nb\n', 'a\nb\n')).toEqual([
    { op: 'ctx', line: 'a' },
    { op: 'ctx', line: 'b' },
    { op: 'ctx', line: '' },
  ]);
});

test('a block the second text adds is marked add, in place, with the lines around it as context', () => {
  expect(lineDiff('task\nend', '## Conventions\n\nrules\n\ntask\nend')).toEqual([
    { op: 'add', line: '## Conventions' },
    { op: 'add', line: '' },
    { op: 'add', line: 'rules' },
    { op: 'add', line: '' },
    { op: 'ctx', line: 'task' },
    { op: 'ctx', line: 'end' },
  ]);
});

test('a line only the first text has is marked del, and a changed line is a del then an add', () => {
  expect(lineDiff('a\nb\nc', 'a\nc')).toEqual([
    { op: 'ctx', line: 'a' },
    { op: 'del', line: 'b' },
    { op: 'ctx', line: 'c' },
  ]);
  expect(lineDiff('a\nb\nc', 'a\nB\nc')).toEqual([
    { op: 'ctx', line: 'a' },
    { op: 'del', line: 'b' },
    { op: 'add', line: 'B' },
    { op: 'ctx', line: 'c' },
  ]);
});

test('a middle too large for the table gives no diff, while a large common prefix and suffix still diffs', () => {
  const lines = (prefix: string) => Array.from({ length: 2500 }, (_, i) => `${prefix}${i}`).join('\n');
  expect(lineDiff(lines('a'), lines('b'))).toBeUndefined();
  const diff = lineDiff(`${lines('a')}\nx\n${lines('a')}`, `${lines('a')}\ny\n${lines('a')}`);
  expect(diff).toHaveLength(5002);
  expect(diff?.filter(({ op }) => op !== 'ctx')).toEqual([
    { op: 'del', line: 'x' },
    { op: 'add', line: 'y' },
  ]);
});
