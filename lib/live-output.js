// Only the client transport is disposable. On reconnect it gets a fresh snapshot or replay.
const outputs = new Set();
let slowDisconnects = 0;
export function outputStats() {
  let queuedBytes = 0;
  for (const size of outputs) queuedBytes += size();
  return { connections: outputs.size, queuedBytes, slowDisconnects };
}

export function liveOutput(response, stream, unsubscribe, limit = 2 * 1024 * 1024) {
  let closed = false;
  let timer;
  const size = () => response.writableLength +
    (stream === response ? 0 : stream.writableLength + stream.readableLength);
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    outputs.delete(size);
    unsubscribe();
    if (stream !== response) stream.destroy();
    if (!response.destroyed) response.destroy();
  };
  const slow = () => {
    if (closed) return;
    slowDisconnects++;
    close();
  };
  outputs.add(size);
  response.once('close', close);
  response.once('error', close);
  if (stream !== response) {
    stream.once('error', close);
    stream.once('close', close);
  }
  return {
    close,
    write(frame) {
      if (closed) return;
      if (response.destroyed || stream.destroyed) return close();
      // Permit a single large initial snapshot, not an unbounded series of updates.
      if (size() > limit) return slow();
      if (!stream.write(frame) && !timer) {
        timer = setTimeout(slow, 30000);
        timer.unref();
        stream.once('drain', () => { clearTimeout(timer); timer = undefined; });
      }
    }
  };
}
