// ★ 平台生成，不要手改 ★ 每次特效声明变化都会整份重写。
// 特效**实现**在 src/effects/<key>.js 里，那些文件交付之后就是你的、随便改——但这一份是接线。
//
// 当前状态：
//   leather_dust     Particles · 一次性 0.48s · 同屏≤8  已交付
//   courtyard_rain   Volume · 循环 · 同屏≤1  已交付

import * as THREE from 'three'
import { trackFactoryObject, factoryFact } from '../runtime/factory-usage.js'
// 粒子贴图从贴图线来（声明里写了 sprite 的才有）。★ 由这一层注入，实现自己不许加载资源 ★
// 那条禁令是为了让实现只依赖 three：谁拥有加载谁就得处理「还没到」，而那正是这个模块的活。
import { assets } from '../runtime/asset-runtime.js'

const EFFECT_TEXTURES = {}
const FACTORY_EFFECT_READY = {"leather_dust":true,"courtyard_rain":true}
export const EFFECT_SPECS = {
  "leather_dust": {
    "kind": "particles",
    "sizeMeters": [
      0.18,
      0.11,
      0.18
    ],
    "durationSec": 0.48,
    "loop": false,
    "attach": "world",
    "maxOnScreen": 8,
    "params": [
      {
        "name": "strength",
        "type": "number",
        "default": 1,
        "min": 0,
        "max": 2,
        "means": "Amount of pale dust lifted on each press"
      }
    ],
    "description": "Tiny soft fan of a few pale tan leather dust motes and a subtle powder fleck puff right at punch tip; rises a few centimeters then disappears quickly, no sparks or lights.",
    "drivenBy": "Mallet punch contact"
  },
  "courtyard_rain": {
    "kind": "volume",
    "sizeMeters": [
      15,
      8,
      12
    ],
    "durationSec": 2,
    "loop": true,
    "attach": "world",
    "maxOnScreen": 1,
    "params": [
      {
        "name": "intensity",
        "type": "number",
        "default": 0.8,
        "min": 0,
        "max": 1,
        "means": "Density and visible strength of rainfall threads"
      }
    ],
    "description": "Thin oblique broken blue-silver rainfall streaks in outdoor depth, subdued and fine, a few warmer near lit eaves. Wide exterior box, shader/instanced fine rainfall; no splashes indoors.",
    "drivenBy": "Persistent rainy dusk outdoors"
  }
}

// 顶层 await：import 本模块的代码都会等它加载完，所以 makeEffect 是**同步**的。
const IMPL = {}
const effectKeys = Object.keys(EFFECT_SPECS)
let nextEffect = 0
await Promise.all(Array.from({ length: Math.min(16, effectKeys.length) }, async () => {
  while (nextEffect < effectKeys.length) {
    const key = effectKeys[nextEffect++]
    try {
      IMPL[key] = await import(`./effects/${key}.js`)
    } catch (err) {
      console.warn('[effects] 实现没加载上，这个特效会是空的', key, err)
    }
  }
}))

// 取用历史独立于 live；一次性特效过期、移除或实现失败都不撤销已经发生的请求。
const usedEffects = Object.fromEntries(Object.keys(EFFECT_SPECS).map((key) => [key, false]))
try {
  Object.defineProperty(window, '__HM_EFFECT_USAGE__', {
    configurable: true,
    get: () => Object.freeze({ ...usedEffects })
  })
} catch {} // 旧工程或诊断出口不可写时继续运行，取证侧保留未知。

// 活着的实例。★ 注册表放在这儿而不是让业务自己收集 ★ 每帧驱动、到时移除、同屏上限
// 三件事都要按实例做，散在调用处必然漏一处（漏了的表现是「特效不动」或「越攒越多」）。
const live = new Set()
let clock = 0

const warned = new Set()
const warnOnce = (msg) => {
  if (warned.has(msg)) return
  warned.add(msg)
  console.warn('[effects] ' + msg)
}

