// Engine DSP — runs INSIDE the AudioWorklet (sample-accurate, no streaming).
// Dart only sends control parameters; every sample is generated at audio rate
// from continuously smoothed state.
//
// Physical model (no oscillator buzz anywhere in the engine note):
//   crank phase accumulator -> cylinder firing events
//   each firing = low-mid THUMP (60-350 Hz resonator) + broadband NOISE BURST
//   -> per-bank exhaust WAVEGUIDE (quarter-wave tube, damped feedback loop)
//   -> asymmetric saturation -> hollow-steel pipe resonance -> dynamic muffler LPF
// On top of the pulses sits a 24-harmonic Fourier series of the firing frequency
// shaped by per-engine formants (chest thump / hollow header / metallic rasp),
// with phase jitter so high harmonics smear into bands instead of buzzing.
// V8s get a crank-locked idle lope (per-cylinder amplitude pattern + slow AM).
// Independent layers: intake roar (noise formant 180-450 Hz), cooling-fan air
// roar (pink noise), valvetrain tick, chassis resonance, turbo/supercharger,
// BOV + flutter, ECU pops (dry), hysteresis rev-limiter cut + re-ignition crack.
// Optional real-recording player: a user sample is pitch-shifted by rpm and
// looped seamlessly, gated by the same rev limiter.
class EngineDSP {
  constructor(sr) {
    this.sr = sr;
    this.p = null;
    // per-bank state (max 2 banks)
    this.thImp = new Float64Array(2); this.thLp = new Float64Array(2); this.thDc = new Float64Array(2);
    this.thY1 = new Float64Array(2); this.thY2 = new Float64Array(2);
    this.nEnv = new Float64Array(2); this.nLp = new Float64Array(2);
    this.buf = [new Float64Array(2048), new Float64Array(2048)];
    this.bw = [0, 0]; this.bL = [100, 100]; this.dLp = [0, 0];
    this.nb = 1; this.ang = [0]; this.bank = [0];
    this.seed = 0x2545F491;
    // params from the main thread (targets) + smoothed state
    this.t = { rpm: 0, throttle: 0, boost: 0, running: false, starting: false, atLimiter: false, limHz: 0, limDuty: 0.5 };
    this.rpm = 0; this.thr = 0; this.boost = 0;
    this.rpm2 = 0; this.thr2 = 0; this.boost2 = 0;
    this.haveParams = false; this.lastThr = 0;
    this.phase = 0; this.next = 0; this.engGain = 0;
    this.gate = 0; this.cut = false; this.cutPrev = false;
    // layers
    this.mLow = 0; this.mBand = 0; this.mF = 0.1; this.mQinv = 0.3;
    this.chA = 0; this.chC1 = 0; this.chC2 = 0; this.chY1 = 0; this.chY2 = 0;
    this.thA = 0; this.thC1 = 0; this.thC2 = 0;
    this.iLow = 0; this.iBand = 0; this.bark = 0;
    this.fLow = 0; this.fBand = 0; this.pk0 = 0; this.pk1 = 0; this.pk2 = 0;
    this.tickEnv = 0; this.tickLp = 0; this.tickPrev = 0;
    this.skidS = 0; this.kPh = 0; this.sLow = 0; this.sBand = 0; this.rubLp = 0;
    this.tp1 = 0; this.tp2 = 0; this.tp3 = 0; this.tS = 0; this.tLow = 0; this.tBand = 0; this.whoosh = 0;
    this.hissPrev = 0; this.flutLp = 0;
    this.bov = 0; this.flut = 0; this.flutAmp = 0; this.flutTimer = 0; this.flutLeft = 0;
    this.boostHot = false; this.peakN = 0;
    this.popHot = false; this.popTimer = 0; this.popSpan = 1; this.popPendT = -1; this.popPendAmp = 0;
    this.lpf1 = 0; this.lpf2 = 0; this.hpX = 0; this.hpY = 0; this.dcA = 0;
    this.cutEvents = 0; this.popEvents = 0;
    this.bangE = 0; this.bangLp = 0; this.bangPh = 0; this.hornE = 0; this.hornA = 0; this.hornB = 0; this.muteG = 0;
    this.harmA = new Float64Array(24); this.harmT = new Float64Array(24); this.harmUp = 0;
    this.hj = 0; this.cutEnv = 0; this.kickE = 0; this.bangNz = 1.3; this.dryT = 0; this.onEvent = null;
    this.harmW = null; this.formants = null; this.cylAmp = null; this.ncyl = 4;
    this.smp = null; this.smpPos = 0; this.smpMix = 0; this.smpMixS = 0;
    this.snd = null;
    this.g = {}; this.dAl = 0.3; this.fcBase = 3000; this.exGain = 1;
  }

