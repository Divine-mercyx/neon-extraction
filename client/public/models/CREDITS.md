# Model credits

## operative.glb

Built from the **Universal Animation Library (Standard)** by **Quaternius**
(https://quaternius.com), released under **CC0 1.0 Universal** (public domain):
https://creativecommons.org/publicdomain/zero/1.0/

- Original release: itch.io, 2025-06-10 (https://quaternius.itch.io/universal-animation-library)
- glTF source used: https://github.com/J-Ponzo/gltf-universal-animation-library
  at commit `e24c23cf2a13`, file `glTF/AnimationLibrary_Godot_Standard.gltf`
- Changes: 22 of the clips kept, the second UV set removed, then pruned,
  resampled, quantized and meshopt-compressed by `client/scripts/build-models.mjs`.
  Colours, trims, visor, backpack and weapons are added in code at runtime.

CC0 needs no attribution; the credit is given anyway, with thanks.

## Weapons

The weapons are original procedural models built in `client/src/weapons.ts`.