/**
 * 粒子贴图：声明了 sprite 才去取，没到位就是 null（实现退回程序化衰减）。
 *
 * ★ 必须改成 clamp ★ `textureOf` 交出来的那份是 RepeatWrapping（它是给平铺表面准备的）。
 * 粒子贴图不平铺：uv 稍微出界就会把对边的像素卷过来，一团软边烟雾的边缘会出现一圈来自
 * 另一侧的亮点。`gl_PointCoord` 恒在 0..1 所以点精灵那条路看不出来，而自己算 uv 的实现
 * （billboard、拖尾条带）会撞上——两种写法都合法，所以在这儿一次改对。
 * 改的是 clone，不影响别处那份。
 */
function spriteTextureOf(spec) {
  if (!spec.sprite) return null
  try {
    const tex = assets.textureOf(spec.sprite, 'base')
    if (tex) {
      tex.wrapS = THREE.ClampToEdgeWrapping
      tex.wrapT = THREE.ClampToEdgeWrapping
    }
    return tex
  } catch (err) {
    return null
  }
}

function effectTextureOf(request) {
  try {
    const tex = assets.textureOf(request.slotId, 'base');
    if (!tex) return null;
    tex.colorSpace = request.kind === 'color' ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    tex.wrapS = tex.wrapT = request.kind === 'noise' ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
    return tex;
  } catch { return null; }
}

const effectPool = new Map()