  noise() {
    let s = this.seed;
    s = (s ^ (s << 13)) >>> 0; s ^= s >>> 17; s = (s ^ (s << 5)) >>> 0;
    this.seed = s >>> 0;
    return (this.seed & 0xFFFFFF) / 8388608.0 - 1.0;
  }
  rnd() { return (this.noise() + 1) * 0.5; }

  configure(p) {
    this.p = p;
    const d = (v, x) => (v === undefined ? x : v);
    this.bank = p.bank; this.ang = p.angles01;
    this.nb = Math.max.apply(null, p.bank) + 1;
    const sr = this.sr;
    const ex = Math.max(0, Math.min(2, Math.round(p.exhaust)));
    const tone = Math.max(-1, Math.min(1, d(p.exhaustTone, 0)));
    this.g = {
      thumpGain: d(p.thumpGain, 1.0), noiseGain: d(p.noiseGain, 0.6), noiseHz: d(p.noiseHz, 1800),
      pipeFb: Math.min(0.78, d(p.pipeFb, 0.5) + 0.08 * ex + 0.12 * Math.max(0, tone)),
      drive: d(p.drive, 1.6), metalGain: d(p.metalGain, 0.5) * (1 + 0.9 * tone),
      intakeGain: d(p.intakeGain, 0.6), intakeHz: d(p.intakeHz, 300),
      fanHz: d(p.fanHz, 1100), tick: d(p.tick, 0.25), crack: d(p.crack, 0.6), vvt: d(p.vvt, 0),
      harmGain: d(p.harmGain, 0), lope: d(p.lope, 0), idleGain: d(p.idleGain, 1.0), chassisGain: d(p.chassisGain, 0.5), bark: d(p.intakeBark, 0), fan: d(p.fanRoar, 0),
    };
    this.harmW = p.harmW || null;
    const fm = p.formants || [[120, 1.0, 80], [420, 0.8, 160], [1800, 0.4, 700]];
    this.formants = fm.map((f, i) => [f[0] * (i === 1 ? 1 + 0.2 * tone : 1),
      f[1] * (i === 0 ? 1 - 0.25 * tone : (i === 2 ? Math.max(0.1, 1 + 0.9 * tone) : 1)), f[2]]);
    this.cylAmp = p.cylAmp || null; this.ncyl = p.angles01.length;
    this.harmA.fill(0); this.harmT.fill(0);
    // thump resonator (fixed frequency => low-mid body, never a buzz)
    const tr = Math.exp(-1 / (0.010 * sr)), thHz = d(p.thumpHz, 90); // low Q: a body, not a ringing tone
    this.thC1 = 2 * tr * Math.cos(2 * Math.PI * thHz / sr); this.thC2 = tr * tr;
    this.thA = (1 - tr) * 1.2;
    // chassis / block resonance
    const cr = Math.exp(-1 / (0.012 * sr)), cHz = d(p.chassisHz, 55);
    this.chC1 = 2 * cr * Math.cos(2 * Math.PI * cHz / sr); this.chC2 = cr * cr; this.chA = 1 - cr;
    // exhaust tubes: quarter-wave (negative reflection) => hollow, odd harmonics.
    // Bassy tone = longer/lower tube, metallic tone = shorter/higher.
    const hz0 = Math.max(60, d(p.pipeHz, 160) * (1 + 0.25 * tone));
    for (let b = 0; b < 2; b++) {
      this.bL[b] = Math.max(8, Math.min(2000, Math.round(sr / (2 * hz0 * (b === 0 ? 1 : 1.07)))));
      this.buf[b].fill(0); this.dLp[b] = 0;
    }
    this.dAl = 1 - Math.exp(-2 * Math.PI * (1300 + 1500 * ex + 900 * tone) / sr); // loop losses damp the tube's upper partials
    this.fcBase = [2300.0, 4400.0, 9000.0][ex] * (1 + 0.3 * tone) * d(p.fcMul, 1.0);
    this.exGain = [1.0, 1.12, 1.35][ex];
    // hollow-steel pipe resonance (300-900 Hz), fixed, low Q
    const mHz = d(p.metalHz, 520) * (1 + 0.15 * tone);
    this.mF = 2 * Math.sin(Math.PI * Math.min(mHz / sr, 0.2));
    this.mQinv = 1 / d(p.metalQ, 3);
    this.mLow = this.mBand = 0;
    this.next = 0;
    this.thY1.fill(0); this.thY2.fill(0); this.chY1 = this.chY2 = 0;
  }

