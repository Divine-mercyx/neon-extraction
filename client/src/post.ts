import * as THREE from 'three';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';

/**
 * Damage feedback in the image itself: chromatic aberration that splits the colour channels outward from the
 * centre, plus a dark red edge, both scaled by how hard and how recently we were hit. A Netrunner's glitch adds
 * horizontal tearing. Costs one full-screen pass with three texture reads.
 */
export class DamagePass extends ShaderPass {
  private level = 0;
  private glitch = 0;
  private t = 0;

  constructor() {
    super({
      uniforms: { tDiffuse: { value: null }, amount: { value: 0 }, glitch: { value: 0 }, time: { value: 0 } },
      vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: `
        uniform sampler2D tDiffuse; uniform float amount; uniform float glitch; uniform float time; varying vec2 vUv;
        float hash(float n) { return fract(sin(n) * 43758.5453); }
        void main() {
          vec2 uv = vUv;
          float band = floor(uv.y * 40.0 + time * 7.0);
          uv.x += glitch * (hash(band) - 0.5) * 0.04 * step(0.75, hash(band + floor(time * 13.0)));
          vec2 d = (uv - 0.5) * (amount * 0.018 + glitch * 0.006);
          vec4 c = texture2D(tDiffuse, uv);
          c.r = texture2D(tDiffuse, uv + d).r;
          c.b = texture2D(tDiffuse, uv - d).b;
          float edge = smoothstep(0.35, 0.85, length(vUv - 0.5) * 1.4);
          c.rgb = mix(c.rgb, c.rgb * vec3(1.0, 0.35, 0.35), edge * amount * 0.7);
          gl_FragColor = c;
        }`,
    });
    this.enabled = false;
  }

  /** A hit for `damage` points. */
  hurt(damage: number) { this.level = Math.min(1, this.level + 0.25 + damage / 45); }

  update(dt: number, glitched: boolean) {
    this.t += dt;
    this.level *= Math.exp(-dt * 3.2);
    this.glitch += ((glitched ? 1 : 0) - this.glitch) * Math.min(1, dt * 6);
    if (this.level < 0.01) this.level = 0;
    this.enabled = this.level > 0 || this.glitch > 0.01;
    this.uniforms.amount!.value = this.level;
    this.uniforms.glitch!.value = this.glitch;
    this.uniforms.time!.value = this.t;
  }
}

/** Pick ambient-occlusion settings for a city-scale scene seen from about three metres. */
export function aoSettings() {
  return {
    gtao: { radius: 0.5, distanceExponent: 1.4, thickness: 1.2, scale: 1.1, samples: 12, distanceFallOff: 1 },
    denoise: { lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 6, rings: 2, samples: 8 },
  };
}

export const tmpColor = new THREE.Color();
