/*
 * Ralp DJ, page side (main world). When the page pauses the live deck (pause button, space bar, media key),
 * Ralp DJ fades it out (or tape-stops it) first, the way a DJ never stops a track dead. The deck engine marks
 * the element with data-ralp-soft="<ms>" only while that is wanted; everything else behaves as normal.
 */
(() => {
  if (window.__ralpSoftStop) return;
  window.__ralpSoftStop = true;
  const P = HTMLMediaElement.prototype, pause = P.pause, play = P.play;
  const pending = new WeakMap(); // element -> { timer, src }
  const clear = (el) => { const p = pending.get(el); if (p) { clearTimeout(p.timer); pending.delete(el); } return p; };
  P.pause = function () {
    if (pending.has(this)) return; // already fading out
    const ms = +(this.dataset && this.dataset.ralpSoft) || 0;
    if (ms > 0 && !this.paused) {
      const src = this.currentSrc;
      pending.set(this, { src, timer: setTimeout(() => { pending.delete(this); if (this.currentSrc === src) pause.call(this); }, ms) });
      this.dispatchEvent(new CustomEvent('ralpdj:softpause'));
      return;
    }
    return pause.call(this);
  };
  P.play = function () {
    const p = clear(this);
    if (p && p.src === this.currentSrc && !this.paused) { // pressed play again while fading out: carry on
      this.dispatchEvent(new CustomEvent('ralpdj:softresume'));
      return Promise.resolve();
    }
    if (p) this.dispatchEvent(new CustomEvent('ralpdj:softresume'));
    return play.apply(this, arguments);
  };
  // a new source (next video) cancels a pending fade-out
  document.addEventListener('emptied', (e) => { if (e.target instanceof HTMLMediaElement && clear(e.target)) e.target.dispatchEvent(new CustomEvent('ralpdj:softresume')); }, true);
})();