  // limiter: one round "braap" edge per bounce, mostly thump and little hiss
  bounce(a) {
    this.bangE = Math.min(1.5, this.bangE + a);
    this.bangNz = 0.35; this.kickE = 1;
    if (this.onEvent) this.onEvent('pop');
    this.thImp[0] += a * 2.2; if (this.nb > 1) this.thImp[1] += a * 1.8;
    this.nEnv[0] = Math.min(2.2, this.nEnv[0] + a * 0.5); this.nEnv[1] = Math.min(2.2, this.nEnv[1] + a * 0.4);
  }

  pop(a) {
    this.popEvents++;
    this.bangNz = 1.3;
    this.bangE = Math.min(1.5, this.bangE + a * 0.8); // the bang heard over a sound bank
    this.dryT = 0.045; // dry crack: the tube's ring is cut short for a moment
    if (this.onEvent) this.onEvent('pop');
    this.thImp[0] += a * 1.8; if (this.nb > 1) this.thImp[1] += a * 1.4;
    this.nEnv[0] = Math.min(2.2, this.nEnv[0] + a * 2.1); this.nEnv[1] = Math.min(2.2, this.nEnv[1] + a * 1.6);
  }

  // ---- engine sound bank: seamless loops at fixed rpm, off and on load ----
  // loops: [{ rpm, load: 0|1, sr, data: Float32Array }]
  setBank(loops) {
    const rpms = Array.from(new Set(loops.map((l) => l.rpm))).sort((a, b) => a - b);
    const pick = (r, load) => loops.find((l) => l.rpm === r && l.load === load);
    const rows = rpms.map((r) => [pick(r, 0) || pick(r, 1), pick(r, 1) || pick(r, 0)]);
    // quiet loops (idle, lifted throttle) are raised part of the way to the loudest
    const level = new Map();
    let ref = 1e-6;
    for (const l of loops) {
      let s = 0; for (let i = 0; i < l.data.length; i++) s += l.data[i] * l.data[i];
      const v = Math.sqrt(s / Math.max(1, l.data.length));
      level.set(l, v); ref = Math.max(ref, v);
    }
    const gain = rows.map((row) => row.map((l) => Math.min(6, Math.pow(ref / Math.max(1e-6, level.get(l)), 0.65))));
    // crank is shared by every loop (they are cut on whole engine cycles), so
    // neighbouring rpm and load loops stay in step while crossfading
    this.snd = { rpms: rpms, rows: rows, gain: gain, crank: 0, norm: 0.3 / ref };
  }
  clearBank() { this.snd = null; }
  bankSample(rpm, thr) {
    const B = this.snd, R = B.rpms, last = R.length - 1;
    let hi = 0; while (hi < last && R[hi] < rpm) hi++;
    const lo = hi > 0 ? hi - 1 : 0;
    const t = hi === lo ? 0 : Math.max(0, Math.min(1, (rpm - R[lo]) / (R[hi] - R[lo])));
    const load = Math.max(0, Math.min(1, thr));
    const wl0 = Math.cos(load * Math.PI / 2), wl1 = Math.sin(load * Math.PI / 2);
    let out = 0;
    for (let n = 0; n < (hi === lo ? 1 : 2); n++) {
      const row = n === 0 ? lo : hi;
      const wr = n === 0 ? Math.cos(t * Math.PI / 2) : Math.sin(t * Math.PI / 2);
      for (let l = 0; l < 2; l++) {
        const L = B.rows[row][l], len = L.data.length;
        const p = (B.crank * L.sr / R[row]) % len;
        const i = Math.floor(p), f = p - i;
        out += wr * (l === 0 ? wl0 : wl1) * B.gain[row][l] * (L.data[i] * (1 - f) + L.data[(i + 1) % len] * f);
      }
    }
    B.crank += rpm / this.sr;
    return out * B.norm;
  }

  // ---- real-recording player ----
  // m: { data: Float32Array(mono), sr, loopStart, loopEnd (samples), refRpm, mix }
  setSample(m) {
    let sum = 0, n = 0;
    for (let i = Math.floor(m.loopStart); i < m.loopEnd; i++) { sum += m.data[i] * m.data[i]; n++; }
    const rms = Math.sqrt(sum / Math.max(1, n));
    this.smp = { data: m.data, sr: m.sr, loopStart: m.loopStart, loopEnd: m.loopEnd, refRpm: m.refRpm,
      xf: Math.min(m.sr * 0.05, (m.loopEnd - m.loopStart) / 4), norm: Math.max(0.05, Math.min(20, 0.2 / Math.max(1e-6, rms))) };
    this.smpPos = m.loopStart;
    this.smpMix = m.mix === undefined ? 0.85 : m.mix;
  }
  setSampleMix(mix, refRpm) { this.smpMix = mix; if (this.smp && refRpm > 0) this.smp.refRpm = refRpm; }
  clearSample() { this.smp = null; this.smpMix = 0; }
  rd(data, pos) { const i = Math.floor(pos), f = pos - i; return data[i] * (1 - f) + data[i + 1] * f; }

