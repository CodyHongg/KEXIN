// Contract: runtime/i18n.d.ts.
const RTL_LANGUAGES = new Set(["ar", "he", "fa", "ur"]);
const LATIN_FONT_LOCALES = new Set(["en", "fr", "de", "es", "pt", "it", "nl", "pl", "sv", "tr", "vi", "id"]);
const PLACEHOLDER = /\{([A-Za-z_$][\w$]*)\}/g;
const FETCH_TIMEOUT_MS = 5000;
const FONT_SWAP_TIMEOUT_MS = 3000;

function primaryLanguage(tag) {
  return String(tag || "").trim().split(/[-_]/)[0].toLowerCase();
}

function isLocaleId(value) {
  return typeof value === "string" && /^[a-z]{2,3}$/.test(value);
}

function localeToFontScript(tag) {
  const lang = primaryLanguage(tag);
  if (lang === "zh") return "zh";
  if (lang === "ja") return "ja";
  if (lang === "ko") return "ko";
  if (LATIN_FONT_LOCALES.has(lang)) return "latin";
  return null;
}

function findPrimaryFontStylesheet() {
  if (typeof document === "undefined" || !document.head) return null;
  const links = document.querySelectorAll('link[rel="stylesheet"]');
  for (const link of links) {
    const href = link.getAttribute("href") || "";
    if (/(?:^|\/)assets\/fonts\/ui-fonts\.css(?:[?#]|$)/i.test(href)) return link;
  }
  return null;
}

function hasActiveFontStylesheet(script) {
  if (typeof document === "undefined" || !script) return false;
  return Boolean(
    document.querySelector(
      'link[rel="stylesheet"][data-hm-ui-fonts-script="' + script + '"]',
    ),
  );
}

function activateLocalizedFontStylesheet(script) {
  if (!script || hasActiveFontStylesheet(script)) return Promise.resolve();
  const primaryLink = findPrimaryFontStylesheet();
  if (!primaryLink) return Promise.resolve();
  const targetHref = new URL("../assets/fonts/ui-fonts." + script + ".css", import.meta.url).href;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ok) primaryLink.remove();
      else nextLink.remove();
      resolve();
    };
    const nextLink = document.createElement("link");
    nextLink.rel = "stylesheet";
    nextLink.href = targetHref;
    nextLink.dataset.hmUiFontsScript = script;
    const timer = setTimeout(() => finish(false), FONT_SWAP_TIMEOUT_MS);
    nextLink.onload = () => finish(true);
    nextLink.onerror = () => finish(false);
    primaryLink.insertAdjacentElement("afterend", nextLink);
  });
}

async function loadTable(path) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(new URL(path, import.meta.url), { signal: controller.signal });
    if (!response.ok) return null;
    const value = await response.json();
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const [manifest, sourceTable, embeddedSource] = await Promise.all([
  loadTable("../locales/manifest.json"),
  loadTable("../locales/source.json"),
  import("../locales/source.generated.js").then((module) => module.default, () => null),
]);
const source = sourceTable || embeddedSource || {};
const sourceLocale = manifest && typeof manifest.source === "string" ? primaryLanguage(manifest.source) : null;
const declared = manifest && Array.isArray(manifest.locales) ? manifest.locales.map(primaryLanguage).filter(isLocaleId) : [];
const availableLocales = Object.freeze(
  [...new Set(isLocaleId(sourceLocale) ? [sourceLocale, ...declared] : declared)],
);

function pickLocale() {
  const requested = primaryLanguage(new URLSearchParams(location.search).get("lang"));
  if (isLocaleId(requested) && availableLocales.includes(requested)) return requested;
  return sourceLocale;
}

const picked = pickLocale();
const sourceScript = localeToFontScript(sourceLocale);
const pickedScript = localeToFontScript(picked);
const shouldSwapFontScript = Boolean(picked && picked !== sourceLocale && pickedScript && pickedScript !== sourceScript);
const [translated] = await Promise.all([
  picked && picked !== sourceLocale ? loadTable("../locales/" + picked + ".json").then((v) => v || {}) : Promise.resolve({}),
  shouldSwapFontScript ? activateLocalizedFontStylesheet(pickedScript) : Promise.resolve(),
]);

