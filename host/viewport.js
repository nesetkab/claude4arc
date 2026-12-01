export function virtualViewport(width, height) {
  if (window.__claude4arcViewport) return window.__claude4arcViewport.size;
  if (innerWidth > 1 && innerHeight > 1) return null;
  const size = { width, height };
  const root = document.documentElement;
  const pin = () => {
    root.style.setProperty("width", `${width}px`, "important");
    root.style.setProperty("min-height", `${height}px`, "important");
  };
  pin();
  new MutationObserver(() => {
    if (root.style.getPropertyValue("width") !== `${width}px`) pin();
  }).observe(root, { attributes: true, attributeFilter: ["style"] });

  const define = (target, name, get) => {
    try {
      Object.defineProperty(target, name, { get, configurable: true });
    } catch {}
  };
  define(window, "innerWidth", () => width);
  define(window, "innerHeight", () => height);
  define(window, "outerWidth", () => width);
  define(window, "outerHeight", () => height);
  const clientWidth = Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth");
  const clientHeight = Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight");
  define(Element.prototype, "clientWidth", function () {
    return this === document.documentElement ? width : clientWidth.get.call(this);
  });
  define(Element.prototype, "clientHeight", function () {
    return this === document.documentElement ? height : clientHeight.get.call(this);
  });
  if (window.visualViewport) {
    define(window.visualViewport, "width", () => width);
    define(window.visualViewport, "height", () => height);
  }

  const scroller = () => document.scrollingElement ?? document.documentElement;
  const limit = (left, top) => {
    const root = scroller();
    return {
      left: Math.max(0, Math.min(left, root.scrollWidth - width)),
      top: Math.max(0, Math.min(top, root.scrollHeight - height)),
    };
  };
  const nativeScrollTo = window.scrollTo.bind(window);
  const target = (args, base) => {
    if (typeof args[0] === "object" && args[0] !== null) {
      return { left: args[0].left ?? base.left, top: args[0].top ?? base.top, behavior: args[0].behavior };
    }
    return { left: Number(args[0]) || 0, top: Number(args[1]) || 0 };
  };
  const moveTo = (left, top) => {
    const next = limit(left, top);
    nativeScrollTo({ left: next.left, top: next.top, behavior: "instant" });
  };
  window.scrollTo = window.scroll = function scrollTo(...args) {
    const next = target(args, { left: scrollX, top: scrollY });
    moveTo(next.left, next.top);
  };
  window.scrollBy = function scrollBy(...args) {
    const delta = target(args, { left: 0, top: 0 });
    moveTo(scrollX + delta.left, scrollY + delta.top);
  };

  const reveal = (element, block = "nearest", inline = "nearest") => {
    const box = element.getBoundingClientRect();
    const place = (start, size, span, mode) => {
      if (mode === "start") return start;
      if (mode === "end") return start + size - span;
      if (mode === "center") return start + size / 2 - span / 2;
      if (start >= 0 && start + size <= span) return 0;
      return start < 0 || size > span ? start : start + size - span;
    };
    moveTo(scrollX + place(box.left, box.width, width, inline), scrollY + place(box.top, box.height, height, block));
  };

  const nativeIntoView = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = function scrollIntoView(options) {
    const left = scrollX;
    const top = scrollY;
    nativeIntoView.call(this, options);
    nativeScrollTo({ left, top, behavior: "instant" });
    const settings = typeof options === "object" && options !== null ? options : { block: options === false ? "end" : "start" };
    reveal(this, settings.block ?? "start", settings.inline ?? "nearest");
  };

  const nativeIfNeeded = Element.prototype.scrollIntoViewIfNeeded;
  if (nativeIfNeeded) {
    Element.prototype.scrollIntoViewIfNeeded = function scrollIntoViewIfNeeded(center = true) {
      reveal(this, center ? "center" : "nearest", center ? "center" : "nearest");
    };
  }

  for (const proto of [HTMLElement.prototype, SVGElement.prototype]) {
    const nativeFocus = proto.focus;
    proto.focus = function focus(options) {
      const left = scrollX;
      const top = scrollY;
      nativeFocus.call(this, { ...(options ?? {}), preventScroll: true });
      nativeScrollTo({ left, top, behavior: "instant" });
      if (!options?.preventScroll && this.isConnected) reveal(this);
    };
  }

  const topElement = (view) => {
    let element = null;
    try {
      for (let current = view; current && current !== window; current = current.parent) element = current.frameElement;
    } catch {
      return null;
    }
    return element;
  };

  const patchFrame = (view) => {
    try {
      if (!view || view === window || view.__claude4arcFramePatched) return;
      Object.defineProperty(view, "__claude4arcFramePatched", { value: true });
      const keep = (method) =>
        function (...args) {
          const left = scrollX;
          const top = scrollY;
          const result = method.apply(this, args);
          nativeScrollTo({ left, top, behavior: "instant" });
          const owner = topElement(view);
          if (owner && !args[0]?.preventScroll) reveal(owner);
          return result;
        };
      view.Element.prototype.scrollIntoView = keep(view.Element.prototype.scrollIntoView);
      for (const proto of [view.HTMLElement.prototype, view.SVGElement.prototype]) proto.focus = keep(proto.focus);
    } catch {}
  };

  const patchFrames = (root = document) => {
    for (const frame of root.querySelectorAll("iframe, frame")) {
      let inner = null;
      try {
        inner = frame.contentDocument;
      } catch {}
      if (!inner) continue;
      patchFrame(frame.contentWindow);
      patchFrames(inner);
    }
  };

  const stackOf = (element) => {
    let z = 0;
    let fixed = false;
    for (let node = element; node && node.nodeType === 1; node = node.assignedSlot ?? node.parentElement ?? node.getRootNode?.().host) {
      const style = getComputedStyle(node);
      if (style.position === "fixed" || style.position === "sticky") fixed = true;
      if (style.position !== "static" && style.zIndex !== "auto") z = Math.max(z, Number(style.zIndex) || 0);
    }
    return z * 2 + (fixed ? 1 : 0);
  };

  const visible = (element) => {
    const style = getComputedStyle(element);
    return style.visibility !== "hidden" && style.pointerEvents !== "none" && style.display !== "contents";
  };

  const manual = (scope, x, y) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return [];
    const found = [];
    let order = 0;
    const visit = (parent) => {
      for (const element of parent.children) {
        order++;
        const box = element.getBoundingClientRect();
        const inside = box.width > 0 && box.height > 0 && x >= box.left && x < box.right && y >= box.top && y < box.bottom;
        if (inside && visible(element)) found.push({ element, order, depth: found.length });
        const shadow = element.shadowRoot ?? window.__claude4arcEarly?.closedRoot?.(element);
        if (shadow && inside) visit(shadow);
        visit(element);
      }
    };
    visit(scope);
    for (const entry of found) entry.stack = stackOf(entry.element);
    found.sort((a, b) => b.stack - a.stack || b.order - a.order);
    const seen = new Set();
    const out = [];
    for (const { element } of found) {
      let node = element;
      while (node.getRootNode() !== scope && node.getRootNode().host) node = node.getRootNode().host;
      if (node.getRootNode() !== scope || seen.has(node)) continue;
      seen.add(node);
      out.push(node);
    }
    return out;
  };

  for (const proto of [Document.prototype, ShadowRoot.prototype]) {
    const single = proto.elementFromPoint;
    const many = proto.elementsFromPoint;
    proto.elementFromPoint = function elementFromPoint(x, y) {
      return single.call(this, x, y) ?? manual(this, x, y)[0] ?? null;
    };
    proto.elementsFromPoint = function elementsFromPoint(x, y) {
      const native = many.call(this, x, y);
      return native.length ? native : manual(this, x, y);
    };
  }

  if (window.__claude4arcEarly) window.__claude4arcEarly.virtual(width, height);
  else {
    const nativeFrame = window.requestAnimationFrame.bind(window);
    const nativeCancel = window.cancelAnimationFrame.bind(window);
    const frames = new Map();
    let nextFrame = 1;
    window.requestAnimationFrame = function requestAnimationFrame(callback) {
      const id = nextFrame++;
      const fire = () => {
        const entry = frames.get(id);
        if (!entry) return;
        frames.delete(id);
        nativeCancel(entry.frame);
        clearTimeout(entry.timer);
        callback(performance.now());
      };
      frames.set(id, { frame: nativeFrame(fire), timer: setTimeout(fire, 16) });
      return id;
    };
    window.cancelAnimationFrame = function cancelAnimationFrame(id) {
      const entry = frames.get(id);
      if (!entry) return;
      frames.delete(id);
      nativeCancel(entry.frame);
      clearTimeout(entry.timer);
    };

    const observers = new Set();
    let checking = null;
    const margins = (text, box) => {
      const parts = String(text || "0px").trim().split(/\s+/);
      const [top, right = top, bottom = top, left = right] = parts;
      const value = (part, length) => (part.endsWith("%") ? (parseFloat(part) / 100) * length : parseFloat(part) || 0);
      return { top: value(top, box.height), right: value(right, box.width), bottom: value(bottom, box.height), left: value(left, box.width) };
    };
    const check = () => {
      checking = null;
      const time = performance.now();
      for (const observer of observers) {
        const entries = [];
        const base = observer.root ? observer.root.getBoundingClientRect() : new DOMRectReadOnly(0, 0, width, height);
        const grow = margins(observer.rootMargin, base);
        const bounds = new DOMRectReadOnly(base.left - grow.left, base.top - grow.top, base.width + grow.left + grow.right, base.height + grow.top + grow.bottom);
        for (const [target, previous] of observer.targets) {
          const box = target.getBoundingClientRect();
          const left = Math.max(box.left, bounds.left);
          const top = Math.max(box.top, bounds.top);
          const right = Math.min(box.right, bounds.right);
          const bottom = Math.min(box.bottom, bounds.bottom);
          const meets = target.isConnected && right >= left && bottom >= top && (box.width > 0 || box.height > 0 || (box.left >= bounds.left && box.top >= bounds.top));
          const area = box.width * box.height;
          const ratio = meets ? (area > 0 ? ((right - left) * (bottom - top)) / area : 1) : 0;
          const level = observer.thresholds.filter((threshold) => (threshold === 0 ? meets : ratio >= threshold)).length;
          const state = `${meets}:${level}`;
          if (state === previous) continue;
          observer.targets.set(target, state);
          entries.push({
            target,
            time,
            rootBounds: bounds,
            boundingClientRect: box,
            intersectionRect: meets ? new DOMRectReadOnly(left, top, right - left, bottom - top) : new DOMRectReadOnly(0, 0, 0, 0),
            intersectionRatio: ratio,
            isIntersecting: meets,
          });
        }
        if (entries.length) {
          try {
            observer.callback.call(observer, entries, observer);
          } catch (error) {
            setTimeout(() => {
              throw error;
            });
          }
        }
      }
    };
    const soon = () => {
      checking ??= setTimeout(check, 0);
    };
    class IntersectionObserver {
      constructor(callback, options = {}) {
        this.callback = callback;
        this.root = options.root ?? null;
        this.rootMargin = options.rootMargin ?? "0px";
        const threshold = options.threshold ?? 0;
        this.thresholds = (Array.isArray(threshold) ? threshold : [threshold]).slice().sort((a, b) => a - b);
        this.targets = new Map();
      }
      observe(target) {
        if (!this.targets.has(target)) this.targets.set(target, null);
        observers.add(this);
        soon();
      }
      unobserve(target) {
        this.targets.delete(target);
        if (!this.targets.size) observers.delete(this);
      }
      disconnect() {
        this.targets.clear();
        observers.delete(this);
      }
      takeRecords() {
        return [];
      }
    }
    window.IntersectionObserver = IntersectionObserver;
    addEventListener("scroll", soon, { capture: true, passive: true });
    addEventListener("resize", soon);
    setInterval(() => {
      if (observers.size) check();
    }, 250);
  }

  for (const image of document.querySelectorAll("img[loading=lazy], iframe[loading=lazy]")) image.loading = "eager";

  const probe = document.createElement("iframe");
  probe.setAttribute("aria-hidden", "true");
  probe.setAttribute("data-claude4arc-probe", "");
  probe.tabIndex = -1;
  probe.style.cssText = `position:fixed!important;left:-${width + 100}px!important;top:0!important;width:${width}px!important;height:${height}px!important;border:0!important;visibility:hidden!important;pointer-events:none!important`;
  (document.body ?? root).appendChild(probe);
  const probeView = () => probe.contentWindow;
  const verdicts = new Map();
  const matches = (query) => {
    if (!verdicts.has(query)) {
      let result = null;
      try {
        result = probeView()?.matchMedia(query).matches ?? null;
      } catch {}
      if (result !== null) verdicts.set(query, result);
      return result;
    }
    return verdicts.get(query);
  };

  const nativeMatchMedia = window.matchMedia.bind(window);
  window.matchMedia = function matchMedia(query) {
    const list = nativeMatchMedia(query);
    const verdict = /(width|height|aspect-ratio|orientation)/i.test(query) ? matches(query) : null;
    if (verdict === null) return list;
    define(list, "matches", () => verdict);
    return list;
  };

  const units = /(-?\d*\.?\d+)(dvh|svh|lvh|vh|dvw|svw|lvw|vw|vmin|vmax)\b/g;
  const toPixels = (value) =>
    value.replace(units, (whole, amount, unit) => {
      const base = unit.endsWith("h") ? height : unit.endsWith("w") ? width : unit === "vmin" ? Math.min(width, height) : Math.max(width, height);
      return `${(Number(amount) * base) / 100}px`;
    });

  const done = new WeakSet();
  const generated = new WeakSet();
  const FIXED = "[data-claude4arc-fixed]";
  const HOVER = "[data-claude4arc-hover]";
  const BOXES = [
    ["top", height, false],
    ["left", width, false],
    ["bottom", height, true],
    ["right", width, true],
    ["width", width, false],
    ["height", height, false],
    ["min-width", width, false],
    ["max-width", width, false],
    ["min-height", height, false],
    ["max-height", height, false],
  ];

  const pinned = (style) => {
    const out = [];
    for (const [name, base, flip] of BOXES) {
      const value = style.getPropertyValue(name);
      if (!value || /^(auto|none|initial|inherit|unset|revert|fit-content|max-content|min-content)/.test(value)) continue;
      let next = value.replace(/(-?\d*\.?\d+)%/g, (whole, amount) => `${(Number(amount) * base) / 100}px`);
      if (next === "0") next = "0px";
      if (flip) next = `calc(${next} - ${base}px)`;
      if (next !== value) out.push([name, next, style.getPropertyPriority(name)]);
    }
    return out;
  };

  const insertAfter = (rule, text) => {
    const parent = rule.parentRule ?? rule.parentStyleSheet;
    const index = [...parent.cssRules].indexOf(rule);
    if (index < 0) return;
    try {
      const at = parent.insertRule(text, index + 1);
      generated.add(parent.cssRules[at]);
    } catch {}
  };

  const rewrite = (rules) => {
    for (const rule of [...rules]) {
      if (generated.has(rule)) continue;
      if (typeof CSSMediaRule === "function" && rule instanceof CSSMediaRule) {
        const query = rule.media.mediaText;
        if (/(width|height|aspect-ratio|orientation)/i.test(query) && !/^(all|not all)$/.test(query)) {
          const verdict = matches(query);
          if (verdict !== null) rule.media.mediaText = verdict ? "all" : "not all";
        }
      }
      if (rule.style) {
        for (let index = 0; index < rule.style.length; index++) {
          const name = rule.style[index];
          const value = rule.style.getPropertyValue(name);
          if (units.test(value)) {
            units.lastIndex = 0;
            rule.style.setProperty(name, toPixels(value), rule.style.getPropertyPriority(name));
          }
          units.lastIndex = 0;
        }
      }
      if (rule.selectorText && !rule.selectorText.includes("::")) {
        const changes = pinned(rule.style);
        if (changes.length) {
          const body = changes.map(([name, value, priority]) => `${name}: ${value}${priority ? " !important" : ""}`).join("; ");
          insertAfter(rule, `:is(${rule.selectorText}):where(${FIXED}) { ${body} }`);
        }
      }
      if (rule.selectorText?.includes(":hover") && rule.style.cssText) {
        insertAfter(rule, `${rule.selectorText.replace(/:hover\b/g, HOVER)} { ${rule.style.cssText} }`);
      }
      if (rule.cssRules) rewrite(rule.cssRules);
      if (rule.styleSheet) fixSheet(rule.styleSheet);
    }
  };

  const onRoot = (element) => {
    if (element.offsetParent !== document.body) return false;
    for (let node = element.parentElement ?? element.getRootNode().host; node && node !== document.documentElement; node = node.parentElement ?? node.getRootNode().host) {
      const style = getComputedStyle(node);
      if (style.position !== "static" || style.transform !== "none" || style.filter !== "none" || style.perspective !== "none" || /paint|layout|strict|content/.test(style.contain)) return false;
    }
    return true;
  };

  const shadowRoots = () => {
    const roots = [document];
    for (let index = 0; index < roots.length; index++) {
      for (const element of roots[index].querySelectorAll("*")) {
        const shadow = element.shadowRoot ?? window.__claude4arcEarly?.closedRoot?.(element);
        if (shadow) roots.push(shadow);
      }
    }
    return roots;
  };

  const tagOne = (element) => {
    if (element === probe || !element.isConnected) return;
    const position = getComputedStyle(element).position;
    const fixed = position === "fixed" || (position === "absolute" && onRoot(element));
    if (fixed !== element.hasAttribute("data-claude4arc-fixed")) {
      if (fixed) element.setAttribute("data-claude4arc-fixed", "");
      else element.removeAttribute("data-claude4arc-fixed");
    }
    if (fixed && element.style.length && element.getAttribute("data-claude4arc-inline") !== element.style.cssText) {
      for (const [name, value, priority] of pinned(element.style)) element.style.setProperty(name, value, priority);
      element.setAttribute("data-claude4arc-inline", element.style.cssText);
    }
  };

  const subtree = (element) => {
    const list = [element];
    for (let index = 0; index < list.length; index++) {
      const node = list[index];
      const shadow = node.shadowRoot ?? window.__claude4arcEarly?.closedRoot?.(node);
      if (shadow) {
        watch(shadow);
        for (const sheet of [...(shadow.styleSheets ?? []), ...(shadow.adoptedStyleSheets ?? [])]) fixSheet(sheet);
        list.push(...shadow.children);
      }
      list.push(...node.children);
    }
    return list;
  };

  let tagged = 0;
  const tagFixed = () => {
    if (Date.now() - tagged < 1500) return;
    tagged = Date.now();
    for (const root of shadowRoots()) for (const element of root.querySelectorAll(root === document ? "body *" : "*")) tagOne(element);
  };

  const fixSheet = (sheet) => {
    if (!sheet || done.has(sheet)) return;
    let rules;
    try {
      rules = sheet.cssRules;
    } catch {
      return;
    }
    done.add(sheet);
    const owner = sheet.ownerNode;
    if (owner?.media && /(width|height|aspect-ratio|orientation)/i.test(owner.media)) {
      const verdict = matches(owner.media);
      if (verdict !== null) owner.media = verdict ? "all" : "not all";
    }
    try {
      rewrite(rules);
    } catch {}
  };

  let watch = () => {};

  const fixAll = () => {
    for (const root of shadowRoots()) {
      watch(root);
      for (const sheet of [...(root.styleSheets ?? []), ...(root.adoptedStyleSheets ?? [])]) fixSheet(sheet);
    }
    tagFixed();
    patchFrames();
  };

  let queued = false;
  const queue = () => {
    if (queued) return;
    queued = true;
    setTimeout(() => {
      queued = false;
      fixAll();
    }, 50);
  };
  const changed = new Map();
  let settling = false;
  const settle = () => {
    if (settling) return;
    settling = true;
    setTimeout(() => {
      settling = false;
      for (const sheet of document.styleSheets) fixSheet(sheet);
      const batch = [...changed];
      changed.clear();
      for (const [element, deep] of batch) for (const node of deep ? subtree(element) : [element]) tagOne(node);
    }, 50);
  };
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === "attributes") {
        if (record.attributeName?.startsWith("data-claude4arc") || record.target.nodeType !== 1) continue;
        const deep = record.attributeName !== "style";
        changed.set(record.target, changed.get(record.target) || deep);
      } else {
        for (const node of record.addedNodes) if (node.nodeType === 1) changed.set(node, true);
        if (record.target.nodeType === 1 && /^(STYLE|LINK)$/.test(record.target.tagName)) changed.set(record.target, false);
      }
    }
    if (changed.size) settle();
  });
  const watched = new WeakSet();
  watch = (root) => {
    if (watched.has(root)) return;
    watched.add(root);
    observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style", "open"] });
  };
  probe.addEventListener("load", queue);
  fixAll();
  addEventListener("load", queue);
  document.addEventListener("load", queue, true);

  Object.defineProperty(window, "__claude4arcViewport", { value: { size, refresh: fixAll }, configurable: true });
  dispatchEvent(new Event("resize"));
  return size;
}