  // Called when a control-parameter message arrives (~60 Hz).
  setParams(q) {
    const p = this.p, t = q;
    if (!this.haveParams) {
      this.rpm = this.rpm2 = t.rpm; this.thr = this.thr2 = t.throttle; this.boost = this.boost2 = t.boost;
      this.lastThr = t.throttle; this.haveParams = true;
    }
    this.t = t;
    if (!p) return;
    // intake bark: sharp throttle openings
    const dthr = t.throttle - this.lastThr;
    if (dthr > 0.04) this.bark = Math.min(2.5, this.bark + this.g.bark * dthr * 3);
    this.lastThr = t.throttle;
    const nMax = p.maxBoost > 0 ? p.maxBoost : 1.0;
    if (t.throttle > 0.5 && t.boost > 0.2 && p.boostKind === 1) {
      this.boostHot = true; this.peakN = Math.max(this.peakN, Math.min(1, t.boost / nMax));
    }
    if (this.boostHot && t.throttle < 0.2) {
      this.boostHot = false;
      if (p.boostKind === 1 && p.turbo > 0.05) {
        this.bov = (0.3 + 0.7 * this.peakN) * (0.5 + 0.5 * p.turbo);
        this.flutLeft = 3 + Math.round(this.peakN * 4); this.flutAmp = 0.9; this.flutTimer = 0;
      }
      this.peakN = 0;
    }
    if (t.throttle > 0.45 && t.rpm > 3000) this.popHot = true;
    if (this.popHot && t.throttle < 0.1) {
      this.popHot = false;
      if (p.pops > 0.05 && t.running && t.rpm > 2500) { this.popSpan = 0.8 + 1.8 * p.pops; this.popTimer = this.popSpan; }
    }
  }

