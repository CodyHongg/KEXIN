import * as THREE from "three";

const controllers = new WeakMap();
const materials = new WeakMap();
const bindingVersions = new WeakMap();
const FRAGMENT = [
  "uniform float hmAtmosphereEnabled, hmAtmosphereAdditive, hmAtmospherePremultiplied;",
  "uniform float hmAtmosphereSky, hmAtmosphereSkyDistance, hmAtmosphereHorizonBlend, hmAtmosphereMaxOpacity, hmAtmosphereSunExponent;",
  "uniform vec3 hmAtmosphereColor, hmAtmosphereSunColor, hmAtmosphereEye;",
  "uniform vec4 hmAtmosphereDistance, hmAtmosphereHeight, hmAtmosphereDirection, hmAtmosphereSun;",
  "float hmAtmosphereTransmission(vec3 world) {",
  "  vec3 rayOrigin = hmAtmosphereEye;",
  "  float skyElevation = 1.0;",
  "  if (hmAtmosphereSky > 0.5) {",
  "    vec3 skyRay = normalize(world - rayOrigin);",
  "    skyElevation = skyRay.y;",
  "    if (hmAtmosphereDirection.w > 0.5) {",
  "      float forwardDistance = dot(world - rayOrigin, hmAtmosphereDirection.xyz);",
  "      world += hmAtmosphereDirection.xyz * (hmAtmosphereSkyDistance - forwardDistance);",
  "    } else world = rayOrigin + skyRay * hmAtmosphereSkyDistance;",
  "  }",
  "  float distanceToEye = length(world - rayOrigin);",
  "  if (hmAtmosphereDirection.w > 0.5) {",
  "    distanceToEye = max(0.0, dot(world - rayOrigin, hmAtmosphereDirection.xyz));",
  "    rayOrigin = world - hmAtmosphereDirection.xyz * distanceToEye;",
  "  }",
  "  float t = 1.0;",
  "  if (hmAtmosphereDistance.x > 0.5) {",
  "    float d = hmAtmosphereDistance.w * distanceToEye; t = exp(-d * d);",
  "  } else if (hmAtmosphereDistance.x > -0.5) {",
  "    t = 1.0 - smoothstep(hmAtmosphereDistance.y, hmAtmosphereDistance.z, distanceToEye);",
  "  }",
  "  t = mix(1.0, t, hmAtmosphereMaxOpacity);",
  "  if (hmAtmosphereHeight.x > 0.0) {",
  "    float lower = min(world.y, rayOrigin.y);",
  "    float a = hmAtmosphereHeight.z * abs(world.y - rayOrigin.y);",
  "    float integral = a < 0.001 ? 1.0 - 0.5 * a : (1.0 - exp(-a)) / a;",
  "    float density = hmAtmosphereHeight.x * exp(clamp(-hmAtmosphereHeight.z * (lower - hmAtmosphereHeight.y), -20.0, 20.0));",
  "    t *= exp(-min(20.0, density * distanceToEye * integral));",
  "  }",
  "  // Sky rays never end, so distance fog alone turns the whole dome into flat fog colour. Keep the",
  "  // horizon band matched to the farthest terrain, then let the sky emerge with elevation.",
  "  if (hmAtmosphereSky > 0.5 && hmAtmosphereHorizonBlend > 0.0)",
  "    t = mix(t, 1.0, smoothstep(0.0, hmAtmosphereHorizonBlend, skyElevation));",
  "  return clamp(t, 0.0, 1.0);",
  "}",
  "vec3 hmAtmosphereFogColor(vec3 world) {",
  "  if (hmAtmosphereSun.w <= 0.0) return hmAtmosphereColor;",
  "  vec3 delta = world - hmAtmosphereEye;",
  "  float lenSq = dot(delta, delta);",
  "  vec3 viewRay = hmAtmosphereDirection.w > 0.5 ? hmAtmosphereDirection.xyz : (lenSq > 1e-6 ? delta * inversesqrt(lenSq) : hmAtmosphereDirection.xyz);",
  "  float align = max(dot(viewRay, hmAtmosphereSun.xyz), 0.0);",
  "  float scatter = align > 0.0 ? hmAtmosphereSun.w * pow(align, hmAtmosphereSunExponent) : 0.0;",
  "  return mix(hmAtmosphereColor, hmAtmosphereSunColor, clamp(scatter, 0.0, 1.0));",
  "}",
].join("\n");

function clean(source) {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, text => text.replace(/[^\n]/g, " "));
}

