/**
 * Une seule réponse à l'écran : chaque demande annule la précédente.
 *
 * Le ticket renvoyé par begin() porte l'identité de la demande et son signal.
 * L'appelant ne peint que si isLatest(ticket.id) est encore vrai — une réponse
 * lente ne peut donc plus écraser une question posée après elle.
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
