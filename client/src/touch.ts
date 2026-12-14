/**
 * On-screen controls for touch screens (and for trying them with a mouse): a movement stick on the left, look by
 * dragging anywhere else, and round action buttons on the right. Uses pointer events, so several fingers work at
 * once and each finger is tracked by its own pointer id.
 */
export interface TouchState {
  forward: number;
  right: number;
  sprint: boolean;
  jump: boolean;
  slide: boolean;
  grapple: boolean;
  fire: boolean;
  ability: boolean;
  reload: boolean;
  interact: boolean;
  overclock: boolean;
  /** Bumped on each tap of the weapon-swap button; the reader toggles its slot when it changes. */
  swaps: number;
}

const ICONS = {
  jump: '<path d="M12 19V6M6 11l6-6 6 6" />',
  slide: '<path d="M4 17h12M6 13l5-3 3 3 5-1M14 6a1.6 1.6 0 1 0 0.01 0" />',
  grapple: '<path d="M12 3v9M8 8a4 4 0 0 0 8 0M12 12l-5 7M12 12l5 7" /><circle cx="12" cy="3" r="1" />',
  sprint: '<path d="M13 4a1.6 1.6 0 1 0 0.01 0M10 9l3-1 2 3 3 1M13 8l-2 6-4 1M11 14l3 3-1 4" />',
  menu: '<path d="M5 7h14M5 12h14M5 17h14" />',
  fire: '<circle cx="12" cy="12" r="7" /><path d="M12 2v5M12 17v5M2 12h5M17 12h5" />',
  ability: '<path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z" />',
  reload: '<path d="M20 12a8 8 0 1 1-2.3-5.6M20 4v5h-5" />',
  interact: '<path d="M8 12V6a2 2 0 0 1 4 0v5M12 11V4a2 2 0 0 1 4 0v8M16 10a2 2 0 0 1 4 0v4a7 7 0 0 1-7 7h-1a7 7 0 0 1-6-3.5L3.5 13a2 2 0 0 1 3.4-2L8 12" />',
  swap: '<path d="M4 8h13l-3-3M20 16H7l3 3" />',
  overclock: '<path d="M13 2L4 14h7l-1 8 9-12h-7z" />',
};

const svg = (body: string) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;

export class TouchControls {
  readonly root: HTMLDivElement;
  readonly state: TouchState = { forward: 0, right: 0, sprint: false, jump: false, slide: false, grapple: false, fire: false, ability: false, reload: false, interact: false, overclock: false, swaps: 0 };
  /** Look deltas in radians since the last read. */
  lookYaw = 0;
  lookPitch = 0;
  sensitivity = 0.006;
  onMenu: (() => void) | null = null;

  private stickId: number | null = null;
  private stickCentre = { x: 0, y: 0 };
  private readonly stick: HTMLDivElement;
  private readonly knob: HTMLDivElement;
  private readonly looks = new Map<number, { x: number; y: number }>();
  private sprintLock = false;
  private readonly buttons: Record<'jump' | 'slide' | 'grapple' | 'sprint' | 'fire' | 'ability' | 'reload' | 'interact' | 'overclock' | 'swap', HTMLButtonElement>;