export const locale = picked || primaryLanguage(document.documentElement.lang) || "und";
export const dir = RTL_LANGUAGES.has(locale) ? "rtl" : "ltr";
if (picked) {
  document.documentElement.lang = picked;
  document.documentElement.dir = dir;
}

// Runtime multilingual text-overflow safety net: active ONLY when ?lang= selects a real
// translated locale different from sourceLocale (disabled for default source and "qps" inspector).
const shouldGuardLocalizedOverflow = Boolean(
  picked &&
    picked !== sourceLocale &&
    picked !== "qps" &&
    typeof document !== "undefined" &&
    typeof window !== "undefined",
);

if (shouldGuardLocalizedOverflow) {
  const FIT_SELECTOR =
    "h1,h2,h3,h4,button,[role='button'],p,label,small,figcaption,span,a,b,strong,em,dt,dd,li,div";
  const HEADING_RE = /^H[1-4]$/;
  const LATIN_WORD_RE = /[A-Za-zÀ-ÖØ-öø-ɏ]{4,}/g;
  const VERTICAL_WRITING_LOCALES = new Set(["zh", "ja"]);
  const VERTICAL_WRITING_RE = /^(?:vertical|sideways)/i;
  const disallowVerticalWriting = !VERTICAL_WRITING_LOCALES.has(locale);
  const fittedMap = new WeakMap();
  let fitRaf = 0;
  let isFitting = false;

  const hasDirectText = (el) => {
    for (const node of el.childNodes) {
      if (node.nodeType === 3 && node.nodeValue && node.nodeValue.trim().length > 0) {
        return true;
      }
    }
    return false;
  };

  const directTextUnionRect = (el) => {
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    let found = false;
    for (const node of el.childNodes) {
      if (node.nodeType !== 3 || !node.nodeValue || !node.nodeValue.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const r = range.getBoundingClientRect();
      if (r.width > 0.5 && r.height > 0.5) {
        found = true;
        if (r.left < left) left = r.left;
        if (r.top < top) top = r.top;
        if (r.right > right) right = r.right;
        if (r.bottom > bottom) bottom = r.bottom;
      }
    }
    return found ? { left, top, right, bottom, width: right - left, height: bottom - top } : null;
  };

  const textOverflowsRect = (el, boxRect) => {
    for (const node of el.childNodes) {
      if (node.nodeType !== 3 || !node.nodeValue || !node.nodeValue.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const r = range.getBoundingClientRect();
      if (
        r.width > 0.5 &&
        (r.width > boxRect.width + 2 ||
          r.right > boxRect.right + 2 ||
          r.left < boxRect.left - 2)
      ) {
        return true;
      }
    }
    return false;
  };

  const hasBrokenLatinWord = (el) => {
    for (const node of el.childNodes) {
      if (node.nodeType !== 3 || !node.nodeValue) continue;
      const text = node.nodeValue;
      LATIN_WORD_RE.lastIndex = 0;
      let m;
      while ((m = LATIN_WORD_RE.exec(text)) !== null) {
        const range = document.createRange();
        range.setStart(node, m.index);
        range.setEnd(node, m.index + m[0].length);
        const rects = [...range.getClientRects()].filter((r) => r.width > 0.5 && r.height > 0.5);
        if (rects.length >= 2) {
          let minTop = Infinity, maxTop = -Infinity;
          for (const r of rects) {
            if (r.top < minTop) minTop = r.top;
            if (r.top > maxTop) maxTop = r.top;
          }
          if (maxTop - minTop > 6) return true;
        }
      }
    }
    return false;
  };

  const computeVerticalCap = (el, curStyle, elRect, root) => {
    let cap = Infinity;
    if (curStyle.overflowY === "auto" || curStyle.overflowY === "scroll") return cap;
    if (el.clientHeight > 12 && el.scrollHeight > el.clientHeight + 2) {
      const tr = directTextUnionRect(el);
      if (tr && (tr.bottom > elRect.bottom + 2 || tr.top < elRect.top - 2)) {
        cap = Math.min(cap, el.clientHeight);
      }
    }
    if (!HEADING_RE.test(el.tagName)) return cap;

    const tr = directTextUnionRect(el);
    if (!tr) return cap;

    // 1. Bounded plaque / fixed aspect-ratio emblem bottom edge
    const container =
      (curStyle.position === "absolute" ? el.offsetParent : el.parentElement) ||
      el.parentElement;
    if (
      container &&
      container !== root &&
      container !== document.body &&
      container !== document.documentElement
    ) {
      const cStyle = getComputedStyle(container);
      const cRect = container.getBoundingClientRect();
      if (
        cStyle.display !== "inline" &&
        cStyle.display !== "contents" &&
        cStyle.overflowY !== "auto" &&
        cStyle.overflowY !== "scroll" &&
        cRect.height >= 40 &&
        elRect.top >= cRect.top - 4 &&
        elRect.top < cRect.bottom - 16 &&
        tr.bottom > cRect.bottom + 2
      ) {
        const remain = cRect.bottom - elRect.top - 4;
        if (remain >= 20) cap = Math.min(cap, remain);
      }
    }

    // 2. Sibling below heading (e.g. subtitle pill inside a fixed emblem)
    const parent = el.parentElement;
    if (parent && parent !== root) {
      for (const sib of parent.children) {
        if (sib === el) continue;
        if (sib.getAttribute("aria-hidden") === "true" || sib.closest('[aria-hidden="true"]')) continue;
        const sStyle = getComputedStyle(sib);
        if (sStyle.display === "none" || sStyle.visibility === "hidden" || Number(sStyle.opacity) === 0) continue;
        const sRect = sib.getBoundingClientRect();
        if (sRect.width <= 4 || sRect.height <= 4) continue;
        const horizOverlap = Math.min(elRect.right, sRect.right) - Math.max(elRect.left, sRect.left);
        if (horizOverlap > 8 && sRect.top > elRect.top + 12 && tr.bottom > sRect.top - 2) {
          const remain = sRect.top - elRect.top - 4;
          if (remain >= 20) cap = Math.min(cap, remain);
        }
      }
    }

    // 3. Interactive button below heading (collision OR pushed below viewport bottom)
    for (const btn of root.querySelectorAll('button, [role="button"]')) {
      if (btn === el || btn.contains(el) || el.contains(btn)) continue;
      const bStyle = getComputedStyle(btn);
      if (bStyle.display === "none" || bStyle.visibility === "hidden" || Number(bStyle.opacity) === 0) continue;
      const bRect = btn.getBoundingClientRect();
      if (bRect.width <= 4 || bRect.height <= 4) continue;
      const horizOverlap = Math.min(elRect.right, bRect.right) - Math.max(elRect.left, bRect.left);
      if (horizOverlap > 8 && bRect.top > elRect.top + 12 && tr.bottom > bRect.top - 2) {
        const remain = bRect.top - elRect.top - 6;
        if (remain >= 20) cap = Math.min(cap, remain);
      } else if (
        (btn.id === "hm-game-start" || btn.getAttribute("data-hm-action") === "start-game") &&
        bRect.top > elRect.bottom - 4 &&
        bRect.bottom > window.innerHeight - 2 &&
        elRect.height > parseFloat(curStyle.fontSize) * 1.4
      ) {
        const excess = bRect.bottom - window.innerHeight + 8;
        const remain = elRect.height - excess;
        if (remain >= 28) cap = Math.min(cap, remain);
      }
    }

    return cap;
  };

  const restoreBaseline = (el, base) => {
    el.style.fontSize = base.fontSize;
    el.style.letterSpacing = base.letterSpacing;
    el.style.lineHeight = base.lineHeight;
    el.style.whiteSpace = base.whiteSpace;
    el.style.overflowWrap = base.overflowWrap;
    el.style.wordBreak = base.wordBreak;
    el.style.textWrap = base.textWrap;
    el.style.maxWidth = base.maxWidth;
    el.style.writingMode = base.writingMode;
    el.style.textOrientation = base.textOrientation;
    el.style.height = base.height;
    el.style.maxHeight = base.maxHeight;
    el.style.inlineSize = base.inlineSize;
    el.style.maxInlineSize = base.maxInlineSize;
    el.style.textAlign = base.textAlign;
    el.style.marginInlineEnd = base.marginInlineEnd;
    el.style.translate = base.translate;
  };

  const fitElement = (el, root) => {
    const directText = hasDirectText(el);
    if (el.getAttribute("aria-hidden") === "true" || el.closest('[aria-hidden="true"]')) return;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return;
    const isVerticalWrapper =
      !directText &&
      disallowVerticalWriting &&
      VERTICAL_WRITING_RE.test(style.writingMode || "") &&
      (el.textContent || "").trim().length > 0;
    if (!directText && !isVerticalWrapper) return;
    if (el.clientWidth <= 12 || el.clientHeight <= 8) return;
    if (String(style.clipPath || "").includes("inset(50%)")) return;
    if (
      !isVerticalWrapper &&
      (style.overflowX === "auto" ||
        style.overflowX === "scroll" ||
        style.textOverflow === "ellipsis")
    ) {
      return;
    }

    let parentCap = 0;
    const parent = el.parentElement;
    if (
      style.position !== "absolute" &&
      style.position !== "fixed" &&
      parent &&
      parent !== root &&
      parent !== document.body &&
      parent !== document.documentElement
    ) {
      const pStyle = getComputedStyle(parent);
      if (
        pStyle.display !== "inline" &&
        pStyle.display !== "contents" &&
        pStyle.overflowX !== "auto" &&
        pStyle.overflowX !== "scroll" &&
        pStyle.textOverflow !== "ellipsis" &&
        parent.clientWidth > 12
      ) {
        parentCap = parent.clientWidth;
      }
    }

    const text = el.textContent || "";
    const prev = fittedMap.get(el);
    if (
      prev &&
      prev.lastText === text &&
      Math.abs(prev.lastClientWidth - el.clientWidth) <= 1 &&
      Math.abs(prev.lastParentCap - parentCap) <= 1 &&
      Math.abs(prev.lastViewportH - window.innerHeight) <= 1
    ) {
      if (prev.adjusted) return;
    }
    if (prev && prev.adjusted) {
      restoreBaseline(el, prev.base);
    }

    let curStyle = getComputedStyle(el);
    let elRect = el.getBoundingClientRect();
    const isHeading = HEADING_RE.test(el.tagName);
    const needsHorizontalFlip =
      disallowVerticalWriting &&
      VERTICAL_WRITING_RE.test(curStyle.writingMode || "");
    const selfOverflows =
      directText &&
      el.scrollWidth > el.clientWidth + 2 &&
      (curStyle.overflowX !== "hidden" || textOverflowsRect(el, elRect));
    const parentOverflows =
      directText &&
      parentCap > 0 &&
      el.scrollWidth > parentCap + 2 &&
      textOverflowsRect(el, parent.getBoundingClientRect());
    const brokenWord = directText && isHeading && hasBrokenLatinWord(el);
    const verticalCap = directText ? computeVerticalCap(el, curStyle, elRect, root) : Infinity;
    const verticalOverflows = Number.isFinite(verticalCap);

    if (!needsHorizontalFlip && !selfOverflows && !parentOverflows && !brokenWord && !verticalOverflows) {
      fittedMap.set(el, {
        base: prev ? prev.base : null,
        adjusted: false,
        lastText: text,
        lastClientWidth: el.clientWidth,
        lastParentCap: parentCap,
        lastViewportH: window.innerHeight,
      });
      return;
    }

    const base = prev?.base || {
      fontSize: el.style.fontSize,
      letterSpacing: el.style.letterSpacing,
      lineHeight: el.style.lineHeight,
      whiteSpace: el.style.whiteSpace,
      overflowWrap: el.style.overflowWrap,
      wordBreak: el.style.wordBreak,
      textWrap: el.style.textWrap,
      maxWidth: el.style.maxWidth,
      writingMode: el.style.writingMode,
      textOrientation: el.style.textOrientation,
      height: el.style.height,
      maxHeight: el.style.maxHeight,
      inlineSize: el.style.inlineSize,
      maxInlineSize: el.style.maxInlineSize,
      textAlign: el.style.textAlign,
      marginInlineEnd: el.style.marginInlineEnd,
      translate: el.style.translate,
    };

    if (needsHorizontalFlip) {
      const origLsPx = parseFloat(curStyle.letterSpacing);
      const origFsPx = parseFloat(curStyle.fontSize);
      const origLhPx = parseFloat(curStyle.lineHeight);
      const origMie = parseFloat(curStyle.marginInlineEnd);
      const origTranslate = curStyle.translate;
      el.style.writingMode = "horizontal-tb";
      el.style.textOrientation = "mixed";
      if (directText) {
        el.style.inlineSize = "auto";
        el.style.maxInlineSize = "100%";
        el.style.maxWidth = "100%";
        el.style.height = "auto";
        el.style.maxHeight = "none";
        el.style.whiteSpace = "normal";
        el.style.overflowWrap = "break-word";
        el.style.textWrap = "balance";
        el.style.textAlign = "center";
        if (Number.isFinite(origLsPx) && origLsPx < -0.5) {
          el.style.letterSpacing = "normal";
        }
        if (Number.isFinite(origFsPx) && Number.isFinite(origLhPx) && origLhPx < origFsPx * 1.08) {
          el.style.lineHeight = "1.12";
        }
        if (origTranslate && origTranslate !== "none") {
          el.style.translate = "none";
        }
        if (Number.isFinite(origMie) && origMie > 4) {
          el.style.marginInlineEnd = "0";
        }
        // Vertical CJK headings are sized for tall single-column glyphs (e.g. 60-90px inside a 200px scroll);
        // cap initial horizontal font-size proportionally to container width so Latin words keep clean side margins.
        const boxW = parentCap > 0 ? parentCap : el.clientWidth;
        if (isHeading && Number.isFinite(origFsPx) && boxW > 80) {
          const propCap = Math.max(22, Math.floor(boxW * 0.2 * 10) / 10);
          if (origFsPx > propCap) {
            el.style.fontSize = propCap + "px";
          }
        }
      }
      curStyle = getComputedStyle(el);
      elRect = el.getBoundingClientRect();
      if (!directText) {
        fittedMap.set(el, {
          base,
          adjusted: true,
          lastText: text,
          lastClientWidth: el.clientWidth,
          lastParentCap: parentCap,
          lastViewportH: window.innerHeight,
        });
        return;
      }
    }

    if (parentOverflows) {
      el.style.maxWidth = "100%";
    }
    if (curStyle.whiteSpace === "nowrap") {
      el.style.whiteSpace = "normal";
      el.style.overflowWrap = "break-word";
      el.style.textWrap = "balance";
    }
    const lsPx = parseFloat(curStyle.letterSpacing);
    const fsPx = parseFloat(curStyle.fontSize);
    if (Number.isFinite(lsPx) && Number.isFinite(fsPx) && lsPx > fsPx * 0.05) {
      el.style.letterSpacing = "0.02em";
    }

    const minPx = isHeading ? 14 : 11;
    // For headings or elements converted from vertical writing-mode, temporarily forbid breaking
    // inside words during horizontal scaling so scrollWidth exposes the widest whole word.
    if (isHeading || needsHorizontalFlip) {
      el.style.overflowWrap = "normal";
      el.style.wordBreak = "normal";
    }
    for (let step = 0; step < 3; step++) {
      const availW = parentCap > 0 ? Math.min(el.clientWidth || parentCap, parentCap) : el.clientWidth;
      if (availW <= 12 || el.scrollWidth <= availW + 2) break;
      const nowPx = parseFloat(getComputedStyle(el).fontSize);
      if (!Number.isFinite(nowPx) || nowPx <= minPx) break;
      const nextPx = Math.max(
        minPx,
        Math.floor(nowPx * (availW / el.scrollWidth) * 0.95 * 10) / 10,
      );
      if (nextPx >= nowPx - 0.2) break;
      el.style.fontSize = nextPx + "px";
    }
    if (isHeading || needsHorizontalFlip) {
      el.style.overflowWrap = "break-word";
      el.style.wordBreak = base.wordBreak;
    }

    // Vertical fit loop: re-check after horizontal wrapping/scaling so both initially-wrapped
    // overflows and newly-wrapped nowrap headings stay within bounded plaques / clear of CTAs.
    for (let step = 0; step < 5; step++) {
      const stepStyle = getComputedStyle(el);
      const curRect = el.getBoundingClientRect();
      const cap = computeVerticalCap(el, stepStyle, curRect, root);
      if (!Number.isFinite(cap)) break;
      const tr = directTextUnionRect(el);
      const curH = Math.max(
        el.scrollHeight,
        curRect.height,
        tr ? tr.bottom - curRect.top : 0,
      );
      if (curH <= cap + 2) break;
      const nowPx = parseFloat(stepStyle.fontSize);
      if (!Number.isFinite(nowPx) || nowPx <= minPx) break;
      const scale = Math.min(0.88, Math.max(0.55, Math.sqrt(cap / curH) * 0.96));
      const nextPx = Math.max(minPx, Math.floor(nowPx * scale * 10) / 10);
      if (nextPx >= nowPx - 0.2) break;
      el.style.fontSize = nextPx + "px";
    }

    const postAvailW =
      parentCap > 0 ? Math.min(el.clientWidth || parentCap, parentCap) : el.clientWidth;
    if (postAvailW > 12 && el.scrollWidth > postAvailW + 2) {
      el.style.overflowWrap = "anywhere";
      if (getComputedStyle(el).whiteSpace === "nowrap") {
        el.style.whiteSpace = "normal";
      }
    }

    fittedMap.set(el, {
      base,
      adjusted: true,
      lastText: text,
      lastClientWidth: el.clientWidth,
      lastParentCap: parentCap,
      lastViewportH: window.innerHeight,
    });
  };

  const runFit = () => {
    fitRaf = 0;
    if (isFitting) return;
    const roots = document.querySelectorAll("[data-hm-ui]");
    if (roots.length === 0) return;
    isFitting = true;
    try {
      for (const root of roots) {
        for (const el of root.querySelectorAll(FIT_SELECTOR)) {
          fitElement(el, root);
        }
      }
    } finally {
      isFitting = false;
    }
  };

  const scheduleFit = () => {
    if (isFitting || fitRaf) return;
    fitRaf = requestAnimationFrame(runFit);
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", scheduleFit, { once: true });
  } else {
    scheduleFit();
  }
  window.addEventListener("load", scheduleFit, { once: true });
  window.addEventListener("resize", scheduleFit);
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(scheduleFit, () => {});
  }
  if (typeof MutationObserver === "function" && document.documentElement) {
    const observer = new MutationObserver(scheduleFit);
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["hidden", "class", "data-phase"],
    });
  }
}

const warnedKeys = new Set();

export function t(key, params) {
  let text = typeof translated[key] === "string"
    ? translated[key]
    : typeof source[key] === "string" ? source[key] : null;
  if (text === null) {
    // Never show a raw key to players; the literal-key validator catches most of these at build time.
    if (!warnedKeys.has(key)) {
      warnedKeys.add(key);
      console.warn("[i18n] missing text for key: " + key);
    }
    text = "";
  }
  if (!params) return text;
  return text.replace(PLACEHOLDER, (match, name) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match);
}
