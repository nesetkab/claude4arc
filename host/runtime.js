export function pageRuntime() {
  const objects = new Map();
  const groups = new Map();
  let nextObject = 1;
  const pointer = { hover: null, down: null, downAt: null, drag: null, clicks: 0 };

  const remember = (value, group) => {
    const id = `claude4arc:${nextObject++}`;
    objects.set(id, value);
    if (group) {
      if (!groups.has(group)) groups.set(group, new Set());
      groups.get(group).add(id);
    }
    return id;
  };

  const plain = (value, seen = new WeakSet(), depth = 0) => {
    if (value === null || typeof value !== "object") return typeof value === "function" || typeof value === "symbol" ? undefined : value;
    if (seen.has(value) || depth > 60) return undefined;
    if (typeof Node === "function" && value instanceof Node) return {};
    if (typeof Window === "function" && value instanceof Window) return {};
    if (value instanceof Date) return value.toJSON();
    if (typeof value.toJSON === "function") return plain(value.toJSON(), seen, depth + 1);
    seen.add(value);
    if (Array.isArray(value)) return value.map((item) => (item === undefined ? null : plain(item, seen, depth + 1) ?? null));
    const out = {};
    for (const key of Object.keys(value)) {
      const item = plain(value[key], seen, depth + 1);
      if (item !== undefined) out[key] = item;
    }
    return out;
  };

  const typeOf = (value) => (value === null ? "object" : typeof value);

  const describe = (value) => {
    if (typeof Element === "function" && value instanceof Element) return value.tagName.toLowerCase();
    if (Array.isArray(value)) return `Array(${value.length})`;
    return value?.constructor?.name ?? typeof value;
  };

  const remote = (value, byValue, group) => {
    if (byValue || value === null || (typeof value !== "object" && typeof value !== "function")) {
      const type = typeOf(value);
      if (type === "undefined") return { type };
      if (type === "number" && !Number.isFinite(value)) return { type, unserializableValue: String(value), description: String(value) };
      return { type, value: plain(value) };
    }
    const subtype = typeof Node === "function" && value instanceof Node ? "node" : Array.isArray(value) ? "array" : undefined;
    return { type: typeof value, subtype, className: describe(value), description: describe(value), objectId: remember(value, group) };
  };

  const applied = new WeakSet();

  const catchUp = () => {
    if (document.visibilityState !== "hidden" || typeof document.getAnimations !== "function") return;
    try {
      window.__claude4arcViewport?.refresh?.();
    } catch {}
    const roots = [document];
    for (let index = 0; index < roots.length; index++) {
      for (const element of roots[index].querySelectorAll("*")) {
        const shadow = element.shadowRoot ?? window.__claude4arcEarly?.closedRoot?.(element);
        if (shadow) roots.push(shadow);
      }
    }
    const animations = new Set(roots.flatMap((root) => root.getAnimations?.() ?? []));
    for (const animation of animations) {
      if (animation.playState === "finished" && !applied.has(animation)) {
        applied.add(animation);
        try {
          animation.effect?.updateTiming?.({});
        } catch {}
      }
      if (animation.playState !== "running" || (animation.timeline && animation.timeline !== document.timeline)) continue;
      const end = animation.effect?.getComputedTiming?.().endTime;
      if (typeof end !== "number" || !Number.isFinite(end)) continue;
      try {
        animation.finish();
        animation.effect?.updateTiming?.({});
      } catch {
        continue;
      }
      applied.add(animation);
      finished(animation, end / 1000);
    }
  };

  const finished = (animation, elapsedTime) => {
    const target = animation.effect?.target;
    const pseudoElement = animation.effect?.pseudoElement ?? "";
    const view = target?.ownerDocument?.defaultView ?? window;
    try {
      if (typeof view.CSSAnimation === "function" && animation instanceof view.CSSAnimation) {
        if (target) send(target, new view.AnimationEvent("animationend", { bubbles: true, animationName: animation.animationName, elapsedTime, pseudoElement }));
      } else if (typeof view.CSSTransition === "function" && animation instanceof view.CSSTransition) {
        if (target) send(target, new view.TransitionEvent("transitionend", { bubbles: true, propertyName: animation.transitionProperty, elapsedTime, pseudoElement }));
      } else {
        send(animation, new view.AnimationPlaybackEvent("finish", { currentTime: animation.currentTime, timelineTime: document.timeline?.currentTime ?? null }));
      }
    } catch {}
  };

  const fail = (error) => {
    const description = error instanceof Error ? `${error.name}: ${error.message}` : `Uncaught ${String(error)}`;
    return { exceptionDetails: { text: "Uncaught", exception: { type: "object", description, value: error instanceof Error ? undefined : plain(error) } } };
  };

  const deepActive = () => {
    let doc = document;
    let element = doc.activeElement;
    for (;;) {
      if (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
      else if ((element?.tagName === "IFRAME" || element?.tagName === "FRAME") && sameOrigin(element)) {
        doc = element.contentDocument;
        element = doc.activeElement;
      } else break;
    }
    return element && element !== doc.body ? element : doc.body ?? doc.documentElement;
  };

  const sameOrigin = (frame) => {
    try {
      return Boolean(frame.contentDocument);
    } catch {
      return false;
    }
  };

  const hit = (x, y) => {
    let view = window;
    let root = document;
    let element = root.elementFromPoint(x, y);
    for (let guard = 0; element && guard < 30; guard++) {
      const shadow = element.shadowRoot ?? window.__claude4arcEarly?.closedRoot?.(element);
      if (shadow) {
        const inner = shadow.elementFromPoint(x, y);
        if (inner && inner !== element) {
          element = inner;
          continue;
        }
      }
      if ((element.tagName === "IFRAME" || element.tagName === "FRAME") && sameOrigin(element)) {
        const box = element.getBoundingClientRect();
        x -= box.left + element.clientLeft;
        y -= box.top + element.clientTop;
        view = element.contentWindow;
        root = element.contentDocument;
        const inner = root.elementFromPoint(x, y);
        if (!inner) break;
        element = inner;
        continue;
      }
      break;
    }
    return { element: element ?? document.documentElement, view, x, y };
  };

  const modifierFlags = (mask = 0) => ({ altKey: Boolean(mask & 1), ctrlKey: Boolean(mask & 2), metaKey: Boolean(mask & 4), shiftKey: Boolean(mask & 8) });
  const BUTTONS = { left: 0, middle: 1, right: 2, back: 3, forward: 4, none: 0 };

  const mouseInit = (spot, params, extra = {}) => ({
    bubbles: true,
    cancelable: true,
    composed: true,
    view: spot.view,
    clientX: spot.x,
    clientY: spot.y,
    screenX: spot.x,
    screenY: spot.y,
    button: BUTTONS[params.button] ?? 0,
    buttons: params.buttons ?? 0,
    detail: params.clickCount ?? 0,
    ...modifierFlags(params.modifiers),
    ...extra,
  });

  const earlyOf = (target) => (target?.defaultView ?? target?.ownerDocument?.defaultView ?? window).__claude4arcEarly;

  const send = (target, event) => {
    const early = earlyOf(target);
    return early?.dispatch ? early.dispatch(target, event) : target.dispatchEvent(event);
  };

  const trusted = (target, run) => {
    const early = earlyOf(target);
    return early?.trusted ? early.trusted(run) : run();
  };

  const fire = (target, Type, type, init) => {
    const view = target.ownerDocument?.defaultView ?? window;
    const Ctor = view[Type] ?? window[Type] ?? view.Event;
    return send(target, new Ctor(type, init));
  };

  const firePointer = (target, type, spot, params, extra = {}) => {
    const init = mouseInit(spot, params, { pointerId: 1, pointerType: "mouse", isPrimary: true, width: 1, height: 1, pressure: params.buttons ? 0.5 : 0, ...extra });
    return fire(target, typeof PointerEvent === "function" ? "PointerEvent" : "MouseEvent", type, init);
  };

  const ancestors = (element) => {
    const list = [];
    for (let node = element; node; node = node.parentNode ?? node.host) if (node.nodeType === 1) list.push(node);
    return list;
  };

  const commonAncestor = (a, b) => {
    if (!a || !b) return b ?? a;
    const mine = new Set(ancestors(a));
    return ancestors(b).find((node) => mine.has(node)) ?? b;
  };

  const FOCUSABLE = "a[href], area[href], button, input, select, textarea, iframe, summary, [tabindex], [contenteditable]:not([contenteditable=false])";

  const focusTarget = (element) => {
    for (let node = element; node; node = node.parentElement ?? node.getRootNode?.().host) {
      if (node.nodeType !== 1) continue;
      if (node.matches?.(FOCUSABLE) && !node.disabled) return node;
      if (node.isContentEditable) return node;
    }
    return null;
  };

  const isTextField = (element) =>
    element?.tagName === "TEXTAREA" ||
    (element?.tagName === "INPUT" && /^(text|search|url|tel|email|password|number|)$/i.test(element.getAttribute("type") ?? ""));

  const placeCaret = (element, spot) => {
    const doc = element.ownerDocument;
    if (element.isContentEditable && doc.caretRangeFromPoint) {
      const range = doc.caretRangeFromPoint(spot.x, spot.y);
      if (range) {
        const selection = doc.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      }
    } else if (isTextField(element) && element.type !== "email" && element.type !== "number") {
      try {
        element.setSelectionRange(element.value.length, element.value.length);
      } catch {}
    }
  };

  const draggableOf = (element) => {
    const marked = element?.closest?.("[draggable]");
    if (marked) return marked.getAttribute("draggable") === "true" ? marked : null;
    return element?.closest?.("a[href], img") ?? null;
  };

  const dragEvent = (target, type, spot, params, dataTransfer) => {
    const init = { ...mouseInit(spot, params), dataTransfer };
    const view = target.ownerDocument?.defaultView ?? window;
    const Ctor = view.DragEvent ?? DragEvent;
    let event;
    try {
      event = new Ctor(type, init);
    } catch {
      event = new view.MouseEvent(type, init);
      Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
    }
    return send(target, event);
  };

  const hoverTo = (spot, params) => {
    const next = spot.element;
    const previous = pointer.hover?.isConnected ? pointer.hover : null;
    if (next === previous) return;
    if (previous) {
      firePointer(previous, "pointerout", spot, params, { relatedTarget: next });
      fire(previous, "MouseEvent", "mouseout", mouseInit(spot, params, { relatedTarget: next }));
      const keep = new Set(ancestors(next));
      for (const node of ancestors(previous)) {
        if (keep.has(node)) break;
        firePointer(node, "pointerleave", spot, params, { bubbles: false, relatedTarget: next });
        fire(node, "MouseEvent", "mouseleave", mouseInit(spot, params, { bubbles: false, relatedTarget: next }));
      }
    }
    firePointer(next, "pointerover", spot, params, { relatedTarget: previous });
    fire(next, "MouseEvent", "mouseover", mouseInit(spot, params, { relatedTarget: previous }));
    const had = new Set(previous ? ancestors(previous) : []);
    for (const node of ancestors(next).reverse()) {
      if (had.has(node)) continue;
      firePointer(node, "pointerenter", spot, params, { bubbles: false, relatedTarget: previous });
      fire(node, "MouseEvent", "mouseenter", mouseInit(spot, params, { bubbles: false, relatedTarget: previous }));
    }
    if (previous) for (const node of ancestors(previous)) node.removeAttribute?.("data-claude4arc-hover");
    for (const node of ancestors(next)) node.setAttribute?.("data-claude4arc-hover", "");
    pointer.hover = next;
  };

  const moveDrag = (spot, params) => {
    const drag = pointer.drag;
    if (spot.element !== drag.over) {
      if (drag.over) dragEvent(drag.over, "dragleave", spot, params, drag.data);
      drag.over = spot.element;
      dragEvent(spot.element, "dragenter", spot, params, drag.data);
    }
    drag.accepted = !dragEvent(spot.element, "dragover", spot, params, drag.data);
  };

  const mouse = (params) => {
    const spot = hit(params.x, params.y);
    const target = spot.element;
    if (params.type === "mouseMoved") {
      if (pointer.drag) return moveDrag(spot, params);
      hoverTo(spot, params);
      firePointer(target, "pointermove", spot, params);
      fire(target, "MouseEvent", "mousemove", mouseInit(spot, params));
      const start = pointer.downAt;
      if (start && pointer.down && (params.buttons & 1) && Math.hypot(params.x - start.x, params.y - start.y) > 3) {
        const source = draggableOf(pointer.down);
        if (source) {
          const data = new DataTransfer();
          if (source.tagName === "A") data.setData("text/uri-list", source.href);
          if (source.tagName === "IMG") data.setData("text/uri-list", source.src);
          pointer.drag = { source, data, over: null, accepted: false };
          pointer.down = null;
          if (!dragEvent(source, "dragstart", spot, params, data)) pointer.drag = null;
          else moveDrag(spot, params);
        }
      }
      return;
    }
    if (params.type === "mousePressed") {
      hoverTo(spot, params);
      const allowed = firePointer(target, "pointerdown", spot, params);
      const proceed = allowed && fire(target, "MouseEvent", "mousedown", mouseInit(spot, params));
      pointer.down = target;
      pointer.downAt = { x: params.x, y: params.y };
      if (proceed && params.button === "left") {
        const focusable = focusTarget(target);
        const active = deepActive();
        if (focusable && focusable !== active) {
          trusted(focusable, () => focusable.focus({ preventScroll: true }));
          placeCaret(focusable, spot);
        } else if (focusable && focusable.isContentEditable) {
          placeCaret(focusable, spot);
        } else if (!focusable && active && active !== active.ownerDocument.body) {
          active.blur();
        }
      }
      if (params.button === "right") fire(target, "MouseEvent", "contextmenu", mouseInit(spot, params));
      return;
    }
    if (params.type === "mouseReleased") {
      const drag = pointer.drag;
      if (drag) {
        pointer.drag = null;
        pointer.downAt = null;
        if (drag.accepted) dragEvent(spot.element, "drop", spot, params, drag.data);
        else if (drag.over) dragEvent(drag.over, "dragleave", spot, params, drag.data);
        dragEvent(drag.source, "dragend", spot, params, drag.data);
        return;
      }
      firePointer(target, "pointerup", spot, params);
      fire(target, "MouseEvent", "mouseup", mouseInit(spot, params));
      const pressed = pointer.down;
      pointer.down = null;
      pointer.downAt = null;
      if (!pressed) return;
      const clicked = commonAncestor(pressed, target);
      if (clicked.closest?.("button, input, select, textarea, optgroup, option, fieldset")?.matches(":disabled")) return;
      if (params.button === "left") {
        chooserFrom(clicked);
        fire(clicked, typeof PointerEvent === "function" ? "PointerEvent" : "MouseEvent", "click", mouseInit(spot, params, { pointerType: "mouse", pointerId: 1 }));
        if ((params.clickCount ?? 1) === 2) fire(clicked, "MouseEvent", "dblclick", mouseInit(spot, params));
      } else if (params.button === "middle") {
        fire(clicked, "MouseEvent", "auxclick", mouseInit(spot, params));
      }
      return;
    }
    if (params.type === "mouseWheel") {
      const allowed = fire(target, "WheelEvent", "wheel", { ...mouseInit(spot, params), deltaX: params.deltaX ?? 0, deltaY: params.deltaY ?? 0, deltaMode: 0 });
      if (allowed) scrollFrom(target, params.deltaX ?? 0, params.deltaY ?? 0);
    }
  };

  const canScroll = (element, dx, dy) => {
    const style = element.ownerDocument.defaultView.getComputedStyle(element);
    const y = dy && /(auto|scroll|overlay)/.test(style.overflowY) && element.scrollHeight > element.clientHeight + 1;
    const x = dx && /(auto|scroll|overlay)/.test(style.overflowX) && element.scrollWidth > element.clientWidth + 1;
    if (!y && !x) return false;
    if (y && (dy > 0 ? element.scrollTop + element.clientHeight < element.scrollHeight - 1 : element.scrollTop > 0)) return true;
    if (x && (dx > 0 ? element.scrollLeft + element.clientWidth < element.scrollWidth - 1 : element.scrollLeft > 0)) return true;
    return false;
  };

  const scrollFrom = (target, dx, dy) => {
    for (let node = target; node && node.nodeType === 1; node = node.parentElement ?? node.getRootNode?.().host) {
      if (node === node.ownerDocument.documentElement || node === node.ownerDocument.body) break;
      if (canScroll(node, dx, dy)) {
        node.scrollBy({ left: dx, top: dy, behavior: "instant" });
        return;
      }
    }
    const view = target.ownerDocument?.defaultView ?? window;
    view.scrollBy({ left: dx, top: dy, behavior: "instant" });
  };

  const editable = (element) => element && (element.isContentEditable || isTextField(element) || element.tagName === "TEXTAREA" || (element.tagName === "INPUT" && !/^(button|submit|reset|image|checkbox|radio|file|range|color|hidden)$/i.test(element.type)));

  const nativeSetter = (element) => {
    const proto = element.tagName === "TEXTAREA" ? element.ownerDocument.defaultView.HTMLTextAreaElement.prototype : element.ownerDocument.defaultView.HTMLInputElement.prototype;
    return Object.getOwnPropertyDescriptor(proto, "value").set;
  };

  const insertText = (text) => {
    const element = deepActive();
    if (!editable(element)) return false;
    const doc = element.ownerDocument;
    const before = element.isContentEditable ? element.innerHTML : element.value;
    let done = false;
    try {
      done = trusted(element, () => doc.execCommand("insertText", false, text));
    } catch {}
    const after = element.isContentEditable ? element.innerHTML : element.value;
    if (done && after !== before) return true;
    if (element.isContentEditable) return done;
    let start = element.value.length;
    let end = start;
    try {
      start = element.selectionStart ?? start;
      end = element.selectionEnd ?? end;
    } catch {}
    const value = element.value.slice(0, start) + text + element.value.slice(end);
    const view = doc.defaultView;
    if (!send(element, new view.InputEvent("beforeinput", { bubbles: true, cancelable: true, composed: true, inputType: "insertText", data: text }))) return true;
    nativeSetter(element).call(element, value);
    try {
      element.setSelectionRange(start + text.length, start + text.length);
    } catch {}
    send(element, new view.InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: text }));
    return true;
  };

  const runCommand = (element, command) => {
    const doc = element.ownerDocument;
    const exec = (name) => {
      try {
        return trusted(element, () => doc.execCommand(name, false));
      } catch {
        return false;
      }
    };
    switch (command) {
      case "selectAll":
        if (isTextField(element) || element.tagName === "TEXTAREA") element.select();
        else exec("selectAll");
        return true;
      case "copy":
      case "cut":
      case "undo":
      case "redo":
        return exec(command);
      case "deleteToBeginningOfLine":
        modifySelection(element, "extend", false, "lineboundary");
        return exec("delete");
      case "deleteWordBackward":
        modifySelection(element, "extend", false, "word");
        return exec("delete");
      case "moveToBeginningOfLine":
        return modifySelection(element, "move", false, "lineboundary");
      case "moveToEndOfLine":
        return modifySelection(element, "move", true, "lineboundary");
      case "moveToBeginningOfDocument":
        return modifySelection(element, "move", false, "documentboundary");
      case "moveToEndOfDocument":
        return modifySelection(element, "move", true, "documentboundary");
      case "moveWordLeft":
        return modifySelection(element, "move", false, "word");
      case "moveWordRight":
        return modifySelection(element, "move", true, "word");
      case "moveToBeginningOfLineAndModifySelection":
        return modifySelection(element, "extend", false, "lineboundary");
      case "moveToEndOfLineAndModifySelection":
        return modifySelection(element, "extend", true, "lineboundary");
      case "moveLeftAndModifySelection":
        return modifySelection(element, "extend", false, "character");
      case "moveRightAndModifySelection":
        return modifySelection(element, "extend", true, "character");
      default:
        return false;
    }
  };

  const tabbables = (doc) =>
    [...doc.querySelectorAll(FOCUSABLE)].filter((element) => {
      if (element.disabled || element.tabIndex < 0) return false;
      const box = element.getBoundingClientRect();
      return box.width > 0 && box.height > 0 && element.ownerDocument.defaultView.getComputedStyle(element).visibility !== "hidden";
    });

  const moveFocus = (element, backward) => {
    const doc = element.ownerDocument;
    const list = tabbables(doc);
    if (!list.length) return;
    const index = list.indexOf(element);
    const next = index < 0 ? list[backward ? list.length - 1 : 0] : list[(index + (backward ? -1 : 1) + list.length) % list.length];
    trusted(next, () => next.focus());
    if (isTextField(next)) {
      try {
        next.select();
      } catch {}
    }
  };

  const submitImplicitly = (element) => {
    const form = element.form;
    if (!form) return;
    const button = [...form.elements].find((item) => (item.tagName === "BUTTON" && (item.type || "submit") === "submit") || (item.tagName === "INPUT" && (item.type === "submit" || item.type === "image")));
    if (button) {
      if (!button.disabled) trusted(button, () => button.click());
      return;
    }
    if (typeof form.requestSubmit === "function") trusted(form, () => form.requestSubmit());
    else form.submit();
  };

  const keyDefault = (element, params) => {
    const key = params.key;
    const mask = params.modifiers ?? 0;
    const command = params.commands?.[0];
    if (command) return runCommand(element, command);
    if (params.text && params.text !== "\r" && !(mask & 7)) {
      insertText(params.text);
      return true;
    }
    const textField = isTextField(element) || element.tagName === "TEXTAREA";
    const doc = element.ownerDocument;
    const exec = (name, value) => {
      try {
        return trusted(element, () => doc.execCommand(name, false, value));
      } catch {
        return false;
      }
    };
    switch (key) {
      case "Enter":
        if (element.tagName === "TEXTAREA") return insertText("\n");
        if (element.isContentEditable) return exec(mask & 8 ? "insertLineBreak" : "insertParagraph");
        if (element.tagName === "INPUT") return submitImplicitly(element);
        if (element.tagName === "A" || element.tagName === "BUTTON" || element.tagName === "SUMMARY" || element.getAttribute("role") === "button" || element.getAttribute("role") === "link") return trusted(element, () => element.click());
        return;
      case "Tab":
        return moveFocus(element, Boolean(mask & 8));
      case "Backspace":
        if (mask & 4) return runCommand(element, "deleteToBeginningOfLine");
        if (mask & 1) return runCommand(element, "deleteWordBackward");
        return exec("delete");
      case "Delete":
        return exec("forwardDelete");
      case "ArrowLeft":
      case "ArrowRight":
      case "ArrowUp":
      case "ArrowDown": {
        const forward = key === "ArrowRight" || key === "ArrowDown";
        const vertical = key === "ArrowUp" || key === "ArrowDown";
        if (textField || element.isContentEditable) {
          if (vertical && element.tagName === "INPUT") return;
          return modifySelection(element, mask & 8 ? "extend" : "move", forward, vertical ? "line" : "character");
        }
        if (!(mask & 15)) scrollFrom(element, vertical ? 0 : forward ? 40 : -40, vertical ? (forward ? 40 : -40) : 0);
        return;
      }
      case "Home":
      case "End":
        if (textField || element.isContentEditable) return modifySelection(element, mask & 8 ? "extend" : "move", key === "End", "lineboundary");
        return scrollFrom(element, 0, key === "End" ? 1e7 : -1e7);
      case "PageDown":
      case "PageUp":
        return scrollFrom(element, 0, (key === "PageDown" ? 1 : -1) * Math.round(innerHeight * 0.85));
      case " ":
        if (textField || element.isContentEditable) return;
        if (element.tagName === "BUTTON" || (element.tagName === "INPUT" && /^(checkbox|radio|button|submit|reset)$/i.test(element.type)) || element.getAttribute("role") === "button" || element.getAttribute("role") === "checkbox") {
          trusted(element, () => element.click());
          return;
        }
        return scrollFrom(element, 0, (mask & 8 ? -1 : 1) * Math.round(innerHeight * 0.85));
      default:
        return;
    }
  };

  const modifySelection = (element, alter, forward, granularity) => {
    if (isTextField(element) || element.tagName === "TEXTAREA") {
      const text = element.value;
      const length = text.length;
      const start = element.selectionStart ?? 0;
      const end = element.selectionEnd ?? 0;
      const step = (from) => {
        if (granularity === "lineboundary" || granularity === "documentboundary" || granularity === "line") return forward ? length : 0;
        if (granularity !== "word") return Math.max(0, Math.min(length, from + (forward ? 1 : -1)));
        let index = from;
        if (forward) {
          while (index < length && /\s/.test(text[index])) index++;
          while (index < length && !/\s/.test(text[index])) index++;
        } else {
          while (index > 0 && /\s/.test(text[index - 1])) index--;
          while (index > 0 && !/\s/.test(text[index - 1])) index--;
        }
        return index;
      };
      if (alter === "move") {
        const next = start !== end && granularity === "character" ? (forward ? end : start) : step(forward ? end : start);
        element.setSelectionRange(next, next);
      } else if (forward) element.setSelectionRange(start, step(end), "forward");
      else element.setSelectionRange(step(start), end, "backward");
      return true;
    }
    const selection = element.ownerDocument.getSelection();
    if (!selection?.modify) return false;
    selection.modify(alter, forward ? "forward" : "backward", granularity);
    return true;
  };

  const keyboardEvent = (element, type, params) => {
    const view = element.ownerDocument.defaultView;
    const event = new view.KeyboardEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      view,
      key: params.key ?? "",
      code: params.code ?? "",
      location: params.location ?? 0,
      repeat: Boolean(params.autoRepeat),
      ...modifierFlags(params.modifiers),
    });
    const keyCode = params.windowsVirtualKeyCode ?? 0;
    const charCode = type === "keypress" ? (params.text ?? "").charCodeAt(0) || 0 : 0;
    for (const [name, value] of Object.entries({ keyCode: type === "keypress" ? charCode : keyCode, which: type === "keypress" ? charCode : keyCode, charCode })) {
      try {
        Object.defineProperty(event, name, { get: () => value });
      } catch {}
    }
    return send(element, event);
  };

  const key = (params) => {
    const element = deepActive();
    if (params.type === "keyUp") {
      const allowed = keyboardEvent(element, "keyup", params);
      if (allowed && params.key === " " && (element.tagName === "BUTTON" || element.getAttribute?.("role") === "button")) return;
      return;
    }
    if (params.type === "char") {
      if (keyboardEvent(element, "keypress", params) && params.text) insertText(params.text);
      return;
    }
    const allowed = keyboardEvent(element, "keydown", params);
    if (!allowed) return;
    const mask = params.modifiers ?? 0;
    if (params.type === "keyDown" && params.text && params.text !== "\r" && !(mask & 7)) {
      if (!keyboardEvent(element, "keypress", params)) return;
    }
    if (params.type === "keyDown" && params.text === "\r" && !(mask & 7)) keyboardEvent(element, "keypress", params);
    keyDefault(deepActive(), params);
  };

  const paste = (text) => {
    const element = deepActive();
    const view = element.ownerDocument.defaultView;
    const data = new view.DataTransfer();
    data.setData("text/plain", text);
    let event;
    try {
      event = new view.ClipboardEvent("paste", { bubbles: true, cancelable: true, composed: true, clipboardData: data });
    } catch {
      event = new view.Event("paste", { bubbles: true, cancelable: true, composed: true });
    }
    if (!event.clipboardData) Object.defineProperty(event, "clipboardData", { value: data });
    if (send(element, event)) insertText(text);
  };

  const layout = () => {
    const viewport = window.visualViewport;
    const root = document.scrollingElement ?? document.documentElement;
    return {
      cssLayoutViewport: { pageX: scrollX, pageY: scrollY, clientWidth: innerWidth, clientHeight: innerHeight },
      cssVisualViewport: {
        offsetX: viewport?.offsetLeft ?? 0,
        offsetY: viewport?.offsetTop ?? 0,
        pageX: viewport?.pageLeft ?? scrollX,
        pageY: viewport?.pageTop ?? scrollY,
        clientWidth: viewport?.width ?? innerWidth,
        clientHeight: viewport?.height ?? innerHeight,
        scale: viewport?.scale ?? 1,
        zoom: 1,
      },
      cssContentSize: { x: 0, y: 0, width: Math.max(root?.scrollWidth ?? 0, innerWidth), height: Math.max(root?.scrollHeight ?? 0, innerHeight) },
      devicePixelRatio,
    };
  };

  const chunks = new Map();

  const files = (objectId, parts, list) => {
    const input = objects.get(objectId);
    if (!input || input.tagName !== "INPUT" || input.type !== "file") throw new Error("Node is not a file input element");
    const view = input.ownerDocument.defaultView;
    const data = new view.DataTransfer();
    for (const file of list) {
      const text = atob(file.chunks.map((id) => chunks.get(id) ?? "").join(""));
      for (const id of file.chunks) chunks.delete(id);
      const bytes = new Uint8Array(text.length);
      for (let index = 0; index < text.length; index++) bytes[index] = text.charCodeAt(index);
      data.items.add(new view.File([bytes], file.name, { type: file.type, lastModified: file.lastModified }));
    }
    input.files = data.files;
    send(input, new view.Event("input", { bubbles: true, composed: true }));
    send(input, new view.Event("change", { bubbles: true }));
    return true;
  };

  const properties = (objectId, group) => {
    const value = objects.get(objectId);
    if (value === undefined) throw new Error("Could not find object with given id");
    return Object.getOwnPropertyNames(value).map((name) => {
      let item;
      try {
        item = value[name];
      } catch {
        return { name, configurable: false, enumerable: false };
      }
      return { name, enumerable: Object.prototype.propertyIsEnumerable.call(value, name), value: remote(item, false, group) };
    });
  };

  const node = (objectId) => {
    const value = objects.get(objectId);
    if (!value || typeof value.nodeType !== "number") throw new Error("Object id doesn't reference a Node");
    const shadowRoots = [];
    if (value.shadowRoot) shadowRoots.push({ shadowRootType: "open", nodeName: "#document-fragment", backendNodeId: remember(value.shadowRoot) });
    const closed = window.__claude4arcEarly?.closedRoot?.(value);
    if (closed) shadowRoots.push({ shadowRootType: "closed", nodeName: "#document-fragment", backendNodeId: remember(closed) });
    return { nodeId: 0, backendNodeId: 0, nodeType: value.nodeType, nodeName: value.nodeName, localName: value.localName ?? "", nodeValue: value.nodeValue ?? "", shadowRoots };
  };

  const release = (objectId) => {
    objects.delete(objectId);
  };

  const releaseGroup = (group) => {
    for (const id of groups.get(group) ?? []) objects.delete(id);
    groups.delete(group);
  };

  let chooser = null;
  const chooserFrom = (element) => {
    const label = element.closest?.("label");
    const input = element.matches?.("input[type=file]") ? element : label?.control?.matches?.("input[type=file]") ? label.control : null;
    if (!input || input.disabled) return;
    const view = input.ownerDocument.defaultView;
    const block = (event) => {
      if (event.target === input || event.target === label) {
        event.preventDefault();
        chooser = input;
      }
    };
    view.addEventListener("click", block);
    setTimeout(() => view.removeEventListener("click", block), 0);
  };
  const nativeClick = HTMLInputElement.prototype.click;
  HTMLInputElement.prototype.click = function click() {
    if (this.type === "file") {
      chooser = this;
      return;
    }
    return nativeClick.call(this);
  };
  if (HTMLInputElement.prototype.showPicker) {
    const nativePicker = HTMLInputElement.prototype.showPicker;
    HTMLInputElement.prototype.showPicker = function showPicker() {
      if (this.type === "file") {
        chooser = this;
        return;
      }
      return nativePicker.call(this);
    };
  }
  const takeChooser = () => {
    const input = chooser;
    chooser = null;
    return input ? { objectId: remember(input), multiple: input.multiple } : null;
  };

  let token = null;
  addEventListener("message", (event) => {
    if (typeof event.data?.__claude4arcFrameToken === "string") {
      token = event.data.__claude4arcFrameToken;
      event.stopImmediatePropagation();
    }
  }, true);
  const frameToken = () => token;
  const frameIds = new WeakMap();
  const focusedFrame = () => {
    let element = document.activeElement;
    while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
    if (!element || (element.tagName !== "IFRAME" && element.tagName !== "FRAME") || sameOrigin(element)) return null;
    if (!frameIds.has(element)) frameIds.set(element, remember(element));
    return frameIds.get(element);
  };
  const postToken = (objectId, value) => {
    const frame = objects.get(objectId);
    if (!frame?.contentWindow) return false;
    frame.contentWindow.postMessage({ __claude4arcFrameToken: value }, "*");
    return true;
  };

  const bindingCalls = [];
  const bind = (name) => {
    Object.defineProperty(window, name, { value: (payload) => bindingCalls.push({ name, payload: String(payload) }), configurable: true, writable: true });
  };

  return { catchUp, focusedFrame, frameToken, postToken, takeChooser, bindingCalls, bind, objects, remote, fail, mouse, key, insertText, paste, layout, chunks, files, properties, node, release, releaseGroup };
}
