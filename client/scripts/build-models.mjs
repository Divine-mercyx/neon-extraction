// Builds client/public/models/operative.glb from Quaternius's Universal Animation Library (CC0 1.0).
//
//   git clone https://github.com/J-Ponzo/gltf-universal-animation-library /tmp/ual   (mirror of the itch.io release,
//                                                                                    commit e24c23cf2a13)
//   node client/scripts/build-models.mjs /tmp/ual/glTF/AnimationLibrary_Godot_Standard.gltf
//
// Keeps the mannequin, its skeleton and only the clips the game plays, drops the lightmap UVs, resamples the
// animation curves and compresses everything with meshopt (decoded in the browser by three's MeshoptDecoder).
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, EXTMeshoptCompression } from '@gltf-transform/extensions';
import { dedup, meshopt, prune, quantize, resample } from '@gltf-transform/functions';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';

const KEEP = new Set([
  'Idle_Loop', 'Walk_Loop', 'Jog_Fwd_Loop', 'Sprint_Loop', 'Crouch_Fwd_Loop', 'Crouch_Idle_Loop',
  'Jump_Start', 'Jump_Loop', 'Jump_Land', 'Roll', 'Death01', 'Hit_Chest', 'Hit_Head',
  'Pistol_Idle_Loop', 'Pistol_Aim_Neutral', 'Pistol_Aim_Up', 'Pistol_Aim_Down', 'Pistol_Shoot', 'Pistol_Reload',
  'Interact', 'Spell_Simple_Shoot', 'Push_Loop',
]);

const src = process.argv[2];
if (!src) { console.error('usage: node build-models.mjs <AnimationLibrary_Godot_Standard.gltf>'); process.exit(1); }
const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'models', 'operative.glb');

await MeshoptDecoder.ready;
await MeshoptEncoder.ready;
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.decoder': MeshoptDecoder, 'meshopt.encoder': MeshoptEncoder });
const doc = await io.read(src);
const root = doc.getRoot();

for (const a of root.listAnimations()) if (!KEEP.has(a.getName())) a.dispose();
const missing = [...KEEP].filter((n) => !root.listAnimations().some((a) => a.getName() === n));
if (missing.length) throw new Error(`source is missing clips: ${missing.join(', ')}`);
for (const m of root.listMeshes()) for (const p of m.listPrimitives()) p.setAttribute('TEXCOORD_1', null);

await doc.transform(prune(), dedup(), resample({ tolerance: 1e-4 }), quantize({ quantizeWeight: 8 }), meshopt({ encoder: MeshoptEncoder, level: 'high' }));
doc.createExtension(EXTMeshoptCompression).setRequired(true);
mkdirSync(dirname(out), { recursive: true });
await io.write(out, doc);
console.log(`wrote ${out}: ${root.listAnimations().length} clips`);
