(() => {
  if (innerWidth > 0 || document.visibilityState !== "hidden" || window.__claude4arcEarly) return;

  const NativeObserver = window.IntersectionObserver;
  const nativeFrame = window.requestAnimationFrame.bind(window);
  const nativeCancel = window.cancelAnimationFrame.bind(window);
  const observers = new Set();
  const frames = new Map();
  let nextFrame = 1;
  let size = null;
  let timer = null;

  const margins = (text, box) => {
    const parts = String(text || "0px").trim().split(/\s+/);
    const [top, right = top, bottom = top, left = right] = parts;
    const value = (part, length) => (part.endsWith("%") ? (parseFloat(part) / 100) * length : parseFloat(part) || 0);
    return { top: value(top, box.height), right: value(right, box.width), bottom: value(bottom, box.height), left: value(left, box.width) };
  };

  const check = () => {
    const time = performance.now();
    for (const observer of observers) {
      const entries = [];
      const base = observer.root ? observer.root.getBoundingClientRect() : new DOMRectReadOnly(0, 0, size.width, size.height);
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
      if (!entries.length) continue;
      try {
        observer.callback.call(observer.facade, entries, observer.facade);
      } catch (error) {
        setTimeout(() => {
          throw error;
        });
      }
    }
  };

  const soon = () => {
    if (size) setTimeout(check, 0);
  };

  class IntersectionObserver {
    #state;
    constructor(callback, options = {}) {
      const threshold = options.threshold ?? 0;
      this.#state = {
        facade: this,
        callback,
        root: options.root ?? null,
        rootMargin: options.rootMargin ?? "0px",
        thresholds: (Array.isArray(threshold) ? threshold : [threshold]).slice().sort((a, b) => a - b),
        targets: new Map(),
        native: new NativeObserver((entries) => {
          if (!size) callback.call(this, entries, this);
        }, options),
      };
    }
    get root() {
      return this.#state.root;
    }
    get rootMargin() {
      return this.#state.rootMargin;
    }
    get thresholds() {
      return this.#state.thresholds;
    }
    observe(target) {
      const state = this.#state;
      if (!state.targets.has(target)) state.targets.set(target, null);
      state.native.observe(target);
      observers.add(state);
      soon();
    }
    unobserve(target) {
      const state = this.#state;
      state.targets.delete(target);
      state.native.unobserve(target);
      if (!state.targets.size) observers.delete(state);
    }
    disconnect() {
      const state = this.#state;
      state.targets.clear();
      state.native.disconnect();
      observers.delete(state);
    }
    takeRecords() {
      return size ? [] : this.#state.native.takeRecords();
    }
  }

  const runFrame = (id) => {
    const entry = frames.get(id);
    if (!entry) return;
    frames.delete(id);
    nativeCancel(entry.frame);
    clearTimeout(entry.timer);
    entry.callback(performance.now());
  };

  window.IntersectionObserver = IntersectionObserver;
  window.requestAnimationFrame = function requestAnimationFrame(callback) {
    const id = nextFrame++;
    const entry = { callback, frame: nativeFrame(() => runFrame(id)), timer: null };
    if (size) entry.timer = setTimeout(() => runFrame(id), 16);
    frames.set(id, entry);
    return id;
  };
  window.cancelAnimationFrame = function cancelAnimationFrame(id) {
    const entry = frames.get(id);
    if (!entry) return nativeCancel(id);
    frames.delete(id);
    nativeCancel(entry.frame);
    clearTimeout(entry.timer);
  };

  const closedRoots = new WeakMap();
  const nativeAttach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function attachShadow(init) {
    const root = nativeAttach.call(this, init);
    if (init?.mode === "closed") closedRoots.set(this, root);
    return root;
  };

  Object.defineProperty(window, "__claude4arcEarly", {
    configurable: true,
    value: {
      closedRoot: (host) => closedRoots.get(host) ?? null,
      virtual(width, height) {
        if (size) return;
        size = { width, height };
        for (const [id, entry] of frames) entry.timer = setTimeout(() => runFrame(id), 16);
        addEventListener("scroll", soon, { capture: true, passive: true });
        addEventListener("resize", soon);
        timer = setInterval(() => {
          if (observers.size) check();
        }, 250);
        soon();
      },
    },
  });
})();
