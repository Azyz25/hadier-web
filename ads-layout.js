(function () {
  var slot = (window.HADEER_AD_SLOT || '').trim();
  if (!slot) return;
  function start() {
    var game = document.getElementById('game'), bar = document.getElementById('ad-bar'), links = document.getElementById('site-links');
    if (!game || !bar) return;
    game.style.bottom = '60px';
    bar.style.display = 'block';
    if (links) links.style.display = 'none';
    var ins = document.createElement('ins');
    ins.className = 'adsbygoogle';
    ins.style.cssText = 'display:block;width:100%;height:60px';
    ins.setAttribute('data-ad-client', 'ca-pub-5060152246613920');
    ins.setAttribute('data-ad-slot', slot);
    ins.setAttribute('data-ad-format', 'horizontal');
    ins.setAttribute('data-full-width-responsive', 'false');
    bar.appendChild(ins);
    try { (window.adsbygoogle = window.adsbygoogle || []).push({}); } catch (e) {}
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
