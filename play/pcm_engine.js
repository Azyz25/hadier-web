// Web audio host. The engine DSP (engine_dsp.js) runs inside the AudioWorklet;
// Dart only sends lightweight control parameters (rpm, throttle, boost, flags).
// Also: loads a real engine recording (mp3/wav/mp4 audio track) and hands it to
// the worklet's sample player, and forwards the DSP's pop/limiter events to the
// controller as haptic pulses.
(function () {
  const processorSrc = `
class EngineProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.dsp = new EngineDSP(sampleRate);
    this.lastEv = -1;
    // tell the main thread about exhaust pops / limiter cracks (for controller haptics), throttled
    this.dsp.onEvent = (type) => {
      if (currentTime - this.lastEv > 0.04) { this.lastEv = currentTime; this.port.postMessage({ t: 'ev', type: type }); }
    };
    this.port.onmessage = (e) => {
      const m = e.data;
      if (m.t === 'cfg') this.dsp.configure(m.p);
      else if (m.t === 'par') this.dsp.setParams(m);
      else if (m.t === 'smp') this.dsp.setSample(m);
      else if (m.t === 'smix') this.dsp.setSampleMix(m.mix, m.ref);
      else if (m.t === 'sclr') this.dsp.clearSample();
      else if (m.t === 'bank') { if (m.loops) this.dsp.setBank(m.loops); else this.dsp.clearBank(); }
    };
  }
  process(inputs, outputs) {
    const o = outputs[0];
    this.dsp.render(o[0], o[0].length);
    for (let c = 1; c < o.length; c++) o[c].set(o[0]);
    return true;
  }
}
registerProcessor('engine-dsp', EngineProcessor);
`;

  let ctx = null, node = null, analyser = null, td = null;
  let sampleRate = 0, starting = null, pendingCfg = null, pendingSample = null;
  let sampleInfo = null, cylCount = 4;

  async function init() {
    const dspUrl = new URL('engine_dsp.js', document.baseURI).href;
    const dspSrc = await (await fetch(dspUrl)).text();
    const AC = window.AudioContext || window.webkitAudioContext;
    ctx = new AC({ latencyHint: 'interactive' });
    const url = URL.createObjectURL(
      new Blob([dspSrc + '\n' + processorSrc], { type: 'application/javascript' }));
    await ctx.audioWorklet.addModule(url);
    node = new AudioWorkletNode(ctx, 'engine-dsp', { outputChannelCount: [2] });
    node.port.onmessage = (e) => {
      // exhaust pop / limiter crack => sharp full-strength controller burst
      if (e.data && e.data.t === 'ev' && window.EngineGamepad) window.EngineGamepad.pulse(1.0, 1.0, 60);
    };
    analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    td = new Float32Array(1024);
    node.connect(analyser);
    analyser.connect(ctx.destination);
    sampleRate = ctx.sampleRate;
    if (pendingCfg) node.port.postMessage({ t: 'cfg', p: pendingCfg });
    applyBank();
    if (pendingSample) { node.port.postMessage(pendingSample.msg, [pendingSample.msg.data.buffer]); pendingSample = null; }
  }

  // ---- engine sound banks (assets/sounds/<id>) ----
  let bankWanted = null, bankSent = null;
  const bankCache = {};

  function parseWav(buf) { // 16-bit mono PCM, as written by the generator
    const v = new DataView(buf);
    let at = 12, sr = 32000;
    while (at + 8 <= v.byteLength) {
      const id = String.fromCharCode(v.getUint8(at), v.getUint8(at + 1), v.getUint8(at + 2), v.getUint8(at + 3));
      const size = v.getUint32(at + 4, true);
      if (id === 'fmt ') sr = v.getUint32(at + 12, true);
      if (id === 'data') {
        const data = new Float32Array(size >> 1);
        for (let i = 0; i < data.length; i++) data[i] = v.getInt16(at + 8 + 2 * i, true) / 32768;
        return { sr: sr, data: data };
      }
      at += 8 + size + (size & 1);
    }
    throw new Error('no data chunk');
  }

  async function loadBank(id) {
    const base = new URL('assets/assets/sounds/' + id + '/', document.baseURI).href;
    const get = async (name) => {
      const r = await fetch(base + name);
      if (!r.ok) throw new Error(name + ': ' + r.status);
      return r;
    };
    const meta = await (await get('bank.json')).json();
    return Promise.all(meta.loops.map(async (l) => {
      const w = parseWav(await (await get(l.file)).arrayBuffer());
      return { rpm: l.rpm, load: l.load, sr: w.sr, data: w.data };
    }));
  }

  async function applyBank() {
    const id = bankWanted;
    if (!node || id === bankSent) return;
    bankSent = id;
    let loops = null;
    if (id) {
      try { loops = await (bankCache[id] || (bankCache[id] = loadBank(id))); }
      catch (err) { console.error('sound bank failed', id, err); delete bankCache[id]; }
    }
    if (id === bankWanted) node.port.postMessage({ t: 'bank', loops: loops });
  }

  // ---- real recording: decode, trim, loop region, estimate the recorded rpm ----
  function toMono(buf) {
    const n = buf.length, out = new Float32Array(n), ch = buf.numberOfChannels;
    for (let c = 0; c < ch; c++) { const d = buf.getChannelData(c); for (let i = 0; i < n; i++) out[i] += d[i] / ch; }
    return out;
  }
  // Autocorrelation of the amplitude envelope: the firing frequency => rpm = f * 120 / cylinders.
  function estimateRpm(mono, sr, cyl) {
    const len = Math.min(mono.length, Math.round(sr * 2.5)), start = Math.max(0, Math.floor((mono.length - len) / 2));
    const dec = Math.max(1, Math.round(sr / 4000)), fs = sr / dec, env = [];
    let lp = 0; const a = 1 - Math.exp(-2 * Math.PI * 800 / sr);
    for (let i = 0; i < len; i++) { lp += (Math.abs(mono[start + i]) - lp) * a; if (i % dec === 0) env.push(lp); }
    let mean = 0; for (const v of env) mean += v; mean /= env.length;
    for (let i = 0; i < env.length; i++) env[i] -= mean;
    let r0 = 0; for (const v of env) r0 += v * v; if (r0 <= 0) return { rpm: 3000, conf: 0 };
    let best = 0, bestLag = 0;
    const lo = Math.floor(fs / 260), hi = Math.floor(fs / 20);
    for (let lag = lo; lag <= hi && lag < env.length / 2; lag++) {
      let s = 0; for (let i = 0; i + lag < env.length; i++) s += env[i] * env[i + lag];
      s /= r0;
      if (s > best) { best = s; bestLag = lag; }
    }
    if (!bestLag || best < 0.15) return { rpm: 3000, conf: best };
    const f = fs / bestLag;
    let rpm = f * 120 / Math.max(1, cyl);
    while (rpm < 600) rpm *= 2;
    while (rpm > 8000) rpm /= 2;
    return { rpm: Math.round(rpm), conf: best };
  }

  async function loadSampleBuffer(arrayBuffer, name) {
    const off = new OfflineAudioContext(1, 1, 44100);
    const buf = await off.decodeAudioData(arrayBuffer);
    let mono = toMono(buf);
    const sr = buf.sampleRate;
    // trim silence
    let peak = 0; for (let i = 0; i < mono.length; i++) peak = Math.max(peak, Math.abs(mono[i]));
    const thr = peak * 0.03;
    let a = 0, b = mono.length - 1;
    while (a < b && Math.abs(mono[a]) < thr) a++;
    while (b > a && Math.abs(mono[b]) < thr) b--;
    if (b - a < sr * 0.5) { a = 0; b = mono.length - 1; }
    const len = b - a;
    const loopStart = a + (len > sr * 1.2 ? len * 0.15 : 0), loopEnd = a + (len > sr * 1.2 ? len * 0.9 : len - 2);
    const est = estimateRpm(mono.subarray(Math.floor(loopStart), Math.floor(loopEnd)), sr, cylCount);
    mono = new Float32Array(mono); // own copy for transfer
    const msg = { t: 'smp', data: mono, sr: sr, loopStart: loopStart, loopEnd: loopEnd, refRpm: est.rpm, mix: 0.85 };
    sampleInfo = { name: name || 'recording', seconds: +(buf.length / sr).toFixed(1), refRpm: est.rpm, confidence: +est.conf.toFixed(2), mix: 0.85, loaded: true };
    if (node) node.port.postMessage(msg, [msg.data.buffer]); else pendingSample = { msg: msg };
    return JSON.stringify(sampleInfo);
  }

  function pickSample() {
    // Must run synchronously inside the click handler (user activation) to open the chooser.
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = 'audio/*,video/*,.mp3,.wav,.mp4,.m4a,.ogg,.webm';
      input.style.display = 'none';
      document.body.appendChild(input);
      input.addEventListener('change', async () => {
        const f = input.files && input.files[0];
        document.body.removeChild(input);
        if (!f) { resolve(JSON.stringify({ error: 'No file selected.' })); return; }
        try { resolve(await loadSampleBuffer(await f.arrayBuffer(), f.name)); }
        catch (err) { resolve(JSON.stringify({ error: 'Could not decode this file: ' + (err && err.message ? err.message : err) })); }
      });
      input.addEventListener('cancel', () => { try { document.body.removeChild(input); } catch (e) { /* already gone */ } resolve(JSON.stringify({ error: 'Cancelled.' })); });
      input.click();
    });
  }

  window.EnginePcm = {
    // First call must come from a user gesture.
    start: async function () {
      try {
        if (!starting) starting = init();
        await starting;
        if (ctx.state !== 'running') await ctx.resume();
        return sampleRate;
      } catch (err) {
        console.error('EnginePcm start failed', err);
        return 0;
      }
    },
    configure: function (json) {
      pendingCfg = JSON.parse(json);
      cylCount = pendingCfg.angles01 ? pendingCfg.angles01.length : 4;
      if (node) node.port.postMessage({ t: 'cfg', p: pendingCfg });
      bankWanted = pendingCfg.soundBank || null;
      applyBank();
    },
    setParams: function (rpm, throttle, boost, running, starting_, atLimiter, limHz, limDuty, skid, skidHz, horn, mute) {
      if (!node) return;
      node.port.postMessage({
        t: 'par', rpm: rpm, throttle: throttle, boost: boost,
        running: running, starting: starting_, atLimiter: atLimiter,
        limHz: limHz, limDuty: limDuty, skid: skid, skidHz: skidHz, horn: horn, mute: mute,
      });
    },
    // ---- real engine recording ----
    pickSample: pickSample,
    loadSampleBuffer: loadSampleBuffer,
    setSampleMix: function (mix, refRpm) {
      if (sampleInfo) { sampleInfo.mix = mix; if (refRpm > 0) sampleInfo.refRpm = refRpm; }
      if (node) node.port.postMessage({ t: 'smix', mix: mix, ref: refRpm });
    },
    clearSample: function () {
      sampleInfo = null; pendingSample = null;
      if (node) node.port.postMessage({ t: 'sclr' });
    },
    getSampleInfo: function () { return sampleInfo ? JSON.stringify(sampleInfo) : ''; },

    getLevel: function () {
      if (!analyser) return 0;
      analyser.getFloatTimeDomainData(td);
      let s = 0;
      for (let i = 0; i < td.length; i++) s += td[i] * td[i];
      return Math.sqrt(s / td.length);
    },
    getState: function () { return ctx ? ctx.state : 'none'; },
    // Diagnostics: record the worklet's real output for `seconds`.
    capture: function (seconds) {
      return new Promise((resolve) => {
        const sp = ctx.createScriptProcessor(2048, 1, 1);
        const chunks = [];
        sp.onaudioprocess = (e) => { chunks.push(new Float32Array(e.inputBuffer.getChannelData(0))); };
        node.connect(sp); sp.connect(ctx.destination);
        setTimeout(() => {
          node.disconnect(sp); sp.disconnect();
          const total = chunks.reduce((a, c) => a + c.length, 0);
          const out = new Float32Array(total); let o = 0;
          for (const c of chunks) { out.set(c, o); o += c.length; }
          resolve(out);
        }, seconds * 1000);
      });
    },
  };

  // Browsers suspend audio until a gesture: resume on any interaction.
  const resume = () => { if (ctx && ctx.state === 'suspended') ctx.resume(); };
  ['pointerdown', 'keydown', 'touchstart'].forEach(
    (ev) => window.addEventListener(ev, resume, { passive: true }));
})();
