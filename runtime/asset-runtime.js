/**
 * Asset API. Import { assets } from this file using a relative path.
 * await assets.init(); await assets.preload({ onProgress: ({completed,total,failed}) => {} });
 * preload({slotIds:["hero","ground"],concurrency:16,onProgress}) may prioritize the initial view.
 * const obj = await assets.create(id, { variant: "v2", seed: 7 }); scene.add(obj);
 * preload loads ready resources, not background production; pending slots use placeholders.
 * It also warms foliage specs, textures and modules; geometry is built later using create's seed.
 * Keep Object3D roots and normalization transforms. API dimensions use metres.
 * Full TypeScript contract: runtime/asset-runtime.d.ts.
 *
 * Placement & Attachments
 * specOf(id) -> { declaredSize, actualSize, forward, origin, collider, variants, animation }.
 * actualSize(id) -> [width,height,depth]; getCollider(id) -> declared collision bounds.
 * declaredSize guides scene scale; actualSize guides attachments. Query fresh values.
 * variantsOf(id) -> variant states; create(id, options) -> Promise<Object3D>.
 * createInstanced(id, placements, options?) -> Promise<Object3D>: batched InstancedMesh group
 * with automatic multi-tier LOD switching, frustum culling, far shadow culling, and foliage seeds.
 * await assets.attach(character,slotID,contact?,options?) -> Promise<Object3D|null>: pass rigged visual root
 * (actor.mesh.object, never actor.root); auto-creates slotID & parents to hand bone; returns null when
 * rig/binding is pending, ambiguous or failed (check null explicitly). detachAttachment(object) -> boolean.
 * attachTo(object,host,{orient:true,offset:0.005}) -> boolean: place object near the intended
 * surface first; it projects onto host geometry. orient:false keeps a solid object's rotation.
 * No supporting surface returns false and removes the object; empty host also returns false.
 *
 * Textures and graphics (null while pending)
 * colorTextureOf(id,layer="base") -> sRGB copy; dataTextureOf(id,layer) -> raw copy.
 * textureOf(id,layer) is legacy raw sampling. Do not decode colour twice.
 * tilingMetersOf(id) -> metres/repeat; uvPerMeter(id) -> repeats/metre.
 * repeatFor(id,metres) -> scalar repeat or null; use texture.repeat.set(r,r).
 * graphicTexture(id) -> texture; graphicAspect(id) -> width/height; graphicUrl(id) -> URL.
 * cutoutPlane(id,widthMeters,options) -> Mesh; cutoutMaterial(id,options) -> material.
 * createBlendSurfaceMaterial(id,{blendSlotId,...options}) -> two-layer material.
 * Detailed surface/sky options are in declaration receipts.
 *
 * Animation
 * Reusable characters: see runtime/character-preset.md (use createCharacterSystem from runtime/character.js,
 * and add createCharacterPhysics from runtime/character-physics.js for 3D walking/jumping/collision).
 * Custom Entity assembly: compose SceneComponent + MeshComponent + AnimatorComponent (plus optional
 * createLocomotionDriver from runtime/character.js); the World updates them.
 * Low-level binding: await assets.bindAnimator(root,{graph?,bindings?,montages?});
 * supply animator.update(dt,{tick,parameters,reset?}) from the owning system and dispose on teardown.
 * animationStateOf(id) -> none | pending | ready | unavailable. Keep pending rigging intact.
 * clipsOf(root) -> delivered clip names.
 *
 * Appearance
 * applyLitMaterial(object); setupLighting(scene,renderer,{adopt:true}); syncSceneLights(scene).
 * captureEnvironmentOnce(scene,renderer,{position:[x,y,z],exclude:[hero]}) after scenery loads.
 * One cached 128px/face snapshot per scene; no realtime updates. Older visual.js returns null.
 * createSkyDome(scene,options) -> sky. Edit src/visual.js and relevant src/shaders/*.js.
 * tintFoliage(root,color,amount); paintFoliage(root,bottom,top); resetFoliageColor(root).
 * setFoliageAppearance(root,{textureContrast:1}); range 0..2, before lighting, leaves only.
 * setWind({strength,speed,noiseScale,direction}); getWind(). Standard game-loop drives wind;
 * only custom/legacy loops need updateWind(dt) each frame.
 * direction is world XZ. Defaults provide normal wind; change only for a specific motion need.
 * Editable foliageModule paths are in src/assets.generated.js.
 * Instanced placement example: runtime/asset-instancing.md (read only when needed).
 */
export { assets } from "./internal/asset-core.js";
