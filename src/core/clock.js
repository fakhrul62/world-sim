// Simulation clock. `speed` is simulated seconds per real second.
export class SimClock {
  constructor() {
    this.ms = Date.now();
    this.speed = 1;
    this.paused = false;
    this.live = true;        // locked to the real wall clock
  }

  tick(dtReal) {
    if (this.paused) return 0;
    if (this.live && this.speed === 1) {
      const now = Date.now();
      const d = (now - this.ms) / 1000;
      this.ms = now;
      return Math.max(0, Math.min(d, 0.25));
    }
    const d = dtReal * this.speed;
    this.ms += d * 1000;
    return d;
  }

  get date() { return new Date(this.ms); }

  setSpeed(s) { this.speed = s; this.live = s === 1 && Math.abs(this.ms - Date.now()) < 2000; }
  setNow() { this.ms = Date.now(); this.live = true; }
  setDate(ms) { this.ms = ms; this.live = false; }
}
