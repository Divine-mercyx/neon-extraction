export interface Vec3 { x: number; y: number; z: number }
export const v3 = (x = 0, y = 0, z = 0): Vec3 => ({ x, y, z });
export const add = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z });
export const sub = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
export const scale = (a: Vec3, s: number): Vec3 => ({ x: a.x * s, y: a.y * s, z: a.z * s });
export const len = (a: Vec3) => Math.hypot(a.x, a.y, a.z);
export const lenXZ = (a: Vec3) => Math.hypot(a.x, a.z);
export const norm = (a: Vec3): Vec3 => { const l = len(a); return l > 1e-9 ? scale(a, 1 / l) : v3(); };
/** Unit forward vector for a yaw (radians, 0 = looking down -Z, matching Three.js cameras). */
export const forwardXZ = (yaw: number): Vec3 => ({ x: -Math.sin(yaw), y: 0, z: -Math.cos(yaw) });
export const rightXZ = (yaw: number): Vec3 => ({ x: Math.cos(yaw), y: 0, z: -Math.sin(yaw) });
/** Unit aim vector from yaw and pitch (pitch > 0 looks up). */
export const aimDir = (yaw: number, pitch: number): Vec3 => ({ x: -Math.sin(yaw) * Math.cos(pitch), y: Math.sin(pitch), z: -Math.cos(yaw) * Math.cos(pitch) });