  constructor(parent: HTMLElement) {
    this.root = document.createElement('div');
    this.root.id = 'touch';
    this.root.innerHTML = `
      <div class="look-zone"></div>
      <div class="stick"><div class="ring"></div><div class="knob"></div><div class="lock">${svg(ICONS.sprint)}</div></div>
      <button class="tb jump" aria-label="Jump">${svg(ICONS.jump)}<span>JUMP</span></button>
      <button class="tb slide" aria-label="Slide">${svg(ICONS.slide)}<span>SLIDE</span></button>
      <button class="tb grapple" aria-label="Grapple"><i class="cd"></i>${svg(ICONS.grapple)}<span>HOOK</span></button>
      <button class="tb sprint" aria-label="Sprint">${svg(ICONS.sprint)}<span>SPRINT</span></button>
      <button class="tb fire" aria-label="Fire">${svg(ICONS.fire)}<span>FIRE</span></button>
      <button class="tb ability" aria-label="Ability"><i class="cd"></i>${svg(ICONS.ability)}<span>SKILL</span></button>
      <button class="tb interact" aria-label="Interact">${svg(ICONS.interact)}<span>USE</span></button>
      <button class="tb overclock" aria-label="Overclock Surge">${svg(ICONS.overclock)}<span>SURGE</span></button>
      <button class="tb reload" aria-label="Reload">${svg(ICONS.reload)}</button>
      <button class="tb swap" aria-label="Switch weapon">${svg(ICONS.swap)}</button>
      <button class="tb menu" aria-label="Menu">${svg(ICONS.menu)}</button>`;
    parent.appendChild(this.root);
    this.stick = this.root.querySelector('.stick')!;
    this.knob = this.root.querySelector('.knob')!;
    this.buttons = {
      jump: this.root.querySelector('.jump')!,
      slide: this.root.querySelector('.slide')!,
      grapple: this.root.querySelector('.grapple')!,
      sprint: this.root.querySelector('.sprint')!,
      fire: this.root.querySelector('.fire')!,
      ability: this.root.querySelector('.ability')!,
      reload: this.root.querySelector('.reload')!,
      interact: this.root.querySelector('.interact')!,
      overclock: this.root.querySelector('.overclock')!,
      swap: this.root.querySelector('.swap')!,
    };

    // Movement: the stick (or the lower-left quarter of the screen) follows the first finger that lands there.
    const zone = this.root.querySelector('.look-zone') as HTMLDivElement;
    const onDown = (e: PointerEvent) => {
      const leftSide = e.clientX < innerWidth * 0.42 && e.clientY > innerHeight * 0.35;
      if (leftSide && this.stickId === null) {
        this.stickId = e.pointerId;
        const r = this.stick.getBoundingClientRect();
        const inStick = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
        // Touching outside the drawn stick moves it under the thumb (a floating stick), like most mobile shooters.
        this.stickCentre = inStick ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : { x: e.clientX, y: e.clientY };
        if (!inStick) this.placeStick(this.stickCentre.x, this.stickCentre.y);
        this.moveStick(e.clientX, e.clientY);
      } else {
        this.looks.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }
      (e.target as Element).setPointerCapture?.(e.pointerId);
      e.preventDefault();
    };
    zone.addEventListener('pointerdown', onDown);
    this.stick.addEventListener('pointerdown', onDown);
    const onMove = (e: PointerEvent) => {
      if (e.pointerId === this.stickId) this.moveStick(e.clientX, e.clientY);
      const l = this.looks.get(e.pointerId);
      if (l) {
        this.lookYaw -= (e.clientX - l.x) * this.sensitivity;
        this.lookPitch -= (e.clientY - l.y) * this.sensitivity;
        l.x = e.clientX;
        l.y = e.clientY;
      }
    };
    const onUp = (e: PointerEvent) => {
      if (e.pointerId === this.stickId) {
        this.stickId = null;
        this.state.forward = this.state.right = 0;
        this.knob.style.transform = '';
        this.stick.style.left = this.stick.style.top = this.stick.style.bottom = '';
        this.stick.classList.remove('active');
        if (!this.sprintLock) this.state.sprint = false;
      }
      this.looks.delete(e.pointerId);
    };
    for (const el of [zone, this.stick]) {
      el.addEventListener('pointermove', onMove);
      el.addEventListener('pointerup', onUp);
      el.addEventListener('pointercancel', onUp);
    }

    // Action buttons are held while pressed; a drag that starts on a button also turns the camera.
    const hold = (name: 'jump' | 'slide' | 'grapple' | 'fire' | 'ability' | 'reload' | 'interact' | 'overclock') => {
      const b = this.buttons[name];
      b.addEventListener('pointerdown', (e) => {
        this.state[name] = true;
        b.classList.add('down');
        this.looks.set(e.pointerId, { x: e.clientX, y: e.clientY });
        b.setPointerCapture(e.pointerId);
        e.preventDefault();
      });
      b.addEventListener('pointermove', onMove);
      const up = (e: PointerEvent) => { this.state[name] = false; b.classList.remove('down'); this.looks.delete(e.pointerId); };
      b.addEventListener('pointerup', up);
      b.addEventListener('pointercancel', up);
    };
    hold('jump');
    hold('slide');
    hold('grapple');
    // Fire is held like the others, and dragging from it aims, so a thumb can shoot and track at once.
    hold('fire');
    hold('ability');
    hold('reload');
    hold('interact');
    hold('overclock');
    this.buttons.swap.addEventListener('pointerdown', (e) => { this.state.swaps++; e.preventDefault(); });
    // Sprint toggles (pushing the stick to its rim also sprints while held).
    this.buttons.sprint.addEventListener('pointerdown', (e) => {
      this.sprintLock = !this.sprintLock;
      this.state.sprint = this.sprintLock;
      this.buttons.sprint.classList.toggle('on', this.sprintLock);
      e.preventDefault();
    });
    this.root.querySelector('.menu')!.addEventListener('pointerdown', (e) => { e.preventDefault(); this.onMenu?.(); });
    this.root.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  private placeStick(x: number, y: number) {
    const r = this.stick.getBoundingClientRect();
    this.stick.style.left = `${x - r.width / 2}px`;
    this.stick.style.top = `${y - r.height / 2}px`;
    this.stick.style.bottom = 'auto';
  }

  private moveStick(x: number, y: number) {
    const radius = this.stick.getBoundingClientRect().width * 0.42;
    let dx = x - this.stickCentre.x;
    let dy = y - this.stickCentre.y;
    const d = Math.hypot(dx, dy);
    if (d > radius) { dx *= radius / d; dy *= radius / d; }
    this.knob.style.transform = `translate(${dx}px, ${dy}px)`;
    this.stick.classList.add('active');
    const nx = dx / radius;
    const ny = dy / radius;
    const mag = Math.hypot(nx, ny);
    // A small dead zone, then full speed sooner than the rim so walking doesn't need a perfect thumb.
    const k = mag < 0.12 ? 0 : Math.min(1, (mag - 0.12) / 0.7) / Math.max(mag, 1e-6);
    this.state.right = nx * k;
    this.state.forward = -ny * k;
    // Stick at the rim and pointing forward: sprint, shown by the runner badge above the stick.
    const rim = d > radius * 0.98 && -ny > 0.6;
    this.stick.classList.toggle('sprinting', rim || this.sprintLock);
    if (!this.sprintLock) this.state.sprint = rim;
  }

  /** Reflect the game state on the buttons: grapple cooldown and target lock, the prompt for what's possible now. */
  show(o: { grappleCooldown: number; canHook: boolean; canSlide: boolean; canMantle: boolean; grappling: boolean; abilityCooldown?: number; abilityReady?: boolean; canInteract?: boolean; needReload?: boolean; canOverclock?: boolean }) {
    this.buttons.ability.style.setProperty('--cd', String(o.abilityCooldown ?? 0));
    this.buttons.ability.classList.toggle('ready', !!o.abilityReady);
    this.buttons.interact.classList.toggle('ready', !!o.canInteract);
    this.buttons.reload.classList.toggle('ready', !!o.needReload);
    this.buttons.overclock.classList.toggle('ready', !!o.canOverclock);
    this.buttons.grapple.style.setProperty('--cd', String(o.grappleCooldown));
    this.buttons.grapple.classList.toggle('ready', o.canHook || o.grappling);
    this.buttons.slide.classList.toggle('ready', o.canSlide);
    this.buttons.jump.classList.toggle('ready', o.canMantle || o.grappling);
  }

  takeLook() {
    const l = { yaw: this.lookYaw, pitch: this.lookPitch };
    this.lookYaw = this.lookPitch = 0;
    return l;
  }

  set visible(v: boolean) { this.root.classList.toggle('hidden', !v); }
}
