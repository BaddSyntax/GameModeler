// GameModeler runtime for three.js games (bundled to gamemodeler-runtime.js; `three` stays an external import).
export { readGameModel, aimTurret, GM_SUPPORTED_VERSION } from './gm-loader';
export type { GMModel, GMHardpoint } from './gm-loader';
export { createWeaponPlayer, buildFireRequest, resolveWeapon, emitterOf, RecoilAnimator, FxEngine } from './gm-weapons';
export type { WeaponPlayerOptions } from './gm-weapons';
export { FxAudio, BUILTIN_SOUNDS, rescale } from '../core/effects';
export type { EffectDef, ImpactDef, SpriteRef, SheetDef, Emitter, FireRequest, WeaponSounds } from '../core/effects';
export { BUILTIN_EFFECTS, BUILTIN_WEAPONS, mapKitSlot } from '../core/presets';
