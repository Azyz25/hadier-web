// Gamepad bridge for the web build.
//  * poll(): standard Gamepad API snapshot (DualSense / DualShock 4 / Xbox)
//  * haptics: a per-frame loop drives vibrationActuator.playEffect('dual-rumble')
//    from a base level (engine rpm/idle) plus short event pulses (limiter bounce,
//    exhaust pop, gear clunk). With WebHID connected the same levels go out in
//    the output report's motor bytes instead.
//  * connectHid(): WebHID DualSense (USB 0x02 or Bluetooth 0x31 + CRC32) for
//    adaptive triggers: R2 resistance / limiter vibration, L2 clutch bite wall.
(function () {
  let padIndex = -1;
  // ---- haptics state ----
  let baseW = 0, baseS = 0, pulseW = 0, pulseS = 0, pulseUntil = 0;
  let lastW = 0, lastS = 0;
  // ---- HID state ----
  let hid = null, hidMode = 'usb', hidSeq = 0, hidBusy = false, hidDirty = false, hidLastSend = 0, hidLastKey = '';
  let hidIn = { stiff: 0.2, bite: 0.45, load: 0, rr: 0, atLimiter: false, limHz: 14, rgb: [0, 0, 0] };

  const STD = /054c|dualsense|dualshock|wireless controller|playstation/i;
  function pickPad() {
    const pads = navigator.getGamepads ? navigator.getGamepads() : [];
    let best = null;
    for (const p of pads) {
      if (!p || !p.connected) continue;
      if (!best || (STD.test(p.id) && !STD.test(best.id))) best = p;
    }
    return best;
  }
  const val = (p, i) => { const b = p.buttons[i]; return b ? (typeof b === 'object' ? (b.value !== undefined ? b.value : (b.pressed ? 1 : 0)) : b) : 0; };
  const prs = (p, i) => { const b = p.buttons[i]; return b ? ((typeof b === 'object' ? b.pressed : !!b) ? 1 : 0) : 0; };

  // ---------------- haptic frame loop ----------------
  function gamepadRumble(w, s) {
    const p = pickPad();
    if (!p || !p.vibrationActuator) return;
    if (w < 0.01 && s < 0.01) {
      if (lastW >= 0.01 || lastS >= 0.01) { try { p.vibrationActuator.reset && p.vibrationActuator.reset(); } catch (e) { /* ignore */ } }
      lastW = w; lastS = s; return;
    }
    lastW = w; lastS = s;
    try {
      // every frame: a 60 ms effect that the next frame replaces => continuous, responsive
      const r = p.vibrationActuator.playEffect('dual-rumble', {
        startDelay: 0, duration: 60, weakMagnitude: Math.min(1, w), strongMagnitude: Math.min(1, s),
      });
      if (r && r.catch) r.catch(() => {});
    } catch (e) { /* unsupported browser/pad */ }
  }

  function hidActive() { return !!(hid && hid.opened); }

  function frame() {
    const now = performance.now();
    const pulsing = now < pulseUntil;
    const w = Math.max(baseW, pulsing ? pulseW : 0), s = Math.max(baseS, pulsing ? pulseS : 0);
    if (hidActive()) hidFlush(w, s, now); else gamepadRumble(w, s);
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  // ---------------- HID ----------------
  function detectMode(dev) {
    // Look at the report descriptor: a DualSense on Bluetooth exposes output report 0x31,
    // on USB output report 0x02.
    const ids = [];
    for (const c of (dev.collections || [])) for (const r of (c.outputReports || [])) ids.push(r.reportId);
    if (ids.indexOf(0x31) >= 0) return 'bt';
    if (ids.indexOf(0x02) >= 0) return 'usb';
    return null;
  }

  function buildReport(w, s) {
    const H = window.DualSenseHid, i = hidIn;
    const o = {
      weak: w * 255, strong: s * 255,
      l2: H.clutchTrigger({ pedalStiffness: i.stiff, bitePoint: i.bite }),
      r2: H.gasTrigger(i.load, i.rr, i.atLimiter, i.limHz),
      rgb: i.rgb,
    };
    return hidMode === 'bt' ? H.btReport(o, hidSeq++) : H.usbReport(o);
  }

  async function hidFlush(w, s, now) {
    if (hidBusy) { hidDirty = true; return; }
    const i = hidIn;
    const key = [Math.round(w * 20), Math.round(s * 20), Math.round(i.load * 12), Math.round(i.rr * 20), i.atLimiter ? 1 : 0, Math.round(i.limHz), i.stiff.toFixed(2), i.bite.toFixed(2), i.rgb.join('.')].join(',');
    // send on change (max ~60 Hz) and refresh every 250 ms so effects never time out
    if (key === hidLastKey && now - hidLastSend < 250 && !hidDirty) return;
    if (now - hidLastSend < 16) { hidDirty = true; return; }
    hidBusy = true; hidDirty = false; hidLastKey = key; hidLastSend = now;
    try {
      const rep = buildReport(w, s);
      await hid.sendReport(rep.id, rep.data);
    } catch (e) { /* device busy/unsupported */ }
    hidBusy = false;
  }

  window.EngineGamepad = {
    // [connected, r2, l2, r1, l1, cross, circle, square, triangle, options, share,
    //  dUp, dDown, dLeft, dRight, rsx, rsy, lsx, lsy, l3, r3]
    poll: function () {
      const p = pickPad();
      if (!p) { padIndex = -1; return [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]; }
      padIndex = p.index;
      const ax = (i) => (p.axes && p.axes[i] !== undefined ? p.axes[i] : 0);
      return [1, val(p, 7), val(p, 6), prs(p, 5), prs(p, 4), prs(p, 0), prs(p, 1), prs(p, 2), prs(p, 3),
        prs(p, 9), prs(p, 8), prs(p, 12), prs(p, 13), prs(p, 14), prs(p, 15), ax(2), ax(3), ax(0), ax(1), prs(p, 10), prs(p, 11)];
    },
    getId: function () { const p = pickPad(); return p ? p.id : ''; },

    // Continuous engine rumble levels (0..1): idle pulse, rpm climb.
    setRumble: function (weak, strong) { baseW = weak; baseS = strong; },
    // One-shot haptic event (limiter bounce, exhaust pop, gear clunk).
    pulse: function (weak, strong, ms) {
      const now = performance.now(), until = now + ms;
      if (now < pulseUntil) { pulseW = Math.max(pulseW, weak); pulseS = Math.max(pulseS, strong); pulseUntil = Math.max(pulseUntil, until); }
      else { pulseW = weak; pulseS = strong; pulseUntil = until; }
    },
    // Latest values for the adaptive triggers (applied via WebHID).
    hidSet: function (stiff, bite, load, rr, atLimiter, limHz, r, g, b) {
      hidIn = { stiff: stiff, bite: bite, load: load, rr: rr, atLimiter: !!atLimiter, limHz: limHz || 14, rgb: [r | 0, g | 0, b | 0] };
    },

    hidSupported: function () { return !!(navigator.hid && window.DualSenseHid); },
    hidConnected: function () { return hidActive(); },
    hidMode: function () { return hidMode === 'bt' ? 'Bluetooth 0x31+CRC32' : 'USB 0x02'; },
    connectHid: async function () {
      if (!navigator.hid) return 'WebHID is not available in this browser (use Chrome/Edge over https or localhost).';
      try {
        const devs = await navigator.hid.requestDevice({
          filters: [{ vendorId: 0x054C, productId: 0x0CE6 }, { vendorId: 0x054C, productId: 0x0DF2 }],
        });
        if (!devs.length) return 'No DualSense selected.';
        hid = devs[0];
        if (!hid.opened) await hid.open();
        hid.addEventListener('inputreport', (e) => {
          if (e.reportId === 0x31) hidMode = 'bt';
          else if (e.reportId === 0x01 && e.data.byteLength >= 60) hidMode = 'usb';
        });
        const det = detectMode(hid);
        if (det) hidMode = det;
        // On Bluetooth the pad starts in a basic mode; reading feature 0x05 switches it to full reports.
        if (hidMode === 'bt') { try { await hid.receiveFeatureReport(0x05); } catch (e) { /* ignore */ } }
        hidLastKey = ''; hidSeq = 0;
        return 'PS5 triggers active over ' + (hidMode === 'bt' ? 'Bluetooth (report 0x31 + CRC32)' : 'USB (report 0x02)') + ': ' + hid.productName;
      } catch (err) {
        return 'HID connect failed: ' + (err && err.message ? err.message : err);
      }
    },
    // Diagnostics: the exact last report (hex) that would be sent for the current state.
    hidPreview: function () {
      const rep = buildReport(baseW, baseS);
      return { id: rep.id, bytes: Array.from(rep.data) };
    },
  };

  window.addEventListener('gamepadconnected', (e) => { padIndex = e.gamepad.index; });
  window.addEventListener('gamepaddisconnected', () => { padIndex = -1; lastW = lastS = 0; });
})();
