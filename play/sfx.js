// One-shot cabin sounds, played from the Flutter assets.
(function () {
  let ctx = null;
  const buffers = {};
  const playing = {};

  function context() {
    if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === 'suspended') ctx.resume();
    return ctx;
  }
  // browsers only let audio start from a gesture
  addEventListener('pointerdown', context);
  addEventListener('keydown', context);

  function load(name) {
    if (!buffers[name]) {
      buffers[name] = fetch(new URL('assets/assets/sfx/' + name + '.wav', document.baseURI))
        .then((r) => r.arrayBuffer())
        .then((b) => context().decodeAudioData(b));
    }
    return buffers[name];
  }

  window.EngineSfx = {
    // "stop:name" silences a sound that is still playing
    play(name) {
      if (name.startsWith('stop:')) {
        const key = name.slice(5);
        const current = playing[key];
        delete playing[key];
        if (current && current.source) current.source.stop();
        return;
      }
      const ticket = (playing[name] = {});
      load(name).then((buffer) => {
        if (playing[name] !== ticket && name === 'takbeer') return;
        const source = context().createBufferSource();
        source.buffer = buffer;
        source.connect(ctx.destination);
        ticket.source = source;
        source.start();
      }).catch(() => { delete buffers[name]; });
    },
  };
})();
