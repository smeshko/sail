import { expect, test } from 'bun:test';
import { quietOnClosedPipe } from '../../src/cli/output';

const errno = (code: string): Error => Object.assign(new Error(`${code}: write failed`), { code });

/** A stream whose `write` records what reaches it, or throws what `failWith` returns for the text. */
function fakeStream(failWith: (text: string) => Error | undefined = () => undefined) {
  const written: string[] = [];
  const listeners: ((error: Error) => void)[] = [];
  return {
    written,
    emit: (error: Error) => {
      for (const listener of listeners) listener(error);
    },
    write(text: string) {
      const error = failWith(text);
      if (error !== undefined) throw error;
      written.push(text);
      return true;
    },
    on(_event: 'error', listener: (error: Error) => void) {
      listeners.push(listener);
    },
  };
}

test('writes reach the stream in order until it reports a closed pipe', () => {
  const stream = fakeStream();
  const write = quietOnClosedPipe(stream);
  write('one\n');
  write('two\n');
  expect(stream.written).toEqual(['one\n', 'two\n']);
});

test('an EPIPE error event silences every later write', () => {
  const stream = fakeStream();
  const write = quietOnClosedPipe(stream);
  write('before\n');
  stream.emit(errno('EPIPE'));
  expect(() => write('after\n')).not.toThrow();
  write('later\n');
  expect(stream.written).toEqual(['before\n']);
});

test('an EPIPE thrown by write is swallowed and silences every later write', () => {
  const stream = fakeStream((text) => (text === 'broken\n' ? errno('EPIPE') : undefined));
  const write = quietOnClosedPipe(stream);
  write('before\n');
  expect(() => write('broken\n')).not.toThrow();
  write('after\n');
  expect(stream.written).toEqual(['before\n']);
});

test('a thrown error other than EPIPE is rethrown', () => {
  const stream = fakeStream(() => errno('ENOSPC'));
  const write = quietOnClosedPipe(stream);
  expect(() => write('x')).toThrow('ENOSPC: write failed');
});

test('an error event other than EPIPE is rethrown', () => {
  const stream = fakeStream();
  const write = quietOnClosedPipe(stream);
  expect(() => stream.emit(errno('EIO'))).toThrow('EIO: write failed');
  write('still open\n');
  expect(stream.written).toEqual(['still open\n']);
});

test('flushed waits for the callback of every write, and for none when nothing was written', async () => {
  const done: (() => void)[] = [];
  const write = quietOnClosedPipe({ write: (_text, callback) => done.push(callback), on: () => {} });
  await write.flushed();
  write('one\n');
  write('two\n');
  let flushed = false;
  const waiting = write.flushed().then(() => {
    flushed = true;
  });
  done[0]?.();
  await Bun.sleep(0);
  expect(flushed).toBe(false);
  done[1]?.();
  await waiting;
  expect(flushed).toBe(true);
});

test('flushed resolves when the pipe closes before its writes are taken', async () => {
  const stream = fakeStream();
  const write = quietOnClosedPipe(stream);
  write('never taken\n');
  const waiting = write.flushed();
  stream.emit(errno('EPIPE'));
  await waiting;
  await write.flushed();
});
