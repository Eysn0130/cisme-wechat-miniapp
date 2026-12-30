export const campaignDwellMs = 5_000;
export const campaignManualDwellMs = 3_000;
export const campaignTransitionMs = 420;

/** One dwell timer, plus a bounded native-animation interruption recovery. */
export class CampaignRotation {
  index = 0;
  private alive = true;
  private visible = true;
  private inViewport = true;
  private suspended = false;
  private reduced = false;
  private manual = false;
  private touching = false;
  private touchBlocked = false;
  private moving = false;
  private lockedUntil = 0;
  private autoStart: number | null = null;
  private ready: boolean[];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private recovery: ReturnType<typeof setTimeout> | null = null;

  constructor(private count: number, private publish: (index: number) => void,
    private dwell = campaignDwellMs, private duration = campaignTransitionMs,
    private manualDwell = campaignManualDwellMs, private shop = false) {
    this.ready = Array.from({ length: count }, () => false);
  }
  protected valid(index: number) { return Number.isInteger(index) && index >= 0 && index < this.count; }
  private active() { return this.alive && this.visible && !this.suspended && (this.shop || this.inViewport); }
  private settled() {
    return this.active() && !this.touching && !this.moving && (!this.shop || !!this.ready[this.index]);
  }
  private enabled() { return this.inViewport && this.settled() && !this.reduced && this.count > 1; }
  private clearDwell() { if (this.timer !== null) clearTimeout(this.timer); this.timer = null; }
  private clearRecovery() { if (this.recovery !== null) clearTimeout(this.recovery); this.recovery = null; }
  private arm() {
    if (this.timer !== null || !this.enabled()) return;
    if (!this.ready[(this.index + 1) % this.count]) { this.autoStart = null; return; }
    // Shop cadence is start-to-start. Only subtract a completed automatic
    // transition, never elapsed time across a gesture, interruption or pause.
    const elapsed = this.autoStart === null ? 0 : Date.now() - this.autoStart;
    const delay = this.manual ? this.manualDwell : this.dwell;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.enabled() || !this.ready[(this.index + 1) % this.count]) return;
      this.manual = false;
      this.changed((this.index + 1) % this.count, true);
    }, elapsed > 0 && elapsed < 1_200 ? delay - elapsed : delay);
  }
  private watchAnimation() {
    this.clearRecovery();
    // Recover when native animationfinish is lost.
    this.recovery = setTimeout(() => {
      this.recovery = null;
      if (!this.alive || !this.visible || this.touching) return;
      this.moving = false; this.autoStart = null;
      this.arm();
    }, Math.max(1_200, this.duration * 3));
  }
  setReady(index: number, ready = true) {
    if (!this.alive || !this.valid(index)) return;
    this.ready[index] = ready;
    if (!ready && (index === (this.index + 1) % this.count || this.shop && index === this.index)) {
      this.autoStart = null; this.clearDwell();
    }
    this.arm();
  }
  configure(flags: { visible?: boolean; inViewport?: boolean; suspended?: boolean; reduced?: boolean }) {
    const before = this.enabled();
    if (flags.visible !== undefined) this.visible = flags.visible;
    if (flags.inViewport !== undefined) this.inViewport = flags.inViewport;
    if (flags.suspended !== undefined) this.suspended = flags.suspended;
    if (flags.reduced !== undefined) this.reduced = flags.reduced;
    if (!this.visible || this.suspended || !this.inViewport || this.reduced) {
      this.autoStart = null;
      this.clearDwell(); this.clearRecovery(); this.moving = false; this.touching = false; this.manual = false;
    }
    if (!before && this.enabled()) this.clearDwell();
    this.arm();
  }
  beginTouch() {
    if (!this.active()) return;
    this.autoStart = null;
    this.touchBlocked = this.moving || Date.now() < this.lockedUntil;
    this.touching = true; this.clearDwell(); this.clearRecovery();
  }
  endTouch(moved: boolean) {
    if (!this.alive || !this.visible || this.shop && this.suspended) return;
    this.autoStart = null;
    this.touching = false;
    if (moved) this.manual = true;
    if (moved || this.touchBlocked) this.lockedUntil = Date.now() + this.duration;
    this.touchBlocked = false;
    if (this.moving) this.watchAnimation();
    this.clearDwell(); this.arm();
  }
  select(index: number) {
    if (!this.alive || !this.visible || !this.valid(index)) return;
    this.manual = true;
    if (index !== this.index) this.changed(index);
    else { this.clearDwell(); this.arm(); }
  }
  changed(index: number, automatic = false) {
    if (!this.alive || !this.visible || !this.valid(index) || this.shop && this.suspended) return;
    const different = this.index !== index;
    if (this.shop) {
      if (!different && this.autoStart !== null) return;
      this.autoStart = automatic ? Date.now() : null;
    }
    this.clearDwell();
    if (this.touching && different) {
      this.manual = true;
      if (this.shop) this.touchBlocked = true;
    }
    this.index = index; this.moving = !this.reduced;
    if (this.moving || !this.shop) this.lockedUntil = Date.now() + (this.reduced ? 0 : this.duration);
    if (different) this.publish(index);
    if (this.moving && this.alive) this.watchAnimation(); else this.arm();
  }
  finished(index: number) {
    if (!this.alive || !this.visible || !this.valid(index) || index !== this.index || this.shop && !this.moving) return;
    this.clearRecovery(); this.moving = false;
    this.clearDwell(); this.arm();
  }
  canActivate(index: number) {
    return this.settled() && this.valid(index) && index === this.index && Date.now() >= this.lockedUntil;
  }
  snapshot() {
    return { index: this.index, alive: this.alive, visible: this.visible, inViewport: this.inViewport,
      suspended: this.suspended, reduced: this.reduced, manual: this.manual,
      touching: this.touching, moving: this.moving, timerActive: this.timer !== null };
  }
  destroy() { this.alive = false; this.clearDwell(); this.clearRecovery(); }
}