  render(out, n) {
    const p = this.p, sr = this.sr, invSr = 1 / sr, t = this.t, g = this.g;
    if (!p) { for (let i = 0; i < n; i++) out[i] = 0; return; }
    const nMax = p.maxBoost > 0 ? p.maxBoost : 1.0;
    const bovDecay = Math.exp(-invSr / 0.35), flutDecay = Math.exp(-invSr / 0.012), bangDecay = Math.exp(-invSr / 0.03);
    const isTurbo = p.boostKind === 1, isSuper = p.boostKind === 2;
    const limiterRpm = p.limiterRpm, k = 0.004, ang = this.ang, bank = this.bank;
    const mask = 2047;
    const sm = (v) => { v = v < 0 ? 0 : v > 1 ? 1 : v; return v * v * (3 - 2 * v); };
    const fb = g.pipeFb;
    const noiseAl = 1 - Math.exp(-2 * Math.PI * g.noiseHz * invSr);
    const idleRpm = p.idleRpm || 750;

    for (let i = 0; i < n; i++) {
      // ---- per-sample parameter smoothing ----
      this.rpm += (t.rpm - this.rpm) * k;       this.rpm2 += (this.rpm - this.rpm2) * k;
      this.thr += (t.throttle - this.thr) * k;  this.thr2 += (this.thr - this.thr2) * k;
      this.boost += (t.boost - this.boost) * k; this.boost2 += (this.boost - this.boost2) * k;
      const rpm = this.rpm2, thr = this.thr2, boost = this.boost2;
      // idle airflow is ~30%: the engine is never silent when parked
      const load = 0.3 + 0.7 * thr;
      this.engGain += ((t.running ? 1.0 : 0.0) - this.engGain) * 0.002;
      const rr = Math.min(1.2, rpm / limiterRpm);

      // ---- rev limiter: 100% cut, gated at the sim's measured cadence ----
      if (t.atLimiter && t.running) {
        const lh = t.limHz > 0 ? t.limHz : p.bounceHz;
        const duty = t.limDuty > 0 ? Math.min(0.42, Math.max(0.2, t.limDuty)) : 0.5;
        this.gate += lh * invSr; if (this.gate >= 1) this.gate -= 1;
        const was = this.cut; this.cut = this.gate < duty;
        if (this.cut && !was) this.cutEvents++;
      } else { this.gate = 0; this.cut = false; }
      if (this.cutPrev && !this.cut && t.atLimiter) this.bounce((0.3 + 0.4 * g.crack) * (0.8 + 0.4 * this.rnd()));
      this.cutPrev = this.cut;
      // ~2 ms edges so the chop is sharp but never clicks; a short surge after it
      this.cutEnv += ((this.cut ? 1 : 0) - this.cutEnv) * 0.012;
      this.kickE *= 0.9992;
      const chop = (1 - 0.84 * this.cutEnv) * (1 + 0.45 * this.kickE);

      // ---- crank phase -> firings: thump + noise burst ----
      if (t.running && rpm > 40) {
        this.phase += rpm / 120 * invSr;
        if (this.phase >= 1) { this.phase -= 1; this.next = 0; }
        while (this.next < ang.length && this.phase >= ang[this.next]) {
          {
            let amp = (0.88 + 0.24 * this.rnd()) * (0.2 + 0.8 * load) * (0.95 + 0.3 * Math.min(1, rr));
            if (this.cut) amp *= 0.1;
            if (t.starting || rpm < 350) amp *= 0.45;
            if (thr < 0.03 && rpm > idleRpm * 1.8 && p.pops > 0.05) amp *= 0.3; // decel fuel cut
            if (g.lope > 0) { // crank-locked idle lope: uneven cylinder strength + slow AM, strongest at idle
              const lf = 1 + 1.5 * Math.max(0, 1 - (rpm - idleRpm) / 1500);
              let m = 1 + g.lope * 0.35 * lf * Math.sin(2 * Math.PI * this.phase);
              if (this.cylAmp) m *= 1 + g.lope * 0.5 * lf * (this.cylAmp[this.next] - 1);
              amp *= Math.max(0.25, m);
            }
            const bk = bank[this.next];
            this.thImp[bk] += amp * g.thumpGain;
            this.nEnv[bk] = Math.min(1.6, this.nEnv[bk] + amp * g.noiseGain);
            this.tickEnv = Math.min(1.0, this.tickEnv + amp * g.tick);
          }
          this.next++;
        }
      }

      // ---- ECU pops & bangs on lift ----
      if (this.popTimer > 0) {
        this.popTimer -= invSr;
        if (t.throttle < 0.15 && rpm > 1800 && t.running) {
          const rate = p.pops * (14 + rpm / 500) * (this.popTimer / this.popSpan);
          if (this.rnd() < rate * invSr) {
            const amp = 0.4 + 0.6 * this.rnd(); this.pop(amp);
            if (this.rnd() < 0.3) { this.popPendT = 0.025 + 0.035 * this.rnd(); this.popPendAmp = amp * 0.7; }
          }
        } else if (t.throttle >= 0.3) { this.popTimer = 0; }
      }
      if (this.popPendT >= 0) { this.popPendT -= invSr; if (this.popPendT < 0) this.pop(this.popPendAmp); }

      // ---- exhaust: per-bank thump + noise burst through a waveguide tube ----
      let fbEff = this.cut ? fb * 0.75 : fb; // let the pipe tail ring into the gap
      let nEnvDecay = 0.992, thDecay = 0.7;
      if (this.dryT > 0) { fbEff *= 0.5; nEnvDecay = 0.965; thDecay = 0.4; this.dryT -= invSr; } // dry pops: short crack
      // ---- 24-harmonic Fourier series of the firing frequency (formant-shaped) ----
      let hSum = 0;
      if (g.harmGain > 0 && this.harmW && t.running) {
        if ((++this.harmUp & 31) === 0) {
          const ff = rpm / 60 * this.ncyl / 2, F = this.formants, W = this.harmW;
          for (let kk = 1; kk <= 24; kk++) {
            const f = kk * ff; let env = 0;
            for (let q = 0; q < F.length; q++) { const sg = Math.max(F[q][2], 0.6 * ff), z = (f - F[q][0]) / sg; env += F[q][1] * Math.exp(-0.5 * z * z); }
            this.harmT[kk - 1] = W[kk - 1] * env / (1 + (f / 3500) * (f / 3500));
          }
        }
        const th = 2 * Math.PI * this.phase * this.ncyl + this.hj;
        const sn = Math.sin(th), cs2 = 2 * Math.cos(th), A = this.harmA, T = this.harmT;
        A[0] += (T[0] - A[0]) * 0.01;
        let sk2 = 0, sk1 = sn, h = A[0] * sn;
        for (let kk = 2; kk <= 24; kk++) {
          const sk = cs2 * sk1 - sk2;
          A[kk - 1] += (T[kk - 1] - A[kk - 1]) * 0.01;
          h += A[kk - 1] * sk; sk2 = sk1; sk1 = sk;
        }
        this.hj += this.noise() * 0.03 - this.hj * 0.002; // phase jitter: line width grows with harmonic number
        hSum = h * g.harmGain * 0.1 * chop * (0.3 + 0.7 * load) / this.nb;
      }
      let pipe = 0;
      for (let b = 0; b < this.nb; b++) {
        // thump: impulse (smoothed) into a fixed 2nd-order resonator
        const imp = this.thImp[b]; this.thImp[b] = imp * thDecay;
        this.thLp[b] += (imp - this.thLp[b]) * 0.5;
        // zero-mean excitation: a pulse train is mostly DC, which a low-frequency
        // resonator would amplify ~45x. Ring, don't integrate.
        this.thDc[b] += (this.thLp[b] - this.thDc[b]) * 0.0006;
        const exc = this.thLp[b] - this.thDc[b];
        const th = this.thA * exc + this.thC1 * this.thY1[b] - this.thC2 * this.thY2[b];
        this.thY2[b] = this.thY1[b]; this.thY1[b] = th;
        // noise burst, band-limited by the burst brightness
        const nz = this.noise() * this.nEnv[b]; this.nEnv[b] *= nEnvDecay;
        this.nLp[b] += (nz - this.nLp[b]) * noiseAl;
        const inp = th + hSum + this.nLp[b] * (0.35 + 0.5 * Math.min(1, rr)); // burst/air content grows with rpm
        // quarter-wave tube: negative reflection, damped feedback loop
        const bl = this.buf[b], L = this.bL[b];
        const dl = bl[(this.bw[b] - L) & mask];
        this.dLp[b] += (dl - this.dLp[b]) * this.dAl;
        const y = inp - fbEff * this.dLp[b];
        bl[this.bw[b] & mask] = y; this.bw[b] = (this.bw[b] + 1) & mask;
        pipe += y;
      }
      // asymmetric saturation (more squash on the negative lobe: even harmonics, warmth)
      const d1 = g.drive, d2 = g.drive * 1.8;
      let e = pipe > 0 ? Math.tanh(d1 * pipe) / d1 : Math.tanh(d2 * pipe) / d2;
      this.dcA += (e - this.dcA) * 0.002; e -= this.dcA; // asymmetric saturation makes DC: remove it
      // hollow-steel pipe resonance (fixed 300-900 Hz, low Q: a "bong", never a whine)
      for (let it = 0; it < 2; it++) {
        this.mLow += this.mF * 0.5 * this.mBand;
        const mh = e - this.mLow - this.mQinv * this.mBand;
        this.mBand += this.mF * 0.5 * mh;
      }
      e += this.mBand * this.mQinv * g.metalGain * 1.2;
      // idle level: each engine is lifted to a clear, rhythmic idle that fades out by idle+1400 rpm
      const iw0 = Math.max(0, 1 - (rpm - idleRpm) / 1400), idleLift = 1 + (g.idleGain - 1) * iw0 * iw0;
      e *= this.engGain * this.exGain * (0.5 + 1.3 * Math.min(1, rr)) * idleLift; // engines get clearly louder as they rev
      // dynamic muffler low-pass: opens with rpm and throttle
      const fc = this.fcBase * (0.55 + 0.45 * Math.min(1, 0.6 * load + 0.6 * rr));
      const al = (2 * Math.PI * fc * invSr) / (1 + 2 * Math.PI * fc * invSr);
      this.lpf1 += (e - this.lpf1) * al; this.lpf2 += (this.lpf1 - this.lpf2) * al;
      e = this.lpf2;
      // ---- real recording: pitch-shifted by rpm, seamless loop, gated by the limiter ----
      let smpOut = 0;
      this.smpMixS += (this.smpMix - this.smpMixS) * 0.001;
      if (this.smp && this.smpMixS > 0.001) {
        const S = this.smp, ll = S.loopEnd - S.loopStart;
        this.smpPos += Math.max(0.25, Math.min(4, rpm / S.refRpm)) * (S.sr / sr);
        if (this.smpPos >= S.loopEnd) this.smpPos -= ll;
        let v = this.rd(S.data, this.smpPos);
        if (this.smpPos > S.loopEnd - S.xf) { // equal-power crossfade into the loop start: no seam click
          const tt = (this.smpPos - (S.loopEnd - S.xf)) / S.xf;
          v = Math.cos(tt * Math.PI / 2) * v + Math.sin(tt * Math.PI / 2) * this.rd(S.data, this.smpPos - ll);
        }
        smpOut = v * S.norm * this.smpMixS * (0.35 + 0.65 * load) * (0.55 + 0.9 * Math.min(1, rr)) * (1 + 1.6 * iw0 * iw0) * chop * this.engGain; // clear idle with a recording too
        e *= (1 - 0.92 * Math.min(1, this.smpMixS)); // the recording replaces the synthesized exhaust
      }

      // ---- chassis / block vibration: fixed low resonance driven by the thump ----
      const cy = this.chA * ((this.thLp[0] - this.thDc[0]) + (this.thLp[1] - this.thDc[1])) + this.chC1 * this.chY1 - this.chC2 * this.chY2;
      this.chY2 = this.chY1; this.chY1 = cy;
      const chassis = cy * g.chassisGain * (0.5 + 0.5 * load) * this.engGain * 0.35 * idleLift;

      // ---- valvetrain tick / mechanical idle tick (band-limited click per firing) ----
      this.tickLp += (this.noise() - this.tickLp) * 0.3;
      const tk = (this.tickLp - this.tickPrev) * this.tickEnv * 0.10 * this.engGain * (1 + 1.2 * (1 - Math.min(1, rr * 2)));
      this.tickPrev = this.tickLp; this.tickEnv *= 0.94;

      // ---- intake roar: noise formant 180-450 Hz that swells when the throttle opens ----
      const vvtB = (g.vvt || 0) * sm((rpm - 4000) / 1500);
      const ic = g.intakeHz * (0.75 + 0.5 * rr) * (1 + 0.5 * vvtB);
      const iF = 2 * Math.sin(Math.PI * Math.min(ic * invSr, 0.2));
      const iw = this.noise();
      for (let it = 0; it < 2; it++) { // two half-steps (stable at higher centres)
        this.iLow += iF * 0.5 * this.iBand;
        const ih = iw - this.iLow - 0.45 * this.iBand;
        this.iBand += iF * 0.5 * ih;
      }
      this.bark *= 0.99985;
      const air = Math.pow(thr, 1.3) * (0.3 + 0.7 * Math.min(1, rr * 1.2)) + 0.06; // some suction even at idle
      const intake = this.iBand * 0.7 * g.intakeGain * (0.25 + 0.9 * p.intake) * (1 + 6 * vvtB) * air * (1 + 1.5 * this.bark) * this.engGain;

      // ---- cooling-fan air roar: pink noise that builds with rpm (absent with electric fans) ----
      let fan = 0;
      if (g.fan > 0.001) {
        const w = this.noise();
        this.pk0 = 0.99765 * this.pk0 + w * 0.0990460;
        this.pk1 = 0.96300 * this.pk1 + w * 0.2965164;
        this.pk2 = 0.57000 * this.pk2 + w * 1.0526913;
        const pink = (this.pk0 + this.pk1 + this.pk2 + w * 0.1848) * 0.25;
        const fF = 2 * Math.sin(Math.PI * Math.min(g.fanHz * (0.7 + 0.6 * rr) * invSr, 0.2));
        this.fLow += fF * this.fBand;
        const fh = pink - this.fLow - 0.9 * this.fBand;
        this.fBand += fF * fh;
        fan = this.fBand * g.fan * 0.75 * Math.pow(Math.min(1, rr * 1.1), 1.7) * (0.35 + 0.65 * thr) * this.engGain;
      }

      // ---- turbo whistle / supercharger whine (forced induction only) ----
      let charger = 0;
      if (isTurbo && p.turbo > 0) {
        // compressor: a thin tone (shaft speed x blade count, 1.1-3.7 kHz) with a slightly
        // detuned twin + a narrow band of aero noise riding the same pitch; it follows the
        // turbo's own inertia, and stays well under the exhaust.
        const n01 = Math.max(0, Math.min(1, boost / nMax));
        this.tS += (n01 - this.tS) * 0.0005;
        const nS = this.tS, tf = 1100 + 2600 * nS;
        this.tp1 += tf * invSr; if (this.tp1 >= 1) this.tp1 -= 1;
        this.tp3 += tf * 1.011 * invSr; if (this.tp3 >= 1) this.tp3 -= 1;
        const tone = Math.sin(2 * Math.PI * this.tp1) + 0.55 * Math.sin(2 * Math.PI * this.tp3) + 0.22 * Math.sin(4 * Math.PI * this.tp1);
        const gq = 2 * Math.sin(Math.PI * tf * invSr), nzT = this.noise();
        this.tLow += gq * this.tBand;
        const hi = nzT - this.tLow - 0.14 * this.tBand;
        this.tBand += gq * hi;
        const aW = p.turbo * 0.12 * Math.pow(nS, 1.4) * (0.35 + 0.65 * thr);
        charger += aW * (0.4 * tone + 2.2 * this.tBand);
        this.whoosh += (this.noise() - this.whoosh) * 0.05;
        charger += this.whoosh * 0.12 * p.turbo * nS * nS;
      } else if (isSuper && p.turbo > 0) {
        this.tp2 += rpm / 60 * 7 * invSr; if (this.tp2 >= 1) this.tp2 -= 1;
        const aS = p.turbo * 0.08 * (0.3 + 0.7 * thr) * Math.min(1, rr);
        charger += aS * (Math.sin(2 * Math.PI * this.tp2) + 0.4 * Math.sin(4 * Math.PI * this.tp2) + 0.2 * Math.sin(6 * Math.PI * this.tp2));
      }

      // ---- blow-off valve hiss + compressor flutter ----
      let bovOut = 0;
      if (this.bov > 0.001 || this.flut > 0.001 || this.flutLeft > 0) {
        const nz = this.noise();
        bovOut += (nz - this.hissPrev) * this.bov * 0.4; this.hissPrev = nz; this.bov *= bovDecay;
        this.flutTimer -= 1;
        if (this.flutLeft > 0 && this.flutTimer <= 0) { this.flut = this.flutAmp; this.flutAmp *= 0.78; this.flutLeft--; this.flutTimer = 0.075 * sr; }
        this.flutLp += (this.noise() - this.flutLp) * 0.35;
        bovOut += this.flutLp * this.flut * 0.5; this.flut *= flutDecay;
      }

      // ---- tyres: stick-slip squeal + rubber scrub (wheelspin / lock-up) ----
      let tyre = 0;
      this.skidS += ((t.skid || 0) - this.skidS) * 0.0008;
      if (this.skidS > 0.002) {
        const sk = this.skidS, tg = p.tireGain === undefined ? 1 : p.tireGain, tt = p.tireTone === undefined ? 1 : p.tireTone;
        this.kPh += (22 + 14 * sk) * invSr; if (this.kPh >= 1) this.kPh -= 1;
        const wob = 0.72 + 0.28 * Math.sin(2 * Math.PI * this.kPh);
        const fS = (t.skidHz > 0 ? t.skidHz : 900) * tt;
        const gs = 2 * Math.sin(Math.PI * fS * invSr), nzS = this.noise();
        this.sLow += gs * this.sBand;
        const hs = nzS - this.sLow - 0.06 * this.sBand;
        this.sBand += gs * hs;
        this.rubLp += (this.noise() - this.rubLp) * 0.10;
        tyre = tg * Math.pow(sk, 1.3) * (0.11 * wob * this.sBand + 0.8 * this.rubLp);
      }

      // ---- sound bank: replaces the synthesized engine; turbo, BOV and tyres stay ----
      let bankOut = 0;
      if (this.snd) {
        const crank = Math.min(1, rpm / 350); // fade out as the engine stops
        bankOut = this.bankSample(rpm, thr) * (0.65 + 0.55 * thr) * chop * this.engGain * crank;
        if (this.bangE > 0.001) { // ECU pops and limiter cracks on top of the recording
          this.bangLp += (this.noise() - this.bangLp) * 0.14;
          this.bangPh += 95 * invSr; if (this.bangPh >= 1) this.bangPh -= 1;
          bankOut += this.bangE * (this.bangLp * this.bangNz + 0.55 * Math.sin(2 * Math.PI * this.bangPh)) * this.engGain;
          this.bangE *= bangDecay;
        }
      }

      // ---- master: DC block + warm soft clip ----
      if (this.debug) { // optional per-layer RMS accounting (tools only)
        const D = this.debug;
        D.n++; D.exh += e * e; D.chassis += chassis * chassis; D.tick += tk * tk;
        D.intake += intake * intake; D.fan += fan * fan; D.smp = (D.smp || 0) + smpOut * smpOut; D.other += (charger + bovOut) * (charger + bovOut);
      }
      // ---- horn: two detuned tones ----
      let horn = 0;
      this.hornE += ((t.horn ? 1 : 0) - this.hornE) * 0.004;
      if (this.hornE > 0.001) {
        this.hornA += 415 * invSr; if (this.hornA >= 1) this.hornA -= 1;
        this.hornB += 498 * invSr; if (this.hornB >= 1) this.hornB -= 1;
        horn = this.hornE * 0.22 * (Math.tanh(3 * Math.sin(2 * Math.PI * this.hornA)) + Math.tanh(3 * Math.sin(2 * Math.PI * this.hornB)));
      }
      const mix = (this.snd ? bankOut + charger + bovOut + tyre
        : e + smpOut + chassis + tk + intake + fan + charger + bovOut + tyre) + horn;
      const hp = mix - this.hpX + 0.9974 * this.hpY;
      this.hpX = mix; this.hpY = hp;
      this.muteG += ((t.mute ? 1 : 0) - this.muteG) * 0.003;
      out[i] = Math.tanh(hp * 1.3) * 0.85 * (1 - this.muteG);
    }
  }
}
if (typeof module !== 'undefined') module.exports = { EngineDSP };
