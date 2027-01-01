// Entrega o som do microfone à página, em pedaços.
registerProcessor("gravador", class extends AudioWorkletProcessor {
  process(entradas) {
    const c = entradas[0][0];
    if (c) this.port.postMessage(c.slice(0));
    return true;
  }
});
