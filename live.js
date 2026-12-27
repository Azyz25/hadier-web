// "Online now": while a page is in view it tells the server this browser is here, and on the game page
// whether the engine is running. Same random id as the visit counter; the server keeps it in memory only.
(function () {
  try {
    var URL_ = 'https://bahr.azyz.site/v1/live', EVERY = 20000;
    var game = location.pathname.indexOf('/play/') === 0;
    var id = localStorage.getItem('hid');
    if (!id) {
      id = (window.crypto && crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now()).replace(/[^A-Za-z0-9-]/g, '');
      localStorage.setItem('hid', id);
    }
    var tab = Math.random().toString(36).slice(2, 10);
    var ran = 0, sentAt = 0, sentPlay = 0, here = false, failed = 0;
    // the game hands the sound engine its state on every frame; the fourth value says the engine is on
    var pcm = window.EnginePcm;
    if (game && pcm && pcm.setParams) {
      var set = pcm.setParams;
      pcm.setParams = function () { if (arguments[3]) ran = Date.now(); return set.apply(this, arguments); };
    }
    // a player who turned sharing off in the game is not counted there
    function off() { return game && localStorage.getItem('flutter.consent') === 'false'; }
    function send(body) {
      return fetch(URL_, { method: 'POST', body: JSON.stringify(body), keepalive: true, headers: { 'content-type': 'text/plain' } })
        .then(function (r) { failed = r.ok ? 0 : failed + 1; }, function () { failed++; });
    }
    function leave() {
      if (!here) return;
      here = false; sentAt = 0;
      var body = { id: id, tab: tab, gone: 1 };
      if (navigator.sendBeacon) navigator.sendBeacon(URL_, JSON.stringify(body)); else send(body);
    }
    function beat() {
      if (document.visibilityState === 'hidden' || off()) return leave();
      var now = Date.now(), play = game && now - ran < 4000 ? 1 : 0;
      // say it at once when playing starts or stops; after repeated failures, much less often
      if (now - sentAt < (failed > 2 ? 6 * EVERY : EVERY) && !(play !== sentPlay && failed < 3)) return;
      sentAt = now; sentPlay = play; here = true;
      send({ id: id, tab: tab, game: game ? 1 : 0, play: play });
    }
    document.addEventListener('visibilitychange', beat);
    window.addEventListener('pagehide', leave);
    window.addEventListener('pageshow', beat);
    setInterval(beat, 2000);
    beat();
  } catch (e) {}
})();
