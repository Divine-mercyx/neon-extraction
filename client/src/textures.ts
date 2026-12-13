import * as THREE from 'three';

/**
 * Procedural PBR texture sets (albedo, normal, roughness, and emissive for facades), generated on canvases at
 * load time so the game ships no image files and still gets real micro-surface detail: wet asphalt puddles that
 * reflect neon, pitted concrete, brushed steel and lit office windows.
 */

const SIZE = 512;

function makeNoise(seed: number) {
  const perm = new Uint8Array(512);
  let s = seed >>> 0;
  const rand = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  const p = Array.from({ length: 256 }, (_, i) => i).sort(() => rand() - 0.5);
  for (let i = 0; i < 512; i++) perm[i] = p[i & 255]!;
  const grad = (h: number, x: number, y: number) => ((h & 1) ? -x : x) + ((h & 2) ? -y : y);
  const fade = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);
  /** Tileable 2D gradient noise in [-1, 1] with the given period. */
  const noise = (x: number, y: number, period: number) => {
    const xi = Math.floor(x), yi = Math.floor(y);
    const xf = x - xi, yf = y - yi;
    const X0 = ((xi % period) + period) % period, Y0 = ((yi % period) + period) % period;
    const X1 = (X0 + 1) % period, Y1 = (Y0 + 1) % period;
    const h = (a: number, b: number) => perm[perm[a]! + b]!;
    const u = fade(xf), v = fade(yf);
    const n00 = grad(h(X0, Y0), xf, yf), n10 = grad(h(X1, Y0), xf - 1, yf);
    const n01 = grad(h(X0, Y1), xf, yf - 1), n11 = grad(h(X1, Y1), xf - 1, yf - 1);
    return (n00 + u * (n10 - n00)) + v * ((n01 + u * (n11 - n01)) - (n00 + u * (n10 - n00)));
  };
  /** Fractal noise in roughly [0, 1], tileable over the texture. */
  return (u: number, v: number, base: number, octaves = 4) => {
    let sum = 0, amp = 0.5, f = base, norm = 0;
    for (let o = 0; o < octaves; o++) {
      sum += amp * noise(u * f, v * f, f);
      norm += amp;
      amp *= 0.5;
      f *= 2;
    }
    return 0.5 + 0.5 * (sum / norm);
  };
}

type Pixel = (u: number, v: number) => { albedo: [number, number, number]; height: number; rough: number; emissive?: [number, number, number] };

export interface PbrSet { map: THREE.Texture; normalMap: THREE.Texture; roughnessMap: THREE.Texture; emissiveMap?: THREE.Texture }

function build(pixel: Pixel, normalStrength: number, withEmissive: boolean): PbrSet {
  const albedo = new Uint8ClampedArray(SIZE * SIZE * 4);
  const rough = new Uint8ClampedArray(SIZE * SIZE * 4);
  const emis = withEmissive ? new Uint8ClampedArray(SIZE * SIZE * 4) : null;
  const height = new Float32Array(SIZE * SIZE);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const i = y * SIZE + x;
      const px = pixel(x / SIZE, y / SIZE);
      albedo.set([px.albedo[0] * 255, px.albedo[1] * 255, px.albedo[2] * 255, 255], i * 4);
      const r = px.rough * 255;
      rough.set([r, r, r, 255], i * 4);
      if (emis) {
        const e = px.emissive ?? [0, 0, 0];
        emis.set([e[0] * 255, e[1] * 255, e[2] * 255, 255], i * 4);
      }
      height[i] = px.height;
    }
  }
  const normal = new Uint8ClampedArray(SIZE * SIZE * 4);
  const h = (x: number, y: number) => height[((y + SIZE) % SIZE) * SIZE + ((x + SIZE) % SIZE)]!;
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const dx = (h(x + 1, y) - h(x - 1, y)) * normalStrength;
      const dy = (h(x, y + 1) - h(x, y - 1)) * normalStrength;
      const l = Math.hypot(dx, dy, 1);
      normal.set([(-dx / l) * 127.5 + 127.5, (-dy / l) * 127.5 + 127.5, (1 / l) * 127.5 + 127.5, 255], (y * SIZE + x) * 4);
    }
  }
  const tex = (data: Uint8ClampedArray, srgb: boolean) => {
    const t = new THREE.DataTexture(data, SIZE, SIZE, THREE.RGBAFormat);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.magFilter = THREE.LinearFilter;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.generateMipmaps = true;
    t.anisotropy = 8;
    if (srgb) t.colorSpace = THREE.SRGBColorSpace;
    t.needsUpdate = true;
    return t;
  };
  return { map: tex(albedo, true), normalMap: tex(normal, false), roughnessMap: tex(rough, false), ...(emis ? { emissiveMap: tex(emis, true) } : {}) };
}