function isPlainObject(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

function effectPoolKey(key, opts) {
  if (!opts || typeof opts !== 'object') return key
  if (opts.poolable === false) return null
  const parts = []
  for (const k of Object.keys(opts).sort()) {
    if (k === 'at' || k === 'position' || k === 'poolable') continue
    const v = opts[k]
    if (k === 'params') {
      if (v == null || isPlainObject(v)) continue
      return null
    }
    const tv = typeof v
    if (v == null || tv === 'number' || tv === 'string' || tv === 'boolean') {
      parts.push(k + '=' + String(v))
    } else if (Array.isArray(v) && v.every((x) => typeof x === 'number' || typeof x === 'string')) {
      parts.push(k + '=[' + v.join(',') + ']')
    } else if (v?.isColor) {
      parts.push(k + '=#' + v.getHexString())
    } else {
      return null
    }
  }
  return parts.length ? key + '|' + parts.join('&') : key
}

function syncEffectParams(key, obj, opts) {
  const target = obj?.userData?.params
  if (!isPlainObject(target)) return
  const defaults = IMPL[key]?.params
  if (isPlainObject(defaults)) {
    for (const pk of Object.keys(defaults)) {
      const dv = defaults[pk]
      target[pk] = dv?.clone ? dv.clone() : Array.isArray(dv) ? [...dv] : dv
    }
  }
  const incoming = opts?.params
  if (isPlainObject(incoming)) {
    for (const pk of Object.keys(incoming)) {
      const pv = incoming[pk]
      if (pv !== undefined) target[pk] = pv?.clone ? pv.clone() : Array.isArray(pv) ? [...pv] : pv
    }
  }
}

function ancestorsVisible(obj) {
  for (let p = obj?.parent; p; p = p.parent) {
    if (!p.visible) return false
  }
  return true
}

function effectParamsSig(params) {
  if (!params || typeof params !== 'object') return ''
  let sig = ''
  for (const k in params) {
    const v = params[k]
    if (v == null || typeof v !== 'object') sig += k + '=' + v + ';'
    else if (v.isVector3) sig += k + '=' + v.x + ',' + v.y + ',' + v.z + ';'
    else if (v.isColor) sig += k + '=' + v.r + ',' + v.g + ',' + v.b + ';'
    else if (Array.isArray(v)) sig += k + '=' + v.length + ':' + (v[0] ?? '') + ';'
    else sig += k + '=obj;'
  }
  return sig
}

const EFFECT_NAN_GUARD =
  '\nif (!(gl_FragColor.r >= 0.0 && gl_FragColor.g >= 0.0 && gl_FragColor.b >= 0.0 && gl_FragColor.a >= 0.0)) gl_FragColor = vec4(0.0);\ngl_FragColor = clamp(gl_FragColor, vec4(0.0), vec4(32.0, 32.0, 32.0, 1.0));\n'

/**
 * 在创建期为透明特效 ShaderMaterial 统一注入 NaN/Inf 防护（与 visual.js 的 enhanceSceneMaterials 逐字节一致），
 * 避免预热第 1 份实例被 hmLateEnhance 改写而游玩中第 2..N 份同屏实例未改写，导致 WebGLProgram 缓存失配重编译。
 */
function guardEffectMaterials(root) {
  if (!root?.traverse) return
  root.traverse((o) => {
    if (!o?.material) return
    const list = Array.isArray(o.material) ? o.material : [o.material]
    for (let i = 0; i < list.length; i++) {
      const mat = list[i]
      if (
        !mat ||
        !mat.isShaderMaterial ||
        !mat.transparent ||
        typeof mat.fragmentShader !== 'string' ||
        mat.fragmentShader.indexOf('gl_FragColor') === -1 ||
        mat.userData?.__hmNanGuarded
      ) {
        continue
      }
      if (mat.fragmentShader.indexOf('#include <colorspace_fragment>') !== -1) {
        mat.fragmentShader = mat.fragmentShader.replace(
          '#include <colorspace_fragment>',
          EFFECT_NAN_GUARD + '#include <colorspace_fragment>',
        )
        mat.userData.__hmNanGuarded = true
      } else {
        const lastBrace = mat.fragmentShader.lastIndexOf('}')
        if (lastBrace > 0) {
          mat.fragmentShader =
            mat.fragmentShader.slice(0, lastBrace) +
            EFFECT_NAN_GUARD +
            mat.fragmentShader.slice(lastBrace)
          mat.userData.__hmNanGuarded = true
        }
      }
    }
  })
}

/**
 * 建一个实例，返回 Object3D（挂哪、什么时候删由你）。
 * ★ 永远返回一个 Object3D，不返回 null ★ 实现缺失或写坏了给一个空 Group——
 * 和 assets.textureOf 返回 null 是同一个立场：缺失是合法状态，调用处不用判断。
 */
export function makeEffect(key, opts = {}) {
  const spec = EFFECT_SPECS[key]
  if (!spec) {
    warnOnce('"' + key + '" 没声明过（拼错了？）—— 返回空 Group')
    return new THREE.Group()
  }
  if (Object.hasOwn(usedEffects, key)) usedEffects[key] = true
  let obj = null
  try {
    // sprite 排在 opts 前面：调用方想自己传一张也拦不住它。
    const textures = Object.fromEntries(Object.entries(EFFECT_TEXTURES[key] || {}).map(([name, request]) => [name, effectTextureOf(request)]));
    obj = IMPL[key]?.create?.({ sprite: textures.sprite || spriteTextureOf(spec), textures, ...opts }) ?? null
  } catch (err) {
    console.warn('[effects] create 抛了，返回空 Group', key, err)
  }
  if (!obj?.isObject3D) {
    try { const fact = factoryFact('effect', key, 'implementation', null); if (fact) fact.error = 'effect_create_failed'; } catch {}
    return new THREE.Group()
  }
  guardEffectMaterials(obj)
  try { if (FACTORY_EFFECT_READY[key]) { trackFactoryObject(obj, 'effect', key, 'implementation', 'src/effects/' + key + '.js'); const fact = factoryFact('effect', key, 'implementation'); if (fact) fact.needsUpdate = typeof obj.userData.update === 'function'; } } catch {}
  try { if (!FACTORY_EFFECT_READY[key]) { const fact = factoryFact('effect', key, 'implementation', null); if (fact) fact.error = 'effect_placeholder'; } } catch {}
  obj.userData.effectKey = key
  const initiallyHidden = obj.visible === false
  live.add({
    obj,
    key,
    born: clock,
    ttl: spec.loop ? Infinity : spec.durationSec,
    auto: false,
    poolKey: null,
    selfHidden: initiallyHidden,
    lastParamsSig: initiallyHidden ? effectParamsSig(obj.userData?.params) : '',
  })
  return obj
}

/**
 * 一次性特效：建 + 挂 + 到时自动回收到对象池复用（避免频繁 dispose 触发 WebGL program 销毁重编）。
 * 位置用 at（Vector3 或 [x,y,z]）；传入 poolable:false 可强制跳过复用、到期直接销毁。
 * 撞到同屏上限时**不建**，返回 null —— 那个上限是这条线唯一的硬顶（特效吃填充率，
 * 性能探针量不到，所以只能在这儿挡）。
 */
export function spawnEffect(key, parent, opts = {}) {
  const spec = EFFECT_SPECS[key]
  if (!spec || !parent) return null
  let n = 0
  for (const e of live) if (e.key === key) n++
  if (n >= spec.maxOnScreen) return null
  const poolKey = !spec.loop ? effectPoolKey(key, opts) : null
  const bucket = poolKey ? effectPool.get(poolKey) : null
  if (bucket && bucket.length > 0) {
    if (Object.hasOwn(usedEffects, key)) usedEffects[key] = true
    const obj = bucket.pop()
    obj.position?.set?.(0, 0, 0)
    obj.rotation?.set?.(0, 0, 0)
    obj.scale?.set?.(1, 1, 1)
    obj.visible = true
    const at = opts.at ?? opts.position ?? null
    if (Array.isArray(at)) obj.position?.set?.(at[0] ?? 0, at[1] ?? 0, at[2] ?? 0)
    else if (at?.isVector3) obj.position?.copy?.(at)
    syncEffectParams(key, obj, opts)
    try { obj.userData?.reset?.(opts) } catch {}
    try { obj.userData?.update?.(0, 0) } catch {}
    parent.add(obj)
    live.add({
      obj,
      key,
      born: clock,
      ttl: spec.loop ? Infinity : spec.durationSec,
      auto: true,
      poolKey,
      selfHidden: false,
      lastParamsSig: '',
    })
    return obj
  }
  const obj = makeEffect(key, opts)
  const at = opts.at ?? opts.position ?? null
  if (Array.isArray(at)) obj.position?.set?.(at[0] ?? 0, at[1] ?? 0, at[2] ?? 0)
  else if (at?.isVector3) obj.position?.copy?.(at)
  parent.add(obj)
  const hasParams = opts && typeof opts === 'object' && isPlainObject(opts.params)
  const effectivePoolKey =
    poolKey && (!hasParams || isPlainObject(obj.userData?.params) || typeof obj.userData?.reset === 'function')
      ? poolKey
      : null
  for (const e of live) if (e.obj === obj) { e.auto = true; e.poolKey = effectivePoolKey; }
  return obj
}

/** ★ 每帧调一次 ★（放在你的 update 里）。不调的话所有特效都是静止的。 */
export function updateEffects(dt) {
  const step = Number.isFinite(dt) ? dt : 0
  clock += step
  for (const e of [...live]) {
    // 持久特效（makeEffect）：父级隐藏或外部主动设 obj.visible=false 时跳过更新，
    // 既避免隐藏态高顶点循环空转，也防止特效 update 强行把外部隐藏的根节点翻回可见；
    // 若是特效自己按 params 设为隐藏（selfHidden），params 一变即刻唤醒。
    if (!e.auto) {
      if (!ancestorsVisible(e.obj)) continue
      if (e.obj.visible === false) {
        if (!e.selfHidden) continue
        const sig = effectParamsSig(e.obj.userData?.params)
        if (sig === e.lastParamsSig) continue
      }
    }
    try {
      e.obj.userData.update?.(clock - e.born, step)
      try { const fact = factoryFact('effect', e.key, 'implementation'); if (fact) fact.updated = true; } catch {}
    } catch (err) {
      try { const fact = factoryFact('effect', e.key, 'implementation'); if (fact) fact.error = 'effect_update_failed'; } catch {}
      live.delete(e) // 一个抛异常的特效不能每帧刷一遍控制台
      console.warn('[effects] update 抛了，已摘掉这个实例', e.key, err)
      continue
    }
    if (!e.auto) {
      if (e.obj.visible === false) {
        e.selfHidden = true
        e.lastParamsSig = effectParamsSig(e.obj.userData?.params)
      } else {
        e.selfHidden = false
        e.lastParamsSig = ''
      }
    }
    // 一次性且是 spawnEffect 建的 → 到时回收到对象池（超池容量或显式禁用池时才 dispose）。
    if (e.auto && clock - e.born > e.ttl) {
      const spec = EFFECT_SPECS[e.key]
      const cap = Math.max((spec?.maxOnScreen || 1) + 1, 2)
      e.obj.removeFromParent()
      if (e.poolKey) {
        let bucket = effectPool.get(e.poolKey)
        if (!bucket) { bucket = []; effectPool.set(e.poolKey, bucket) }
        if (bucket.length < cap) {
          e.obj.visible = false
          bucket.push(e.obj)
          live.delete(e)
          continue
        }
      }
      e.obj.traverse((o) => {
        o.geometry?.dispose?.()
        if (o.material) for (const m of [].concat(o.material)) m.dispose?.()
      })
      live.delete(e)
    }
  }
}

/** 手动摘掉一个 makeEffect 建的实例（停止驱动，不动场景图）。 */
export function removeEffect(obj) {
  for (const e of [...live]) if (e.obj === obj) live.delete(e)
}

/**
 * 预热已声明的特效：
 * - 一次性特效（loop=false）：提前实例化 1 份临时挂入场景参与首帧 shader 编译，release 后直接收进 effectPool，首次 spawnEffect 零重建、零编译卡顿；
 * - 未在加载期预挂的循环特效（loop=true 且 live 中尚无实例）：临时挂载预编译 shader 后在 release 时释放销毁，避免游玩中动态 makeEffect 才首次编译。
 * 不改动 usedEffects 或 factoryFact 诊断状态。
 */
export function warmupEffects(targetScene) {
  if (!targetScene?.isObject3D) return () => {}
  const temp = []
  for (const [key, spec] of Object.entries(EFFECT_SPECS)) {
    if (!spec.loop) {
      const bucket = effectPool.get(key)
      if (bucket && bucket.length > 0) continue
    }
    let alreadyLive = false
    for (const e of live) {
      if (e.key === key) { alreadyLive = true; break }
    }
    if (alreadyLive) continue
    let obj = null
    try {
      const textures = Object.fromEntries(
        Object.entries(EFFECT_TEXTURES[key] || {}).map(([name, request]) => [name, effectTextureOf(request)]),
      )
      obj = IMPL[key]?.create?.({ sprite: textures.sprite || spriteTextureOf(spec), textures }) ?? null
    } catch {}
    if (!obj?.isObject3D) continue
    guardEffectMaterials(obj)
    obj.userData.effectKey = key
    obj.visible = true
    obj.traverse((o) => {
      if (o.isMesh || o.isPoints || o.isLine || o.isSprite) o.frustumCulled = false
    })
    targetScene.add(obj)
    temp.push({ key, obj, poolable: !spec.loop })
  }
  return function releaseWarmupEffects() {
    for (const { key, obj, poolable } of temp) {
      obj.removeFromParent()
      obj.visible = false
      const spec = EFFECT_SPECS[key]
      const cap = Math.max((spec?.maxOnScreen || 1) + 1, 2)
      if (poolable) {
        let bucket = effectPool.get(key)
        if (!bucket) { bucket = []; effectPool.set(key, bucket) }
        if (bucket.length < cap) {
          bucket.push(obj)
          continue
        }
      }
      obj.traverse((o) => {
        o.geometry?.dispose?.()
        if (o.material) for (const m of [].concat(o.material)) m.dispose?.()
      })
    }
  }
}

if (typeof globalThis !== 'undefined') {
  const hooks = globalThis.__HM_EFFECTS_WARMUP__ || (globalThis.__HM_EFFECTS_WARMUP__ = new Set())
  hooks.add(warmupEffects)
}

export const hasEffect = (key) => typeof IMPL[key]?.create === 'function'
export const paramsOf = (key) => ({ ...(IMPL[key]?.params ?? {}) })
export const liveCount = (key) => {
  let n = 0
  for (const e of live) if (e.key === key) n++
  return n
}

export function createLeatherDust(opts = {}) { return makeEffect("leather_dust", opts) }
export function createCourtyardRain(opts = {}) { return makeEffect("courtyard_rain", opts) }