function mainRange(source) {
  const text = clean(source);
  const match = /\bvoid\s+main\s*\(\s*(?:void\s*)?\)\s*\{/.exec(text);
  if (!match) return null;
  const open = match.index + match[0].length - 1;
  let depth = 1, end = open + 1;
  for (; end < text.length && depth; end++) {
    if (text[end] === "{") depth++;
    if (text[end] === "}") depth--;
  }
  if (depth || /\breturn\b/.test(text.slice(open, end))) return null;
  return { start: match.index, open, end: end - 1 };
}

function wrapNativeFog(source) {
  source = source.replace(/\/\/ HM_ATMOSPHERE_FOG_BEGIN[\s\S]*?\/\/ HM_ATMOSPHERE_FOG_END/g,
    block => "if (hmAtmosphereEnabled < 0.5) {\n" + block + "\n}");
  return source.replace(/#include\s*<fog_fragment>/g,
    chunk => "if (hmAtmosphereEnabled < 0.5) {\n" + chunk + "\n}");
}

function patchShader(shader, material, config) {
  const vertexMain = mainRange(shader.vertexShader);
  const fragmentMain = mainRange(shader.fragmentShader);
  if (!vertexMain || !fragmentMain) return "main() is missing or has an early return";
  const fragment = clean(shader.fragmentShader);
  let output = config.output;
  if (!output) {
    if (/\bgl_FragColor\b|#include\s*<opaque_fragment>/.test(fragment)) output = "gl_FragColor";
    else {
      const outputs = [...fragment.matchAll(/\bout\s+(?:(?:lowp|mediump|highp)\s+)?vec4\s+(\w+)\s*;/g)];
      if (outputs.length === 1) output = outputs[0][1];
    }
  }
  if (!output || !/^[A-Za-z_]\w*$/.test(output) || /\bgl_FragData\b/.test(fragment)) return "single vec4 fragment output required";
  const glsl3 = material.glslVersion === THREE.GLSL3 || /^\s*#version\s+300/.test(shader.vertexShader);
  const vertexHeader = "uniform mat4 hmAtmosphereInverseViewProjection;\n" + (glsl3 ? "out" : "varying") + " highp vec3 hmAtmosphereWorld;\n";
  const position = "\nvec4 hmAtmospherePosition = hmAtmosphereInverseViewProjection * gl_Position;\nhmAtmosphereWorld = hmAtmospherePosition.xyz / hmAtmospherePosition.w;\n";
  const logDepth = shader.vertexShader.indexOf("#include <logdepthbuf_vertex>", vertexMain.open);
  const point = logDepth >= 0 && logDepth < vertexMain.end ? logDepth : vertexMain.end;
  shader.vertexShader = shader.vertexShader.slice(0, point) + position + shader.vertexShader.slice(point);
  shader.vertexShader = shader.vertexShader.slice(0, vertexMain.start) + vertexHeader + shader.vertexShader.slice(vertexMain.start);
  let source = wrapNativeFog(shader.fragmentShader);
  const range = mainRange(source);
  const toneMapping = source.indexOf("#include <tonemapping_fragment>", range.open);
  const colorSpace = source.indexOf("#include <colorspace_fragment>", range.open);
  const insertion = toneMapping >= 0 && toneMapping < range.end ? toneMapping : colorSpace >= 0 && colorSpace < range.end ? colorSpace : range.end;
  const premultiply = source.indexOf("#include <premultiplied_alpha_fragment>", range.open);
  const alreadyPremultiplied = material.premultipliedAlpha && (premultiply < 0 || premultiply < insertion);
  const apply = [
    "\nif (hmAtmosphereEnabled > 0.5) {",
    "  float hmAtmosphereT = hmAtmosphereTransmission(hmAtmosphereWorld);",
    "  if (hmAtmosphereAdditive > 0.5) " + output + ".rgb *= hmAtmosphereT;",
    "  else " + output + ".rgb = mix(hmAtmosphereFogColor(hmAtmosphereWorld) * mix(1.0, " + output + ".a, hmAtmospherePremultiplied), " + output + ".rgb, hmAtmosphereT);",
    "}\n",
  ].join("\n");
  source = source.slice(0, insertion) + apply + source.slice(insertion);
  const start = mainRange(source).start;
  shader.fragmentShader = source.slice(0, start) + (glsl3 ? "in" : "varying") + " highp vec3 hmAtmosphereWorld;\n" + FRAGMENT + "\n" + source.slice(start);
  return { alreadyPremultiplied };
}

function materialConfig(material) {
  const config = material.userData.atmosphere;
  return typeof config === "string" ? { mode: config } : config || {};
}

function attachMaterial(material, owner) {
  const config = materialConfig(material);
  if (config.mode === "none" || material.isMeshDepthMaterial || material.isMeshDistanceMaterial || (material.depthTest === false && !config.mode)) return;
  let state = materials.get(material);
  if (state) {
    if (!state.owners.size) material.needsUpdate = true;
    state.owners.add(owner); state.controllers.add(owner); owner.materials.add(material); return;
  }
  // r170 caches each material's uniform dictionary with its program. A fresh binding must rerun
  // onBeforeCompile instead of reviving a program connected to a released controller's uniforms.
  const bindingVersion = (bindingVersions.get(material) || 0) + 1;
  bindingVersions.set(material, bindingVersion);
  state = {
    owners: new Set([owner]), controllers: new Set([owner]), originalCompile: material.onBeforeCompile,
    originalRender: material.onBeforeRender, originalKey: material.customProgramCacheKey,
    uniforms: {
      hmAtmosphereEnabled: { value: 0 }, hmAtmosphereColor: { value: new THREE.Color() },
      hmAtmosphereSunColor: { value: new THREE.Color() }, hmAtmosphereSun: { value: new THREE.Vector4() },
      hmAtmosphereSunExponent: { value: 4 },
      hmAtmosphereDistance: { value: new THREE.Vector4() }, hmAtmosphereMaxOpacity: { value: 1 },
      hmAtmosphereHeight: { value: new THREE.Vector4() },
      hmAtmosphereDirection: { value: new THREE.Vector4() }, hmAtmosphereEye: { value: new THREE.Vector3() }, hmAtmosphereInverseViewProjection: { value: new THREE.Matrix4() },
      hmAtmosphereAdditive: { value: 0 }, hmAtmospherePremultiplied: { value: 0 },
      hmAtmosphereSky: { value: 0 }, hmAtmosphereSkyDistance: { value: 0 }, hmAtmosphereHorizonBlend: { value: 0 },
    },
  };
  state.compile = function (shader, renderer) {
    state.originalCompile.call(this, shader, renderer);
    // Keep uniform identities in both cached variants. r170 may reuse the most recent dictionary
    // when switching back to a program. The inactive variant has no atmosphere GLSL or vertex cost.
    if (!state.owners.size) { Object.assign(shader.uniforms, state.uniforms); return; }
    const result = patchShader(shader, this, materialConfig(this));
    const reason = typeof result === "string" ? result : null;
    for (const controller of state.owners) {
      if (reason) controller.unsupported.set(this.uuid, { material: this.name || this.type, reason });
      else controller.unsupported.delete(this.uuid);
    }
    if (!reason) {
      state.uniforms.hmAtmospherePremultiplied.value = result.alreadyPremultiplied ? 1 : 0;
      Object.assign(shader.uniforms, state.uniforms);
    }
  };
  state.key = function () {
    const key = state.originalKey === THREE.Material.prototype.customProgramCacheKey ? state.originalCompile.toString() : state.originalKey.call(this);
    return key + "|hm-atmosphere-v2|" + bindingVersion + "|" + (state.owners.size ? "active" : "inactive") + "|" + (materialConfig(this).mode || "surface") + "|" + (materialConfig(this).output || "auto");
  };
  state.render = function (renderer, scene, camera, ...rest) {
    state.originalRender.call(this, renderer, scene, camera, ...rest);
    const controller = controllers.get(scene), mode = materialConfig(this).mode;
    const enabled = controller && controller.enabled && mode !== "none";
    state.uniforms.hmAtmosphereEnabled.value = enabled ? 1 : 0;
    if (enabled) {
      controller.camera(camera);
      state.uniforms.hmAtmosphereColor.value = controller.color;
      state.uniforms.hmAtmosphereSunColor.value = controller.sunColor;
      state.uniforms.hmAtmosphereSun.value = controller.sun;
      state.uniforms.hmAtmosphereSunExponent.value = controller.sunExponent;
      state.uniforms.hmAtmosphereDistance.value = controller.distance;
      state.uniforms.hmAtmosphereMaxOpacity.value = controller.distanceMaxOpacity;
      state.uniforms.hmAtmosphereHeight.value = controller.height;
      state.uniforms.hmAtmosphereEye.value = controller.eye;
      state.uniforms.hmAtmosphereDirection.value = controller.direction;
      state.uniforms.hmAtmosphereInverseViewProjection.value = controller.inverseViewProjection;
      state.uniforms.hmAtmosphereAdditive.value = this.blending === THREE.AdditiveBlending ? 1 : 0;
      state.uniforms.hmAtmosphereSky.value = mode === "sky" ? 1 : 0;
      state.uniforms.hmAtmosphereSkyDistance.value = Number.isFinite(camera.far) && camera.far > 0 ? camera.far : 1000000;
      state.uniforms.hmAtmosphereHorizonBlend.value = controller.horizonBlend;
    }
    if (this.isShaderMaterial) this.uniformsNeedUpdate = true;
  };
  state.dispose = () => releaseMaterial(material, state, true);
  materials.set(material, state); owner.materials.add(material);
  material.onBeforeCompile = state.compile; material.onBeforeRender = state.render;
  material.customProgramCacheKey = state.key; material.addEventListener("dispose", state.dispose);
  material.needsUpdate = true;
}

function releaseMaterial(material, state, disposed = false) {
  if (material.onBeforeCompile === state.compile) material.onBeforeCompile = state.originalCompile;
  if (material.onBeforeRender === state.render) material.onBeforeRender = state.originalRender;
  if (material.customProgramCacheKey === state.key) material.customProgramCacheKey = state.originalKey;
  if (material.uniforms) for (const key of Object.keys(state.uniforms)) if (material.uniforms[key] === state.uniforms[key]) delete material.uniforms[key];
  material.removeEventListener("dispose", state.dispose);
  materials.delete(material);
  for (const owner of state.controllers) { owner.materials.delete(material); owner.unsupported.delete(material.uuid); }
  state.owners.clear(); state.controllers.clear();
  if (!disposed) material.needsUpdate = true;
}

// Texture backgrounds are renderer-owned internals, outside scene traversal. Replace that draw
// with one owned sky draw while enabled; borrow the texture and restore scene.background after render.
function createBackgroundSurface() {
  const material = new THREE.ShaderMaterial({
    name: "Atmosphere sky background", depthTest: false, depthWrite: false,
    uniforms: {
      bgTexture: { value: null }, bgCube: { value: null }, bgIntensity: { value: 1 }, bgBlur: { value: 0 },
      bgInverseViewProjection: { value: new THREE.Matrix4() }, bgEye: { value: new THREE.Vector3() },
      bgForward: { value: new THREE.Vector3() }, bgOrthographic: { value: 0 }, bgFlip: { value: 1 },
      bgRotation: { value: new THREE.Matrix3() }, bgUvTransform: { value: new THREE.Matrix3() },
    },
    vertexShader: [
      "uniform mat4 bgInverseViewProjection; uniform vec3 bgEye, bgForward; uniform float bgOrthographic;",
      "varying vec3 vBackgroundRay; varying vec2 vBackgroundUv;",
      "void main(){ vec4 p=bgInverseViewProjection*vec4(position.xy,1.0,1.0);",
      "vBackgroundRay=bgOrthographic>0.5?bgForward:p.xyz/p.w-bgEye;",
      "vBackgroundUv=position.xy*0.5+0.5;gl_Position=vec4(position.xy,1.0,1.0); }",
    ].join("\n"),
    fragmentShader: [
      "#include <common>",
      "#ifdef HM_BACKGROUND_CUBE",
      "uniform samplerCube bgCube;",
      "#else",
      "uniform sampler2D bgTexture;",
      "#endif",
      "#include <cube_uv_reflection_fragment>",
      "uniform float bgIntensity,bgBlur,bgFlip; uniform mat3 bgRotation,bgUvTransform;",
      "varying vec3 vBackgroundRay; varying vec2 vBackgroundUv;",
      "void main(){vec3 d=normalize(vBackgroundRay); vec4 color;",
      "#ifdef HM_BACKGROUND_CUBE",
      "d.x*=bgFlip; color=textureCube(bgCube,bgRotation*d);",
      "#elif defined(ENVMAP_TYPE_CUBE_UV)",
      "color=textureCubeUV(bgTexture,bgRotation*d,bgBlur);",
      "#elif defined(HM_BACKGROUND_EQUIRECT)",
      "d=bgRotation*d;vec2 uv=vec2(atan(d.z,d.x)/6.28318530718+0.5,asin(clamp(d.y,-1.0,1.0))/3.14159265359+0.5);color=texture2D(bgTexture,uv);",
      "#else",
      "color=texture2D(bgTexture,(bgUvTransform*vec3(vBackgroundUv,1.0)).xy);",
      "#endif",
      "gl_FragColor=vec4(color.rgb*bgIntensity,color.a);",
      "#include <tonemapping_fragment>",
      "#include <colorspace_fragment>",
      "}",
    ].join("\n"),
  });
  material.userData.atmosphere = "sky";
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
  mesh.name = "Atmosphere background"; mesh.renderOrder = -Infinity; mesh.frustumCulled = false;
  mesh.layers.enableAll(); mesh.raycast = function () {}; mesh.visible = false;
  // Group order precedes mesh order in Three's opaque list. Prepend this root for unsorted renderers too.
  const root = new THREE.Group(); root.name = "Atmosphere background root"; root.renderOrder = -Infinity;
  root.layers.enableAll(); root.add(mesh);
  return { root, mesh, material, kind: null, rotation: new THREE.Euler(), matrix: new THREE.Matrix4() };
}

/**
 * Disabled by default. set({enabled:true,color,distance:{mode,density,near,far,maxOpacity},height:{enabled,density,base,falloff},sky:{horizonFade},sun:{enabled,color,direction,strength,exponent},volumetric:{enabled,strength,density,anisotropy,maxDistance,heightBase,heightFalloff,noise,steps,color}}).
 * distance/height/sun/volumetric can independently toggle via enabled. No update(dt) call is needed.
 * distance.maxOpacity (0-1, default 1): caps distance fog opacity so distant vistas retain silhouettes and shading.
 * sun (default disabled): shifts fog color from base color toward sun.color when looking toward sun.direction (Vector3 or [x,y,z]) via pow(max(dot(ray,sunDir),0), exponent) * strength.
 * volumetric (default disabled): quarter-res temporal shadow-map volumetric fog & light shafts consumed by createSceneRenderer (PC <=480px; mobile auto-scales to <=240px & <=8 steps so screenshots and phones match).
 * sky.horizonFade (degrees, default 12): sky materials take full fog at the horizon, matching the
 * farthest terrain, and clear above that elevation. 0 fogs the whole dome by distance alone.
 * bind(material,{mode:'none'|'sky'|'surface',output?}) provides explicit opt-outs / custom output names.
 */
export function createAtmosphere(scene) {
  const existing = controllers.get(scene); if (existing) return existing.api;
  if (!scene?.isScene) throw new Error("Atmosphere requires a THREE.Scene");
  function parseDirection(value) {
    let x, y, z;
    if (Array.isArray(value) && value.length === 3) [x, y, z] = value;
    else if (value && typeof value === "object") ({ x, y, z } = value);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) throw new Error("Invalid atmosphere sun direction");
    const len = Math.hypot(x, y, z);
    if (!(len > 1e-6)) throw new Error("Invalid atmosphere sun direction");
    return [x / len, y / len, z / len];
  }
  const defaultSunDir = parseDirection([0, 0.3, -1]);
  const state = {
    enabled: false, disposed: false, color: new THREE.Color(0xb4cbd5), sunColor: new THREE.Color(0xffd2a6),
    volumetricColor: new THREE.Color(), hasVolumetricColor: false,
    distance: new THREE.Vector4(1, 15, 180, 0.008), distanceMaxOpacity: 1, height: new THREE.Vector4(0, 0, 0.08, 0),
    sun: new THREE.Vector4(defaultSunDir[0], defaultSunDir[1], defaultSunDir[2], 0), sunExponent: 4,
    volumetric: {
      enabled: false, strength: 0.75, density: 0.018, anisotropy: 0.7,
      maxDistance: 140, heightBase: null, heightFalloff: null, noise: 0.4, steps: 12, color: null,
    },
    horizonBlend: Math.sin(THREE.MathUtils.degToRad(12)),
    direction: new THREE.Vector4(), cameraDirection: new THREE.Vector3(), eye: new THREE.Vector3(), inverseViewProjection: new THREE.Matrix4(),
    currentCamera: null, nodes: new Map(), materials: new Set(), unsupported: new Map(),
    settings: {
      enabled: false,
      distance: { enabled: true, mode: "exp2", near: 15, far: 180, density: 0.008, maxOpacity: 1 },
      height: { enabled: false, base: 0, falloff: 0.08, density: 0.02 },
      sky: { horizonFade: 12 },
      sun: { enabled: false, direction: defaultSunDir, strength: 0.65, exponent: 4 },
      volumetric: {
        enabled: false, strength: 0.75, density: 0.018, anisotropy: 0.7,
        maxDistance: 140, heightBase: null, heightFalloff: null, noise: 0.4, steps: 12,
      },
    },
    camera(camera) {
      if (this.currentCamera === camera) return;
      this.currentCamera = camera; this.eye.setFromMatrixPosition(camera.matrixWorld);
      this.inverseViewProjection.multiplyMatrices(camera.matrixWorld, camera.projectionMatrixInverse);
      const m = camera.matrixWorld.elements;
      this.cameraDirection.set(-m[8], -m[9], -m[10]).normalize();
      this.direction.set(this.cameraDirection.x, this.cameraDirection.y, this.cameraDirection.z, camera.isOrthographicCamera ? 1 : 0);
    },
  };
  function watch(object) {
    if (state.nodes.has(object) || object.userData.atmosphere === "none") return;
    const before = object.onBeforeRender;
    const record = {
      before,
      render: function (renderer, currentScene, camera, geometry, material, group) {
        before.call(this, renderer, currentScene, camera, geometry, material, group);
        if (state.enabled && material) attachMaterial(material, state);
      },
      added: event => watch(event.child), removed: event => unwatch(event.child),
    };
    state.nodes.set(object, record);
    object.addEventListener("childadded", record.added); object.addEventListener("childremoved", record.removed);
    if (object.isMesh || object.isPoints || object.isLine || object.isSprite) object.onBeforeRender = record.render;
    for (const child of object.children) watch(child);
  }
  function prepare(root = scene) {
    if (!state.enabled || state.disposed || !root?.isObject3D) return;
    const visit = (object) => {
      if (!object || object.userData?.atmosphere === "none") return;
      watch(object);
      if ((object.isMesh || object.isPoints || object.isLine || object.isSprite) && object.material) {
        const list = Array.isArray(object.material) ? object.material : [object.material];
        for (let i = 0; i < list.length; i++) {
          if (list[i]) attachMaterial(list[i], state);
        }
      }
      for (const child of object.children) visit(child);
    };
    visit(root);
  }
  function unwatch(object) {
    const record = state.nodes.get(object); if (!record) return;
    object.removeEventListener("childadded", record.added); object.removeEventListener("childremoved", record.removed);
    if (object.onBeforeRender === record.render) object.onBeforeRender = record.before;
    state.nodes.delete(object); for (const child of object.children) unwatch(child);
  }
  let backgroundSurface, originalSceneRender, originalSceneAfterRender;
  const backgroundFrames = [];
  function prepareBackground(camera) {
    const source = scene.background || backgroundFrames.at(-1)?.source;
    if (!source?.isTexture) return;
    // Blurred raw environments require an extra PMREM conversion; keep that optional route native.
    if (scene.backgroundBlurriness > 0 && source.mapping !== THREE.CubeUVReflectionMapping) {
      state.unsupported.set("background", { material: "Scene.background", reason: "blurred backgrounds require a prefiltered CubeUV texture for atmosphere" }); return;
    }
    state.unsupported.delete("background");
    if (!backgroundSurface) {
      backgroundSurface = createBackgroundSurface(); scene.add(backgroundSurface.root);
      backgroundSurface.mesh.onBeforeRender = function (renderer, currentScene, currentCamera) {
        state.camera(currentCamera);
        const u = backgroundSurface.material.uniforms;
        u.bgInverseViewProjection.value.copy(state.inverseViewProjection); u.bgEye.value.copy(state.eye);
        u.bgForward.value.copy(state.cameraDirection); u.bgOrthographic.value = currentCamera.isOrthographicCamera ? 1 : 0;
        attachMaterial(backgroundSurface.material, state);
      };
    }
    const bg = backgroundSurface, u = bg.material.uniforms;
    if (bg.root.parent !== scene) scene.add(bg.root);
    if (scene.children[0] !== bg.root) {
      scene.children.splice(scene.children.indexOf(bg.root), 1); scene.children.unshift(bg.root);
    }
    const toneMapped = THREE.ColorManagement.getTransfer(source.colorSpace) !== THREE.SRGBTransfer;
    if (bg.material.toneMapped !== toneMapped) { bg.material.toneMapped = toneMapped; bg.material.needsUpdate = true; }
    const kind = source.isCubeTexture ? "cube" : source.mapping === THREE.CubeUVReflectionMapping ? "cubeUV:" + source.image.height : [THREE.EquirectangularReflectionMapping, THREE.EquirectangularRefractionMapping].includes(source.mapping) ? "equirect" : "texture";
    if (kind !== bg.kind) {
      bg.kind = kind; bg.material.defines = {};
      if (kind === "cube") bg.material.defines.HM_BACKGROUND_CUBE = 1;
      else if (kind.startsWith("cubeUV:")) {
        const h = source.image.height, mip = Math.log2(h) - 2;
        Object.assign(bg.material.defines, { ENVMAP_TYPE_CUBE_UV: 1, CUBEUV_TEXEL_WIDTH: 1 / (3 * Math.max(2 ** mip, 112)), CUBEUV_TEXEL_HEIGHT: 1 / h, CUBEUV_MAX_MIP: mip.toFixed(1) });
      } else if (kind === "equirect") bg.material.defines.HM_BACKGROUND_EQUIRECT = 1;
      bg.material.needsUpdate = true;
    }
    u.bgCube.value = source.isCubeTexture ? source : null; u.bgTexture.value = source.isCubeTexture ? null : source;
    u.bgIntensity.value = scene.backgroundIntensity; u.bgBlur.value = scene.backgroundBlurriness;
    u.bgFlip.value = source.isCubeTexture && !source.isRenderTargetTexture ? -1 : 1;
    bg.rotation.copy(scene.backgroundRotation); bg.rotation.x *= -1; bg.rotation.y *= -1; bg.rotation.z *= -1;
    if (source.isCubeTexture && !source.isRenderTargetTexture) { bg.rotation.y *= -1; bg.rotation.z *= -1; }
    u.bgRotation.value.setFromMatrix4(bg.matrix.makeRotationFromEuler(bg.rotation));
    if (source.matrixAutoUpdate) source.updateMatrix(); u.bgUvTransform.value.copy(source.matrix);
    backgroundFrames.push({ original: scene.background, source, visible: bg.mesh.visible });
    scene.background = null; bg.mesh.visible = true;
  }
  function restoreBackground() {
    const frame = backgroundFrames.pop(); if (!frame) return;
    if (scene.background === null) scene.background = frame.original;
    backgroundSurface.mesh.visible = frame.visible;
  }
  const sceneRender = function (...args) {
    originalSceneRender.apply(this, args); state.currentCamera = null; state.camera(args[2]);
    const depth = backgroundFrames.length;
    if (state.enabled) prepareBackground(args[2]);
    if (backgroundFrames.length === depth) backgroundFrames.push(null);
  };
  const sceneAfterRender = function (...args) {
    restoreBackground(); originalSceneAfterRender.apply(this, args);
  };
  function enable() {
    originalSceneRender = scene.onBeforeRender; originalSceneAfterRender = scene.onAfterRender;
    scene.onBeforeRender = sceneRender; scene.onAfterRender = sceneAfterRender; watch(scene);
  }
  function disable(releaseBindings = false) {
    if (scene.onBeforeRender === sceneRender) scene.onBeforeRender = originalSceneRender;
    if (scene.onAfterRender === sceneAfterRender) scene.onAfterRender = originalSceneAfterRender;
    while (backgroundFrames.length) restoreBackground();
    unwatch(scene);
    for (const material of [...state.materials]) {
      const binding = materials.get(material); if (!binding) continue;
      const wasActive = binding.owners.size > 0;
      binding.owners.delete(state);
      if (wasActive && !binding.owners.size) {
        binding.uniforms.hmAtmosphereEnabled.value = 0;
        material.needsUpdate = true;
      }
      if (releaseBindings) {
        binding.controllers.delete(state); state.materials.delete(material);
        if (!binding.controllers.size) releaseMaterial(material, binding);
      }
    }
    state.unsupported.clear();
  }
  function finite(value, name, nonnegative = false) {
    if (!Number.isFinite(value) || (nonnegative && value < 0)) throw new Error("Invalid atmosphere " + name);
  }
  const api = {
    get enabled() { return state.enabled; },
    set(options = {}) {
      if (state.disposed) throw new Error("Atmosphere is disposed");
      const distance = { ...state.settings.distance, ...options.distance };
      const height = { ...state.settings.height, ...options.height };
      const sky = { ...state.settings.sky, ...options.sky };
      const sunInput = options.sun || {};
      const sunDirection = sunInput.direction !== undefined ? parseDirection(sunInput.direction) : [...state.settings.sun.direction];
      const sun = {
        enabled: sunInput.enabled ?? state.settings.sun.enabled,
        direction: sunDirection,
        strength: sunInput.strength ?? state.settings.sun.strength,
        exponent: sunInput.exponent ?? state.settings.sun.exponent,
      };
      const volInput = options.volumetric || {};
      const volumetric = {
        enabled: volInput.enabled ?? state.settings.volumetric.enabled,
        strength: volInput.strength ?? state.settings.volumetric.strength,
        density: volInput.density ?? state.settings.volumetric.density,
        anisotropy: volInput.anisotropy ?? state.settings.volumetric.anisotropy,
        maxDistance: volInput.maxDistance ?? state.settings.volumetric.maxDistance,
        heightBase: volInput.heightBase !== undefined ? volInput.heightBase : state.settings.volumetric.heightBase,
        heightFalloff: volInput.heightFalloff !== undefined ? volInput.heightFalloff : state.settings.volumetric.heightFalloff,
        noise: volInput.noise ?? state.settings.volumetric.noise,
        steps: volInput.steps ?? state.settings.volumetric.steps,
      };
      const enabled = options.enabled ?? state.enabled;
      if (typeof enabled !== "boolean" || typeof distance.enabled !== "boolean" || typeof height.enabled !== "boolean" || typeof sun.enabled !== "boolean" || typeof volumetric.enabled !== "boolean") throw new Error("Atmosphere enabled must be boolean");
      if (!["linear", "exp2"].includes(distance.mode)) throw new Error("Invalid atmosphere distance mode");
      finite(distance.near, "near", true); finite(distance.far, "far", true); finite(distance.density, "density", true);
      finite(distance.maxOpacity, "distance maxOpacity", true);
      if (distance.maxOpacity > 1) throw new Error("Atmosphere distance maxOpacity must be 0-1");
      finite(height.base, "height base"); finite(height.falloff, "height falloff", true); finite(height.density, "height density", true);
      finite(sky.horizonFade, "sky horizonFade", true);
      if (sky.horizonFade > 90) throw new Error("Atmosphere sky horizonFade must be 0-90 degrees");
      finite(sun.strength, "sun strength", true);
      if (sun.strength > 1) throw new Error("Atmosphere sun strength must be 0-1");
      finite(sun.exponent, "sun exponent", true);
      if (sun.exponent <= 0) throw new Error("Atmosphere sun exponent must be positive");
      finite(volumetric.strength, "volumetric strength", true);
      if (volumetric.strength > 4) throw new Error("Atmosphere volumetric strength must be 0-4");
      finite(volumetric.density, "volumetric density", true);
      if (volumetric.density > 1) throw new Error("Atmosphere volumetric density must be 0-1");
      finite(volumetric.anisotropy, "volumetric anisotropy");
      if (volumetric.anisotropy < -0.5 || volumetric.anisotropy > 0.95) throw new Error("Atmosphere volumetric anisotropy must be -0.5 to 0.95");
      finite(volumetric.maxDistance, "volumetric maxDistance", true);
      if (volumetric.maxDistance <= 0) throw new Error("Atmosphere volumetric maxDistance must be positive");
      if (volumetric.heightBase !== null) finite(volumetric.heightBase, "volumetric heightBase");
      if (volumetric.heightFalloff !== null) finite(volumetric.heightFalloff, "volumetric heightFalloff", true);
      finite(volumetric.noise, "volumetric noise", true);
      if (volumetric.noise > 1) throw new Error("Atmosphere volumetric noise must be 0-1");
      finite(volumetric.steps, "volumetric steps", true);
      if (volumetric.steps < 4 || volumetric.steps > 32) throw new Error("Atmosphere volumetric steps must be 4-32");
      volumetric.steps = Math.round(volumetric.steps);
      let nextVolColor = undefined;
      if (volInput.color !== undefined) {
        if (volInput.color === null) nextVolColor = null;
        else if ((typeof volInput.color === "number" && Number.isFinite(volInput.color)) || typeof volInput.color === "string" || volInput.color?.isColor) nextVolColor = volInput.color;
        else throw new Error("Invalid atmosphere volumetric color");
      }
      if (distance.far <= distance.near) throw new Error("Atmosphere far must exceed near");
      if (options.color !== undefined) state.color.set(options.color);
      if (sunInput.color !== undefined) state.sunColor.set(sunInput.color);
      if (nextVolColor === null) state.hasVolumetricColor = false;
      else if (nextVolColor !== undefined) { state.volumetricColor.set(nextVolColor); state.hasVolumetricColor = true; }
      state.distance.set(distance.enabled ? (distance.mode === "exp2" ? 1 : 0) : -1, distance.near, distance.far, distance.density);
      state.distanceMaxOpacity = distance.maxOpacity;
      state.height.set(height.enabled ? height.density : 0, height.base, height.falloff, 0);
      state.sun.set(sun.direction[0], sun.direction[1], sun.direction[2], sun.enabled ? sun.strength : 0);
      state.sunExponent = sun.exponent;
      Object.assign(state.volumetric, volumetric, { color: state.hasVolumetricColor ? state.volumetricColor : null });
      state.horizonBlend = Math.sin(THREE.MathUtils.degToRad(sky.horizonFade));
      state.settings = { enabled, distance, height, sky, sun, volumetric };
      const changed = state.enabled !== enabled; state.enabled = enabled;
      if (changed) { if (enabled) enable(); else disable(); }
      return api;
    },
    bind(target, options) {
      if (state.disposed) throw new Error("Atmosphere is disposed");
      if (target?.isMaterial) {
        if (options) {
          const binding = materials.get(target);
          if (binding) releaseMaterial(target, binding);
          target.userData.atmosphere = options;
        }
        if (state.enabled) attachMaterial(target, state);
      } else if (target?.isObject3D) { if (state.enabled) watch(target); }
      else throw new Error("Atmosphere bind requires a material or Object3D");
      return target;
    },
    getSettings() {
      return {
        ...state.settings,
        color: "#" + state.color.getHexString(),
        distance: { ...state.settings.distance },
        height: { ...state.settings.height },
        sky: { ...state.settings.sky },
        sun: {
          ...state.settings.sun,
          color: "#" + state.sunColor.getHexString(),
          direction: [...state.settings.sun.direction],
        },
        volumetric: {
          ...state.settings.volumetric,
          color: state.hasVolumetricColor ? "#" + state.volumetricColor.getHexString() : null,
        },
      };
    },
    diagnostics() { return { enabled: state.enabled, materials: state.materials.size, unsupported: [...state.unsupported.values()] }; },
    dispose() {
      if (state.disposed) return; disable(true); state.enabled = false; state.disposed = true; controllers.delete(scene); delete scene.userData.hmAtmosphere;
      if (backgroundSurface) { backgroundSurface.root.removeFromParent(); backgroundSurface.mesh.geometry.dispose(); backgroundSurface.material.dispose(); }
    },
  };
  state.api = api; controllers.set(scene, state);
  // Read-only fog parameters for post effects (scene renderer fades AO by the same transmission, reads volumetric shafts, and pre-attaches materials during warmup).
  Object.defineProperty(scene.userData, "hmAtmosphere", {
    configurable: true, enumerable: false,
    get: () => (state.disposed ? null : { enabled: state.enabled, color: state.color, distance: state.distance, maxOpacity: state.distanceMaxOpacity, height: state.height, volumetric: state.volumetric, prepare }),
  });
  return api;
}
