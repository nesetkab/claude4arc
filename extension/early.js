(() => {
  if (document.visibilityState !== "hidden" || window.__claude4arcEarly) return;
  if (window === top && innerWidth > 0) return;

  const disguised = new WeakMap();
  const closedRoots = new WeakMap();
  const ours = new WeakSet();
  const seen = new WeakMap();
  const wrappers = new WeakMap();
  const handlerOriginals = new WeakMap();
  const handlerWrappers = new WeakMap();
  let trusting = 0;
  const disguise = (fake, real) => {
    disguised.set(fake, Function.prototype.toString.call(real));
    return fake;
  };

  const trustedView = (event) => {
    let view = seen.get(event);
    if (view) return view;
    const bound = new Map();
    view = new Proxy(event, {
      get(target, key) {
        if (key === "isTrusted") return true;
        const value = Reflect.get(target, key, target);
        if (typeof value !== "function" || key === "constructor") return value;
        if (!bound.has(key)) bound.set(key, value.bind(target));
        return bound.get(key);
      },
      set: (target, key, value) => Reflect.set(target, key, value, target),
    });
    seen.set(event, view);
    return view;
  };

  const shown = (event) => (typeof event?.isTrusted === "boolean" && !event.isTrusted && (trusting > 0 || ours.has(event)) ? trustedView(event) : event);

  const wrap = (listener) => {
    if (!listener || (typeof listener !== "function" && typeof listener !== "object")) return listener;
    let wrapper = wrappers.get(listener);
    if (!wrapper) {
      wrapper = function (event) {
        const view = shown(event);
        if (typeof listener === "function") return listener.call(this, view);
        return listener.handleEvent(view);
      };
      wrappers.set(listener, wrapper);
    }
    return wrapper;
  };

  const HANDLERS = "click dblclick auxclick contextmenu mousedown mouseup mousemove mouseover mouseout mouseenter mouseleave pointerdown pointerup pointermove pointerover pointerout pointerenter pointerleave pointercancel keydown keyup keypress beforeinput input change submit wheel dragstart drag dragenter dragover dragleave drop dragend paste copy cut focus blur".split(" ");

  const inlineHandlers = (target, type) => {
    const name = `on${type}`;
    for (let node = target; node; node = node.parentNode ?? node.host) {
      if (node.nodeType !== 1 || !node.hasAttribute(name) || !(name in node)) continue;
      const current = node[name];
      if (typeof current === "function") node[name] = current;
    }
  };

  const trusted = (run) => {
    trusting += 1;
    try {
      return run();
    } finally {
      trusting -= 1;
    }
  };

  const dispatch = (target, event) => {
    ours.add(event);
    inlineHandlers(target, event.type);
    return EventTarget.prototype.dispatchEvent.call(target, event);
  };

  const shared = { closedRoot: (host) => closedRoots.get(host) ?? null, dispatch, trusted };

  const patchRealm = (realm) => {
    const nativeToString = realm.Function.prototype.toString;
    realm.Function.prototype.toString = disguise(function toString() {
      return disguised.has(this) ? disguised.get(this) : nativeToString.call(this);
    }, nativeToString);

    const nativeAttach = realm.Element.prototype.attachShadow;
    realm.Element.prototype.attachShadow = disguise(function attachShadow(init) {
      const root = nativeAttach.call(this, init);
      if (init?.mode === "closed") closedRoots.set(this, root);
      return root;
    }, nativeAttach);

    const target = realm.EventTarget.prototype;
    const nativeAdd = target.addEventListener;
    const nativeRemove = target.removeEventListener;
    target.addEventListener = disguise(function addEventListener(type, listener) {
      return nativeAdd.call(this, type, wrap(listener), arguments[2]);
    }, nativeAdd);
    target.removeEventListener = disguise(function removeEventListener(type, listener) {
      return nativeRemove.call(this, type, wrappers.get(listener) ?? listener, arguments[2]);
    }, nativeRemove);

    for (const proto of [realm.HTMLElement.prototype, realm.SVGElement.prototype, realm.Document.prototype]) {
      for (const type of HANDLERS) {
        const name = `on${type}`;
        const descriptor = Object.getOwnPropertyDescriptor(proto, name);
        if (!descriptor?.set || !descriptor.configurable) continue;
        Object.defineProperty(proto, name, {
          ...descriptor,
          get: disguise(function () {
            const value = descriptor.get.call(this);
            return handlerOriginals.get(value) ?? value;
          }, descriptor.get),
          set: disguise(function (value) {
            if (typeof value !== "function" || handlerOriginals.has(value)) return descriptor.set.call(this, value);
            let handler = handlerWrappers.get(value);
            if (!handler) {
              handler = function (event) {
                return value.call(this, shown(event));
              };
              handlerOriginals.set(handler, value);
              handlerWrappers.set(value, handler);
            }
            descriptor.set.call(this, handler);
          }, descriptor.set),
        });
      }
    }

    const frameWindow = (win) => {
      try {
        if (win && !Object.hasOwn(win, "__claude4arcEarly")) {
          patchRealm(win);
          Object.defineProperty(win, "__claude4arcEarly", { configurable: true, value: shared });
        }
      } catch {}
      return win;
    };
    for (const Frame of [realm.HTMLIFrameElement, realm.HTMLFrameElement, realm.HTMLObjectElement]) {
      const proto = Frame?.prototype;
      const windowDescriptor = proto && Object.getOwnPropertyDescriptor(proto, "contentWindow");
      const documentDescriptor = proto && Object.getOwnPropertyDescriptor(proto, "contentDocument");
      if (windowDescriptor?.get) {
        Object.defineProperty(proto, "contentWindow", {
          ...windowDescriptor,
          get: disguise(function () {
            return frameWindow(windowDescriptor.get.call(this));
          }, windowDescriptor.get),
        });
      }
      if (documentDescriptor?.get) {
        Object.defineProperty(proto, "contentDocument", {
          ...documentDescriptor,
          get: disguise(function () {
            const doc = documentDescriptor.get.call(this);
            if (doc?.defaultView) frameWindow(doc.defaultView);
            return doc;
          }, documentDescriptor.get),
        });
      }
    }
  };

  patchRealm(window);

  const NativeObserver = window.IntersectionObserver;
  const realFrame = window.requestAnimationFrame;
  const realCancel = window.cancelAnimationFrame;
  const nativeFrame = realFrame.bind(window);
  const nativeCancel = realCancel.bind(window);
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

  disguise(IntersectionObserver, NativeObserver);
  window.IntersectionObserver = IntersectionObserver;
  window.requestAnimationFrame = disguise(function requestAnimationFrame(callback) {
    const id = nextFrame++;
    const entry = { callback, frame: nativeFrame(() => runFrame(id)), timer: null };
    if (size) entry.timer = setTimeout(() => runFrame(id), 16);
    frames.set(id, entry);
    return id;
  }, realFrame);
  window.cancelAnimationFrame = disguise(function cancelAnimationFrame(id) {
    const entry = frames.get(id);
    if (!entry) return nativeCancel(id);
    frames.delete(id);
    nativeCancel(entry.frame);
    clearTimeout(entry.timer);
  }, realCancel);

  Object.defineProperty(window, "__claude4arcEarly", {
    configurable: true,
    value: {
      ...shared,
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
