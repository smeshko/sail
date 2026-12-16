// The writer sail prints through on stdout and stderr. A reader that went away (`sail FAKE-1 | head -1`) closes the
// pipe: the writer then goes quiet for the rest of the process, and the run carries on to its end. Any other error
// surfaces as it would without this writer.
export type PipeStream = {
  write(text: string, done: () => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
};

/** A writer, and `flushed()`, which resolves once the stream took every write made so far, or its reader went away. */
export type Writer = ((text: string) => void) & { flushed(): Promise<void> };

const isClosedPipe = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'EPIPE';

export function quietOnClosedPipe(stream: PipeStream): Writer {
  let closed = false;
  // Each write is counted until its own callback: Bun runs the callback of an empty write at once, whatever is queued
  // before it, so one at the end says nothing (ADW-651).
  let pending = 0;
  let waiting: (() => void)[] = [];
  const settle = () => {
    if (!closed && pending > 0) return;
    for (const resolve of waiting) resolve();
    waiting = [];
  };
  const close = () => {
    closed = true;
    settle();
  };
  stream.on('error', (error) => {
    if (!isClosedPipe(error)) throw error;
    close();
  });
  const write = (text: string) => {
    if (closed || text === '') return;
    pending++;
    try {
      stream.write(text, () => {
        pending--;
        settle();
      });
    } catch (error) {
      if (!isClosedPipe(error)) throw error;
      close();
    }
  };
  return Object.assign(write, {
    flushed: () =>
      new Promise<void>((resolve) => {
        waiting.push(resolve);
        settle();
      }),
  });
}
