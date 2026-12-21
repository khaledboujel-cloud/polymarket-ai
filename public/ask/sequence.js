/**
 * Only one answer on screen: each request cancels the previous one.
 *
 * The ticket returned by begin() carries the request identity and its signal.
 * The caller only paints if isLatest(ticket.id) is still true — so a slow
 * answer can no longer overwrite a question asked after it.
 */
export function createLatest() {
  let sequence = 0;
  let controller = null;

  return {
    begin() {
      sequence += 1;
      controller?.abort();
      controller = new AbortController();
      const own = controller;
      return { id: sequence, signal: own.signal, abort: () => own.abort() };
    },
    isLatest(id) {
      return id === sequence;
    },
  };
}