/** Wet rooftop / street asphalt: dark aggregate with puddles that are almost mirror-smooth. */
export function asphalt(seed: number): PbrSet {
  const n = makeNoise(seed);
  return build((u, v) => {
    const grain = n(u, v, 64, 2);
    const puddle = n(u, v, 3, 4);
    const wet = smooth(0.55, 0.62, puddle);
    const base = 0.07 + grain * 0.06;
    const a = base * (1 - wet * 0.45);
    return { albedo: [a, a, a * 1.05], height: grain * (1 - wet), rough: 0.92 - grain * 0.12 - wet * 0.85 };
  }, 3, false);
}

/** Cast concrete for parapets, planters and stair houses. */
export function concrete(seed: number): PbrSet {
  const n = makeNoise(seed);
  return build((u, v) => {
    const g = n(u, v, 32, 3);
    const stain = n(u, v, 4, 3);
    const pit = n(u, v, 128, 1) > 0.78 ? 0.6 : 0;
    const a = 0.3 + g * 0.12 - stain * 0.12 - pit * 0.1;
    return { albedo: [a, a * 0.98, a * 0.95], height: g - pit * 0.5, rough: 0.88 + g * 0.1 - stain * 0.2 };
  }, 4, false);
}

/** Brushed, slightly scratched steel. */
export function metal(seed: number): PbrSet {
  const n = makeNoise(seed);
  return build((u, v) => {
    const streak = n(u * 0.05, v, 128, 2);
    const scratch = n(u, v, 96, 1) > 0.8 ? 0.15 : 0;
    const a = 0.42 + streak * 0.1 + scratch;
    return { albedo: [a * 0.95, a, a * 1.05], height: streak * 0.3 + scratch, rough: 0.32 + streak * 0.18 - scratch * 0.5 };
  }, 2, false);
}

/** Skyscraper facade: concrete mullions around a grid of windows, about a third lit, in an 8 × 8 window tile. */
export function facade(seed: number): PbrSet {
  const n = makeNoise(seed);
  const cells = 8;
  const lit = Array.from({ length: cells * cells }, (_, i) => {
    const r = Math.abs(Math.sin(seed * 12.9898 + i * 78.233) * 43758.5453) % 1;
    if (r < 0.66) return null;
    const warm = r < 0.86;
    return warm ? [1.0, 0.75, 0.45] as [number, number, number] : [0.45, 0.85, 1.0] as [number, number, number];
  });
  return build((u, v) => {
    const cx = Math.floor(u * cells), cy = Math.floor(v * cells);
    const fx = u * cells - cx, fy = v * cells - cy;
    const window = fx > 0.12 && fx < 0.88 && fy > 0.18 && fy < 0.82;
    const g = n(u, v, 32, 3);
    if (!window) {
      const a = 0.16 + g * 0.08;
      return { albedo: [a, a, a * 1.04], height: g * 0.4 + 0.6, rough: 0.85 };
    }
    const l = lit[cy * cells + cx];
    const blind = l && fy > 0.18 + 0.64 * (0.3 + 0.5 * n(cx / cells, cy / cells, 4, 1)) ? 0.35 : 1;
    const e: [number, number, number] = l ? [l[0] * 0.9 * blind, l[1] * 0.9 * blind, l[2] * 0.9 * blind] : [0, 0, 0];
    return { albedo: [0.03, 0.04, 0.05], height: 0.2, rough: 0.08 + g * 0.06, emissive: e };
  }, 2.5, true);
}

function smooth(e0: number, e1: number, x: number) {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

/** Neon sign face: glowing glyph text on a dark panel. */
export function signTexture(text: string, color: number): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 128;
  const g = c.getContext('2d')!;
  g.fillStyle = '#000';
  g.fillRect(0, 0, c.width, c.height);
  const hex = `#${color.toString(16).padStart(6, '0')}`;
  g.strokeStyle = hex;
  g.lineWidth = 6;
  g.strokeRect(8, 8, c.width - 16, c.height - 16);
  g.font = '700 64px "Rajdhani", "Orbitron", "Segoe UI", sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.shadowColor = hex;
  g.shadowBlur = 18;
  g.fillStyle = hex;
  g.fillText(text, c.width / 2, c.height / 2 + 4);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
