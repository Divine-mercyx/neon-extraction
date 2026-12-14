import type { InputState } from '@neon/shared';
import type { TouchControls } from './touch';

/** Keyboard and mouse (pointer lock). Mouse look accumulates into yaw/pitch; keys are read as held buttons. */
export class Input {
  yaw = 0;
  pitch = 0;
  sensitivity = 0.0022;
  private keys = new Set<string>();
  private mouseRight = false;
  /** On-screen controls, when in use: they add to the keyboard and mouse rather than replace them. */
  touch: TouchControls | null = null;

  constructor(private readonly el: HTMLElement) {
    addEventListener('keydown', (e) => {
      this.keys.add(e.code);
      if (['Space', 'ControlLeft', 'KeyC'].includes(e.code)) e.preventDefault();
    });
    addEventListener('keyup', (e) => this.keys.delete(e.code));
    addEventListener('blur', () => this.keys.clear());
    el.addEventListener('click', () => { if (!this.touch && document.pointerLockElement !== el) void el.requestPointerLock(); });
    addEventListener('mousemove', (e) => {
      if (document.pointerLockElement !== el) return;
      this.yaw -= e.movementX * this.sensitivity;
      this.pitch = Math.max(-1.3, Math.min(1.3, this.pitch - e.movementY * this.sensitivity));
    });
    addEventListener('mousedown', (e) => { if (e.button === 2) this.mouseRight = true; });
    addEventListener('mouseup', (e) => { if (e.button === 2) this.mouseRight = false; });
    addEventListener('contextmenu', (e) => e.preventDefault());
  }

  get locked() { return document.pointerLockElement === this.el; }

  read(): InputState {
    const k = (c: string) => this.keys.has(c);
    const t = this.touch?.state;
    if (this.touch) {
      const look = this.touch.takeLook();
      this.yaw += look.yaw;
      this.pitch = Math.max(-1.3, Math.min(1.3, this.pitch + look.pitch));
    }
    const forward = (k('KeyW') || k('ArrowUp') ? 1 : 0) - (k('KeyS') || k('ArrowDown') ? 1 : 0);
    const right = (k('KeyD') || k('ArrowRight') ? 1 : 0) - (k('KeyA') || k('ArrowLeft') ? 1 : 0);
    return {
      forward: forward !== 0 || !t ? forward : t.forward,
      right: right !== 0 || !t ? right : t.right,
      yaw: this.yaw,
      pitch: this.pitch,
      sprint: k('ShiftLeft') || k('ShiftRight') || !!t?.sprint,
      jump: k('Space') || !!t?.jump,
      slide: k('KeyC') || k('ControlLeft') || !!t?.slide,
      grapple: k('KeyE') || k('KeyQ') || this.mouseRight || !!t?.grapple,
    };
  }
}
