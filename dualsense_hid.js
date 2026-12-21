// DualSense output-report builder (pure functions; unit-tested in Node:
// tool/hid_check.js). Layout follows the community-documented report 0x02 (USB,
// 47 data bytes) and 0x31 (Bluetooth, 77 data bytes, trailing CRC32 over
// 0xA2 + 0x31 + data[0..72]):
//   common[0]  valid flags 0   common[1]  valid flags 1
//   common[2]  right (weak) motor   common[3]  left (strong) motor
//   common[10] R2 trigger mode, [11..20] params
//   common[21] L2 trigger mode, [22..31] params
//   common[44..46] lightbar r,g,b
// Trigger effect modes: 0x00 off, 0x01 continuous resistance (start, force),
// 0x02 section resistance (start, end, force), 0x26 vibration (zones+freq).
(function (root) {
  function crc32(bytes) {
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) {
      crc ^= bytes[i];
      for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xEDB88320 & -(crc & 1));
    }
    return (~crc) >>> 0;
  }

  const clamp8 = (v) => Math.max(0, Math.min(255, Math.round(v || 0)));
  const clamp01 = (v) => Math.max(0, Math.min(1, v || 0));

  // o: { weak, strong, l2:{mode,params[]}, r2:{mode,params[]}, rgb:[r,g,b] }
  function buildCommon(o) {
    const c = new Uint8Array(47);
    c[0] = 0xFF;                              // enable rumble/haptics/trigger effects
    c[1] = 0x01 | 0x02 | 0x04 | 0x10 | 0x40;  // + lightbar etc.
    c[2] = clamp8(o.weak); c[3] = clamp8(o.strong);
    const r2 = o.r2 || { mode: 0, params: [] }, l2 = o.l2 || { mode: 0, params: [] };
    c[10] = r2.mode & 0xFF; for (let i = 0; i < 10; i++) c[11 + i] = clamp8(r2.params[i]);
    c[21] = l2.mode & 0xFF; for (let i = 0; i < 10; i++) c[22 + i] = clamp8(l2.params[i]);
    const rgb = o.rgb || [0, 0, 0];
    c[44] = clamp8(rgb[0]); c[45] = clamp8(rgb[1]); c[46] = clamp8(rgb[2]);
    return c;
  }

  // USB: sendReport(0x02, data[47])
  function usbReport(o) { return { id: 0x02, data: buildCommon(o) }; }

  // Bluetooth: sendReport(0x31, data[77]). data[0]=seq<<4, data[1]=0x10 tag,
  // data[2..48]=common, data[73..76]=CRC32 (LE) over 0xA2,0x31,data[0..72].
  function btReport(o, seq) {
    const d = new Uint8Array(77);
    d[0] = ((seq & 0x0F) << 4); d[1] = 0x10;
    d.set(buildCommon(o), 2);
    const buf = new Uint8Array(2 + 73);
    buf[0] = 0xA2; buf[1] = 0x31; buf.set(d.subarray(0, 73), 2);
    const crc = crc32(buf);
    d[73] = crc & 0xFF; d[74] = (crc >>> 8) & 0xFF; d[75] = (crc >>> 16) & 0xFF; d[76] = (crc >>> 24) & 0xFF;
    return { id: 0x31, data: d };
  }

  // ---- trigger effects ----
  const TRIGGER_OFF = { mode: 0x00, params: [] };
  // Continuous resistance: from `start` (0..255 of travel) with `force` (0..255).
  function resistance(start, force) { return { mode: 0x01, params: [clamp8(start), clamp8(force)] }; }
  const rigid = resistance; // legacy name
  // Section resistance: a wall between start..end with `force`; free outside it.
  function section(start, end, force) { return { mode: 0x02, params: [clamp8(start), clamp8(end), clamp8(force)] }; }
  // Pack ten 3-bit zone strengths into 4 little-endian bytes.
  function packZones(strengths) {
    let v = 0;
    for (let i = 0; i < 10; i++) v |= ((strengths[i] || 0) & 7) << (3 * i);
    return [v & 0xFF, (v >>> 8) & 0xFF, (v >>> 16) & 0xFF, (v >>> 24) & 0xFF];
  }
  // Vibrating trigger: zones firstZone..9 at amplitude 0..1, `freqHz` pulses per second.
  function vibration(freqHz, amplitude, firstZone) {
    const fz = firstZone === undefined ? 4 : firstZone, st = new Array(10).fill(0), amp = Math.round(clamp01(amplitude) * 7);
    let mask = 0;
    for (let z = fz; z < 10; z++) { st[z] = amp; mask |= (1 << z); }
    const packed = packZones(st);
    return { mode: 0x26, params: [mask & 0xFF, (mask >>> 8) & 0xFF, packed[0], packed[1], packed[2], packed[3], 0, 0, clamp8(freqHz), 0] };
  }

  // L2 clutch: a bite-point wall whose force/depth follow the installed clutch.
  //   Stock = 0x40 (light), Sport / Stage 2 = 0x90, Twin-Plate = 0xFF (super stiff).
  function clutchTrigger(spec) {
    if (!spec) return TRIGGER_OFF;
    const st = clamp01(spec.pedalStiffness);
    const tier = st < 0.4 ? 0 : (st < 0.8 ? 1 : 2);
    const force = [0x40, 0x90, 0xFF][tier];
    const depth = [60, 85, 120][tier];          // how deep the wall is
    const start = 255 * (0.6 - 0.4 * clamp01(spec.bitePoint)); // later bite => earlier wall
    return section(start, Math.min(255, start + depth), force);
  }

  // R2 gas: continuous resistance that stiffens with engine load and rpm; at the
  // rev limiter it switches to a vibration pulsing at the limiter's bounce rate.
  function gasTrigger(load, rr, atLimiter, limiterHz) {
    if (atLimiter) return vibration(Math.max(6, Math.min(40, limiterHz || 14)), 1.0, 4);
    const stiff = clamp01(0.6 * clamp01(rr) + 0.4 * clamp01(load));
    return resistance(12, 24 + 200 * stiff);
  }

  const api = { crc32, buildCommon, usbReport, btReport, resistance, rigid, section, vibration, packZones, clutchTrigger, gasTrigger, TRIGGER_OFF };
  if (typeof module !== 'undefined') module.exports = api; else root.DualSenseHid = api;
})(typeof window !== 'undefined' ? window : globalThis);
