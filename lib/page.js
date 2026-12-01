import fs from "node:fs/promises";
import path from "node:path";
import { libraryKey, libraryPrelude } from "./inpage.js";
import { editorPrelude } from "./editors.js";
import { html5Drag } from "./dnd.js";
import { STATE_DIR } from "./paths.js";
import { SCREENSHOT_DIR, pruneScreenshots } from "./housekeeping.js";
import { blockedBy, blockedError, readBlocklist } from "./blocklist.js";
import { run, sleep, TRANSIENT, withTimeout, poll, fatal, normalizeUrl, urlMatches } from "./util.js";
import { AGENT_SHIM, POPUP_TRAP, TAKE_POPUP_TRAP } from "./shim.js";
import { ROOT_INPUT, ROOT_CONTEXT, scopeOf, CLOSED_AWARE, REGISTER_CLOSED_ROOT, splitFrameSelector, pathOf, prefixRefs } from "./frames.js";
import { Mouse, Keyboard } from "./input.js";

const ACK_GRACE_MS = 20;
const ATTACH_TIMEOUT_MS = 10_000;
const LIB_TIMEOUT_MS = 20_000;
const FOCUS_SETTLE_MS = 600;
const ANSWER_MS = 2_000;
const EMULATED_ANSWER_MS = 5_000;
const FOCUSED_EDITABLE = `(() => {
  let element = document.activeElement;
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  return Boolean(element && (element.isContentEditable || /^(INPUT|TEXTAREA|SELECT|IFRAME|FRAME)$/.test(element.tagName)));
})()`;
const FOREIGN_FRAME = /chrome-extension:\/\/ URL of different extension/i;

export class Page {
  #task;
  #attached = false;
  #stoppedByUser = false;
  #dialog = null;
  #dialogWaiters = new Set();
  #popupTrap = false;
  #eventWaiters = new Set();

  constructor(task, label, tabId, openedBy) {
    this.#task = task;
    this.label = label;
    this.tabId = tabId;
    this.openedBy = openedBy;
    this.mouse = new Mouse(this);
    this.keyboard = new Keyboard(this);
  }

  get spaceId() {
    return this.#task.spaceId;
  }

  get #bridge() {
    return this.#task.bridge;
  }

  get attached() {
    return this.#attached;
  }

  get dialog() {
    return this.#dialog;
  }

  _onEvent(message) {
    if (message.type === "detached") {
      this.#attached = false;
      if (message.reason === "canceled_by_user") this.#stoppedByUser = true;
      return;
    }
    if (message.type !== "event" || message.sessionId) return;
    if (message.method === "Page.javascriptDialogOpening") {
      this.#dialog = {
        type: message.params.type,
        message: message.params.message,
        defaultPrompt: message.params.defaultPrompt,
        url: message.params.url,
      };
      for (const waiter of this.#dialogWaiters) waiter(this.#dialog);
    }
    if (message.method === "Page.javascriptDialogClosed") this.#dialog = null;
    for (const waiter of this.#eventWaiters) waiter(message);
  }

  _waitForCdpEvent(method, options) {
    return this.#waitForCdpEvent(method, options);
  }

  #waitForCdpEvent(method, { timeout, filter = () => true }) {
    let listener;
    const promise = new Promise((resolve) => {
      listener = (message) => {
        if (message.method === method && filter(message.params)) resolve(message.params);
      };
      this.#eventWaiters.add(listener);
    });
    return withTimeout(promise, timeout, `Timed out after ${timeout}ms waiting for ${method}`).finally(() =>
      this.#eventWaiters.delete(listener),
    );
  }

  async #attach() {
    if (this.#stoppedByUser) {
      throw fatal(new Error(`The user stopped Claude's control of page ${this.label}. Ask the user before continuing.`));
    }
    if (this.#attached) return;
    this.#attaching ??= this.#attachOnce().finally(() => {
      this.#attaching = null;
    });
    return this.#attaching;
  }

  #attaching = null;

  #bounded(promise, what) {
    return withTimeout(promise, ATTACH_TIMEOUT_MS, `Page ${this.label} did not answer while ${what} within ${ATTACH_TIMEOUT_MS / 1000}s; its scripts may be busy or frozen. Try "reload".`);
  }

  async #attachOnce() {
    let result;
    try {
      result = await this.#bounded(this.#debuggerAttach(), "connecting");
    } catch (error) {
      if (/No tab with id/i.test(error.message)) throw fatal(new Error(`Page ${this.label} (tab ${this.tabId}) is closed.`));
      if (/did not answer/.test(error.message)) throw fatal(error);
      const tab = await this.#bridge.call("tabs.get", this.tabId).catch(() => null);
      throw fatal(new Error(await this.#attachFailure(tab?.url ?? "unknown url", error)));
    }
    this.#attached = true;
    const managed = this.openedBy !== "user";
    try {
      if (result?.already && !(await this.#responds())) {
        throw new Error(`Page ${this.label} did not answer within ${(await this.#answerWindow()) / 1000}s; its scripts are busy or frozen. Try "reload".`);
      }
      if (!result?.already) {
        await this.#bounded(this.#bridge.call("debugger.send", this.tabId, "Page.enable", {}), "starting");
        if (managed) await this.#ensureViewport();
      }
      if (managed) await this.#bounded(this.#bridge.call("host.autoDialogs", this.tabId, true, AGENT_SHIM), "starting").catch((error) => {
        if (/did not answer/.test(error.message)) throw error;
      });
    } catch (error) {
      this.#attached = false;
      throw fatal(error);
    }
    const dialog = await withTimeout(this.#bridge.call("host.dialog", this.tabId), 2_000, "no dialog state").catch(() => null);
    if (dialog) this.#dialog = { type: dialog.type, message: dialog.message, defaultPrompt: dialog.defaultPrompt, url: dialog.url };
  }

  async #debuggerAttach() {
    try {
      return await this.#bridge.call("debugger.attach", this.tabId);
    } catch (error) {
      if (!FOREIGN_FRAME.test(error.message)) throw error;
      await this.#bridge.call(this.openedBy === "user" ? "guard.sweepOnce" : "guard.sweep", this.tabId).catch(() => {});
      await sleep(50);
      return this.#bridge.call("debugger.attach", this.tabId);
    }
  }

  async #attachFailure(url, error) {
    if (FOREIGN_FRAME.test(error.message)) {
      const frames = await this.#bridge.call("guard.foreignFrames", this.tabId).catch(() => []);
      const ids = [...new Set((frames ?? []).map((src) => /^chrome-extension:\/\/([a-p]{32})/i.exec(src)?.[1]).filter(Boolean))];
      const who = ids.length ? `another extension (${ids.join(", ")})` : "another extension";
      const fix = this.openedBy === "user" ? ` Open the same page in a Claude tab instead ("open ${url}"), where such frames are removed.` : "";
      return `Cannot control page ${this.label} at ${url}: ${who} has put a frame inside it, and the browser does not let one extension control a page that holds another extension's frame.${fix}`;
    }
    const internal = /^(arc|chrome|edge|brave|about|devtools|chrome-extension):|chromewebstore\.google\.com|chrome\.google\.com\/webstore/i.test(url);
    return `Cannot control page ${this.label} at ${url}: ${error.message}.${internal ? " The browser blocks extensions on internal pages such as arc://, chrome://, and the Chrome Web Store." : ""}`;
  }

  async #ensureViewport() {
    const probe = await withTimeout(
      this.#bridge.call("debugger.send", this.tabId, "Runtime.evaluate", { expression: "[innerWidth, innerHeight]", returnByValue: true }),
      3_000,
      "no viewport size",
    ).catch(() => null);
    const [width, height] = probe?.result?.value ?? [0, 0];
    if (width > 1 && height > 1) return;
    const window = await this.#bridge.call("windows.getLastFocused").catch(() => null);
    await this.#bridge
      .call("debugger.send", this.tabId, "Emulation.setDeviceMetricsOverride", {
        width: Math.max(800, (window?.width ?? 1440) - 240),
        height: Math.max(600, (window?.height ?? 900) - 90),
        deviceScaleFactor: 0,
        mobile: false,
      })
      .catch(() => {});
  }

  async _detach() {
    this.#attached = false;
    await this.#bridge.call("host.autoDialogs", this.tabId, false).catch(() => {});
    await this.#bridge.call("debugger.detach", this.tabId).catch(() => {});
  }

  _frame() {
    const capture = this.#bridge
      .call("debugger.send", this.tabId, "Page.captureScreenshot", {
        format: "jpeg",
        quality: 1,
        clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 },
        optimizeForSpeed: true,
      })
      .catch(() => {});
    return Promise.race([capture, sleep(250)]);
  }

  #hidden = null;
  #hiddenAt = 0;
  #lastTick = 0;

  async #isHidden() {
    if (this.#hidden === null || Date.now() - this.#hiddenAt > 1_000) {
      this.#hidden = await this.#bridge.call("tabs.get", this.tabId).then((tab) => !tab.active, () => false);
      this.#hiddenAt = Date.now();
    }
    return this.#hidden;
  }

  async _tick() {
    if (!this.#attached || Date.now() - this.#lastTick < 30 || !(await this.#isHidden())) return;
    this.#lastTick = Date.now();
    await Promise.race([this._frame(), sleep(60)]);
  }

  async _dispatchBatch(method, list, { sessionId = null, timeout = 30_000 } = {}) {
    await this.#attach();
    const target = sessionId ? { tabId: this.tabId, sessionId } : this.tabId;
    let pending = list.length;
    const calls = list.map((params) =>
      this.#bridge.call("debugger.send", target, method, params).finally(() => {
        pending--;
      }),
    );
    const settled = Promise.allSettled(calls);
    await Promise.race([settled, sleep(ACK_GRACE_MS)]);
    if (pending > 0 && (await this.#isHidden())) {
      const deadline = Date.now() + timeout;
      while (pending > 0 && !this.#dialog && !this.#bridge.closed && Date.now() < deadline) await Promise.race([this._frame(), settled]);
    }
    await withTimeout(Promise.all(calls), timeout, `${method} batch timed out after ${timeout}ms`);
  }

  async #pumped(send, timeout, method) {
    let done = false;
    const pending = send().finally(() => {
      done = true;
    });
    const settled = pending.catch(() => {});
    await Promise.race([settled, sleep(ACK_GRACE_MS)]);
    const deadline = Date.now() + timeout;
    while (!done && !this.#dialog && !this.#bridge.closed && Date.now() < deadline) await Promise.race([this._frame(), settled]);
    return withTimeout(pending, Math.max(0, deadline - Date.now()) + 50, `CDP ${method} timed out after ${timeout}ms`);
  }

  async cdp(method, params = {}, { timeout = 30_000, sessionId = null } = {}) {
    await this.#attach();
    const target = sessionId ? { tabId: this.tabId, sessionId } : this.tabId;
    const send = () => this.#bridge.call("debugger.send", target, method, params);
    try {
      if (method.startsWith("Input.")) return await this.#pumped(send, timeout, method);
      return await withTimeout(send(), timeout, `CDP ${method} timed out after ${timeout}ms`);
    } catch (error) {
      const detached = /not attached|Detached while handling command/i.test(error.message);
      if (detached && !method.startsWith("Input.") && !sessionId) {
        this.#attached = false;
        await this.#attach();
        return await withTimeout(send(), timeout, `CDP ${method} timed out after ${timeout}ms`);
      }
      throw error;
    }
  }

  #dialogError() {
    const dialog = this.#dialog;
    return fatal(
      new Error(
        `A JavaScript ${dialog.type} dialog is open ("${dialog.message}"). Call page.acceptDialog() or page.dismissDialog() first.`,
      ),
    );
  }

  #raceDialog(promise) {
    if (this.#dialog) {
      promise.catch(() => {});
      return Promise.reject(this.#dialogError());
    }
    let waiter;
    const dialogPromise = new Promise((_, reject) => {
      waiter = () => reject(this.#dialogError());
      this.#dialogWaiters.add(waiter);
    });
    promise.catch(() => {});
    return Promise.race([promise, dialogPromise]).finally(() => this.#dialogWaiters.delete(waiter));
  }

  async #evaluateExpression(expression, { timeout = 60_000, sessionId = null, contextId = null } = {}) {
    const response = await this.#raceDialog(
      this.cdp(
        "Runtime.evaluate",
        { expression, contextId: contextId ?? undefined, awaitPromise: true, returnByValue: true, userGesture: true, allowUnsafeEvalBlockedByCSP: true },
        { timeout, sessionId },
      ),
    );
    if (response.exceptionDetails) {
      const details = response.exceptionDetails;
      const description = details.exception?.description ?? details.exception?.value ?? details.text;
      const error = new Error(String(description).replace(/^Error: /, "").split("\n    at ")[0]);
      error.pageError = true;
      throw error;
    }
    return response.result.value;
  }

  async evaluate(fn, argument, { frame, timeout } = {}) {
    const expression =
      typeof fn === "function"
        ? `(${fn.toString()})(${argument === undefined ? "" : JSON.stringify(argument)})`
        : String(fn);
    const context = frame ? await this.#frameOf(frame) : ROOT_CONTEXT;
    return this.#evaluateExpression(expression, { ...scopeOf(context), timeout });
  }

  async _lib(method, ...args) {
    return this.#libAt(ROOT_CONTEXT, method, ...args);
  }

  async #libAt(context, method, ...args) {
    try {
      return await this.#libOnce(context, method, args);
    } catch (error) {
      if (!context.depth || !/Session with given id not found|Detached while handling command|Cannot find context with specified id/i.test(error.message)) throw error;
      this.#scopes.clear();
      await sleep(150);
      const fresh = await this.#frameContext(pathOf(context));
      Object.assign(context, fresh);
      return this.#libOnce(context, method, args);
    }
  }

  async #libOnce(context, method, args) {
    if (CLOSED_AWARE.has(method)) return this.#libGuarded(context, method, args);
    const call = `${libraryPrelude()}.${method}(${args.map((arg) => JSON.stringify(arg ?? null)).join(", ")})`;
    return this.#evaluateExpression(call, { ...scopeOf(context), timeout: LIB_TIMEOUT_MS });
  }

  async #withElement(context, ref, body) {
    const call = `((element, lib, editors) => (${body}))(${libraryPrelude()}.element(${ref}), ${libraryPrelude()}, ${editorPrelude()})`;
    return this.#evaluateExpression(call, { ...scopeOf(context), timeout: LIB_TIMEOUT_MS });
  }

  async #libGuarded(context, method, args) {
    const list = args.map((arg) => JSON.stringify(arg ?? null)).join(", ");
    for (let round = 0; ; round++) {
      const call = `${libraryPrelude()}.guarded(${JSON.stringify(method)}, [${list}], ${round < 4})`;
      const value = await this.#evaluateExpression(call, { ...scopeOf(context), timeout: LIB_TIMEOUT_MS });
      if (!value?.__arcClosedHosts) return value;
      await this.#exposeClosedRoots(context);
    }
  }

  async #exposeClosedRoots(context) {
    const options = { sessionId: context.sessionId };
    const objectGroup = "arc-closed-roots";
    try {
      const { result } = await this.cdp(
        "Runtime.evaluate",
        { expression: `${libraryPrelude()}.takeClosedHostCandidates()`, objectGroup, returnByValue: false, contextId: context.contextId ?? undefined },
        options,
      );
      if (!result?.objectId) return;
      const { result: properties } = await this.cdp("Runtime.getProperties", { objectId: result.objectId, ownProperties: true }, options);
      const hosts = properties.filter((property) => /^\d+$/.test(property.name) && property.value?.objectId);
      await Promise.all(
        hosts.map(async ({ value }) => {
          const { node } = await this.cdp("DOM.describeNode", { objectId: value.objectId, depth: 0, pierce: true }, options);
          for (const root of node.shadowRoots ?? []) {
            if (root.shadowRootType !== "closed") continue;
            const { object } = await this.cdp("DOM.resolveNode", { backendNodeId: root.backendNodeId, objectGroup }, options);
            await this.cdp(
              "Runtime.callFunctionOn",
              { objectId: object.objectId, functionDeclaration: REGISTER_CLOSED_ROOT, arguments: [{ value: libraryKey() }], returnByValue: true },
              options,
            );
          }
        }).map((work) => work.catch(() => {})),
      );
    } finally {
      await this.cdp("Runtime.releaseObjectGroup", { objectGroup }, options).catch(() => {});
    }
  }

  async #objectIdAt(context, ref) {
    const response = await this.cdp(
      "Runtime.evaluate",
      { expression: `${libraryPrelude()}.element(${ref})`, contextId: context.contextId ?? undefined, returnByValue: false },
      { sessionId: context.sessionId },
    );
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? "Cannot resolve element");
    return response.result.objectId;
  }

  #scopes = new Map();

  _resetScopes() {
    this.#scopes.clear();
  }

  async #childContext(context, ref) {
    const box = await this.#libAt(context, "frameBox", ref);
    const name = `@${context.prefix}${ref}`;
    if (!box.cross) throw fatal(new Error(`${name} is a same-origin frame; its elements already have plain refs in the snapshot.`));
    const key = `${context.sessionId}:${context.contextId}:${name}`;
    let scope = this.#scopes.get(key);
    if (!scope) {
      const objectId = await this.#objectIdAt(context, ref);
      const { node } = await this.cdp("DOM.describeNode", { objectId }, { sessionId: context.sessionId });
      this.cdp("Runtime.releaseObject", { objectId }, { sessionId: context.sessionId }).catch(() => {});
      scope = node.contentDocument ? await this.#inProcessScope(context.sessionId, node) : await this.#outOfProcessScope(node);
      if (!scope) throw new Error(`Frame ${name} is still loading or not reachable.`);
      this.#scopes.set(key, scope);
    }
    const offset = { x: context.offset.x + box.x, y: context.offset.y + box.y };
    return {
      ...scope,
      input: scope.sessionId === context.sessionId ? context.input : { sessionId: scope.sessionId, ...offset },
      offset,
      prefix: `${context.prefix}${ref}.`,
      depth: context.depth + 1,
    };
  }

  async #outOfProcessScope(node) {
    const frameId = node.frameId ?? node.contentDocument?.frameId;
    const sessions = await this.#bridge.call("host.sessions", this.tabId);
    const child = sessions.filter((session) => session.targetId === frameId).at(-1);
    return child ? { sessionId: child.sessionId, contextId: null } : null;
  }

  async #inProcessScope(sessionId, node) {
    const { object } = await this.cdp("DOM.resolveNode", { backendNodeId: node.contentDocument.backendNodeId }, { sessionId });
    await this.cdp("Runtime.releaseObject", { objectId: object.objectId }, { sessionId }).catch(() => {});
    const mainWorld = Number(/^-?\d+\.(\d+)\.\d+$/.exec(object.objectId ?? "")?.[1]);
    if (mainWorld) return { sessionId, contextId: mainWorld };
    const { executionContextId } = await this.cdp(
      "Page.createIsolatedWorld",
      { frameId: node.frameId, worldName: "claude4arc", grantUniveralAccess: true },
      { sessionId },
    );
    return { sessionId, contextId: executionContextId };
  }

  async #frameContext(path) {
    let context = ROOT_CONTEXT;
    for (const ref of path) context = await this.#childContext(context, ref);
    return context;
  }

  async #frameOf(frame) {
    const path = String(frame).replace(/^@/, "").split(".").map(Number);
    return this.#frameContext(path);
  }

  #describeIn(context, description) {
    return prefixRefs(description, context.prefix);
  }

  async _focusForKeys() {
    if (this.openedBy !== "user") return;
    if ((await this.#tab()).active) return;
    const roundTrip = () => this.#evaluateExpression("0", { timeout: 2_000 }).catch(() => {});
    await this.cdp("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
    await roundTrip();
    await this.cdp("Emulation.setFocusEmulationEnabled", { enabled: false }).catch(() => {});
    await roundTrip();
  }

  async _awaitEditableFocus() {
    const deadline = Date.now() + FOCUS_SETTLE_MS;
    while (!(await this.#evaluateExpression(FOCUSED_EDITABLE, { timeout: 2_000 }).catch(() => true))) {
      if (Date.now() > deadline) return;
      await sleep(50);
    }
  }

  _showCursor(x, y, label) {
    if (this.#attached) this._lib("showCursor", x, y, label ?? "").catch(() => {});
  }

  async #tab() {
    try {
      return await this.#bridge.call("tabs.get", this.tabId);
    } catch {
      throw fatal(new Error(`Page ${this.label} (tab ${this.tabId}) is closed.`));
    }
  }

  async _waitForTabLoad(timeout = 30_000) {
    await poll(
      async () => {
        const tab = await this.#tab();
        return tab.status === "complete" && tab.url && tab.url !== "about:blank";
      },
      { timeout, message: `Page ${this.label} did not finish loading within ${timeout}ms` },
    ).catch(async (error) => {
      const tab = await this.#tab();
      if (!tab.url || tab.url === "about:blank") throw error;
    });
  }

  async url() {
    return (await this.#tab()).url;
  }

  async title() {
    return (await this.#tab()).title;
  }

  async info() {
    const tab = await this.#tab();
    return {
      label: this.label,
      spaceId: this.spaceId,
      tabId: this.tabId,
      openedBy: this.openedBy,
      url: tab.url,
      title: tab.title,
      active: tab.active,
      loading: tab.status === "loading",
      dialog: this.#dialog,
    };
  }

  #rootFrameId = null;

  async #loadRootFrameId() {
    if (this.#rootFrameId) return;
    const { frameTree } = await this.cdp("Page.getFrameTree").catch(() => ({ frameTree: null }));
    this.#rootFrameId = frameTree?.frame?.id ?? null;
  }

  #navigation(waitUntil, timeout) {
    const wanted = waitUntil === "domcontentloaded" ? "Page.domContentEventFired" : "Page.loadEventFired";
    let listener;
    let timer;
    let done = false;
    let committed = false;
    let sawContent = false;
    let loading = false;
    let withinDocument = false;
    const rootFrame = this.#rootFrameId;
    let contentTimer = null;
    const promise = new Promise((resolve, reject) => {
      listener = (message) => {
        if (message.method === "Page.frameStartedLoading" && message.params.frameId === rootFrame) loading = true;
        if (message.method === "Page.frameNavigated" && !message.params.frame?.parentId) committed = true;
        if (message.method === "Page.domContentEventFired") {
          sawContent = true;
          if (waitUntil === "load" && !contentTimer) contentTimer = setTimeout(resolve, 3_000);
        }
        if (message.method === wanted) resolve();
        if (message.method === "Page.navigatedWithinDocument" && message.params.frameId === rootFrame) {
          withinDocument = true;
          if (!loading) {
            setTimeout(() => {
              if (!loading) resolve();
            }, 50);
          }
        }
        if (message.method === "Page.frameStoppedLoading" && message.params.frameId === rootFrame && withinDocument && !committed) resolve();
      };
      this.#eventWaiters.add(listener);
      timer = setTimeout(() => {
        if (sawContent) resolve();
        else reject(new Error(`Navigation did not reach "${waitUntil}" within ${timeout}ms`));
      }, timeout);
      (async () => {
        while (!done) {
          await sleep(250);
          if (done || !committed) continue;
          const state = await this.#evaluateExpression("document.readyState", { timeout: 2_000 }).catch(() => "loading");
          if (state === "complete" || (waitUntil === "domcontentloaded" && state !== "loading")) resolve();
        }
      })();
    });
    promise.catch(() => {});
    const cancel = () => {
      done = true;
      clearTimeout(timer);
      clearTimeout(contentTimer);
      this.#eventWaiters.delete(listener);
    };
    return {
      promise,
      wait: async () => {
        try {
          await promise;
        } finally {
          cancel();
        }
        if (waitUntil === "networkidle") await this.#waitForNetworkIdle(timeout);
      },
      cancel,
    };
  }

  async #waitForNetworkIdle(timeout) {
    let previous = -1;
    let stableSince = Date.now();
    await poll(
      async () => {
        const count = await this.#evaluateExpression("performance.getEntriesByType('resource').length", { timeout: 5_000 });
        if (count !== previous) {
          previous = count;
          stableSince = Date.now();
          return false;
        }
        return Date.now() - stableSince >= 500;
      },
      { timeout, interval: 100, message: `Network did not become idle within ${timeout}ms` },
    );
  }

  async #navigate(start, { waitUntil, timeout }) {
    await this.#attach();
    await this.#loadRootFrameId();
    if (waitUntil === "none" || waitUntil === "commit") {
      await start();
      return;
    }
    const navigation = this.#navigation(waitUntil, timeout);
    try {
      const started = start();
      started.catch(() => {});
      const result = await Promise.race([started, navigation.promise.then(() => started)]);
      if (result?.sameDocument) navigation.cancel();
      else await navigation.wait();
    } catch (error) {
      navigation.cancel();
      throw error;
    }
    await this.settle({ quiet: 100, max: 1_000 });
  }

  async _enforceBlocklist() {
    const patterns = readBlocklist();
    if (!patterns.length) return;
    const url = await this.url().catch(() => "");
    const pattern = blockedBy(url, patterns);
    if (!pattern) return;
    if (this.openedBy !== "user") await this.cdp("Page.navigate", { url: "about:blank" }).catch(() => {});
    throw blockedError(url, pattern);
  }

  async goto(url, { waitUntil = "load", timeout = 30_000 } = {}) {
    const target = normalizeUrl(url);
    const pattern = blockedBy(target, readBlocklist());
    if (pattern) throw blockedError(target, pattern);
    await this.#navigate(
      async () => {
        const result = await this.cdp("Page.navigate", { url: target }, { timeout });
        if (result.errorText) throw new Error(`Navigation to ${target} failed: ${result.errorText}`);
        return { sameDocument: !result.loaderId };
      },
      { waitUntil, timeout },
    );
    const tab = await this.#tab();
    return { url: tab.url, title: tab.title };
  }

  async reload({ waitUntil = "load", timeout = 30_000 } = {}) {
    const stuck = await this.#attach().then(
      () => this.#responds().then((ok) => !ok),
      (error) => {
        if (!/did not answer/.test(error.message)) throw error;
        return true;
      },
    );
    if (stuck) return this.#forceReload(timeout);
    await this.#navigate(() => this.cdp("Page.reload", {}), { waitUntil, timeout });
  }

  async #answerWindow() {
    return (await this.#bridge.emulated?.()) ? EMULATED_ANSWER_MS : ANSWER_MS;
  }

  async #responds() {
    return withTimeout(this.#bridge.call("debugger.send", this.tabId, "Runtime.evaluate", { expression: "0" }), await this.#answerWindow(), "no answer").then(
      () => true,
      () => false,
    );
  }

  async #forceReload(timeout) {
    await withTimeout(this.#bridge.call("debugger.send", this.tabId, "Runtime.terminateExecution", {}), 3_000, "no answer").catch(() => {});
    this.#attached = false;
    if (this.openedBy !== "user" && (await this.#bridge.emulated?.())) this.tabId = await this.#task._replaceTab(this);
    else await this.#bridge.call("tabs.reload", this.tabId);
    const deadline = Date.now() + timeout;
    while (true) {
      try {
        await this.#attach();
        break;
      } catch (error) {
        if (!/did not answer/.test(error.message) || Date.now() > deadline) throw error;
      }
    }
    await this.waitForLoadState("load", { timeout: Math.max(1_000, deadline - Date.now()) });
  }

  async goBack({ waitUntil = "load", timeout = 30_000 } = {}) {
    await this.#navigate(() => this.#bridge.call("tabs.goBack", this.tabId), { waitUntil, timeout });
    return this.url();
  }

  async goForward({ waitUntil = "load", timeout = 30_000 } = {}) {
    await this.#navigate(() => this.#bridge.call("tabs.goForward", this.tabId), { waitUntil, timeout });
    return this.url();
  }

  async waitForLoadState(state = "load", { timeout = 30_000 } = {}) {
    await poll(
      async () => {
        const readyState = await this.#evaluateExpression("document.readyState", { timeout: 5_000 });
        return state === "domcontentloaded" ? readyState !== "loading" : readyState === "complete";
      },
      { timeout, message: `Page did not reach "${state}" within ${timeout}ms` },
    );
    if (state === "networkidle") await this.#waitForNetworkIdle(timeout);
  }

  async waitForURL(matcher, { timeout = 30_000, waitUntil = "load" } = {}) {
    const url = await poll(
      async () => {
        await this._tick();
        const current = await this.url();
        return urlMatches(current, matcher) ? current : false;
      },
      { timeout, message: `URL did not match ${matcher} within ${timeout}ms` },
    );
    if (waitUntil !== "none" && waitUntil !== "commit") await this.waitForLoadState(waitUntil, { timeout });
    await this.settle({ quiet: 120, max: 1_500 });
    return url;
  }

  async waitForSelector(selector, { state = "visible", timeout = 30_000 } = {}) {
    const { path, local } = splitFrameSelector(selector);
    return poll(
      async () => {
        await this._tick();
        const context = await this.#frameContext(path);
        const count = (visibleOnly) => this.#libAt(context, "count", local, { visibleOnly });
        if (state === "visible") return (await count(true)) > 0;
        if (state === "attached") return (await count(false)) > 0;
        if (state === "hidden") return (await count(true)) === 0;
        if (state === "detached") return (await count(false)) === 0;
        throw fatal(new Error(`Unknown state: ${state}`));
      },
      { timeout, message: `Selector ${selector} did not become ${state} within ${timeout}ms` },
    );
  }

  async waitForFunction(fn, argument, { timeout = 30_000, polling = 100 } = {}) {
    return poll(async () => {
      await this._tick();
      return this.evaluate(fn, argument);
    }, {
      timeout,
      interval: polling,
      message: `Function did not return a truthy value within ${timeout}ms`,
    });
  }

  async waitForDownload({ timeout = 60_000, since = Date.now() - 15_000, forget = false } = {}) {
    const startedAfter = new Date(since).toISOString();
    const origin = await this.url().then((url) => new URL(url).origin, () => null);
    const deadline = Date.now() + timeout;
    let last = null;
    while (Date.now() < deadline) {
      const items = await this.#bridge.call("downloads.search", { startedAfter, orderBy: ["-startTime"], limit: 10 });
      const mine = items.find((item) => origin && [item.referrer, item.url, item.finalUrl].some((value) => value?.startsWith(origin))) ?? items[0];
      if (mine) {
        last = mine;
        if (mine.state === "complete") {
          if (forget) await this.#bridge.call("downloads.erase", { id: mine.id }).catch(() => {});
          const bytes = mine.fileSize ?? mine.totalBytes ?? (await fs.stat(mine.filename).then((stat) => stat.size, () => undefined));
          return { path: mine.filename, url: mine.finalUrl || mine.url, bytes, mime: mine.mime };
        }
        if (mine.state === "interrupted") throw new Error(`Download of ${mine.finalUrl || mine.url} failed: ${mine.error}`);
      }
      await sleep(150);
    }
    throw new Error(last ? `Download ${last.filename || last.url} is still in progress after ${timeout}ms` : `No download started within ${timeout}ms`);
  }

  async waitForTimeout(ms) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      await this._tick();
      await sleep(Math.min(50, Math.max(0, deadline - Date.now())));
    }
  }

  async waitForEvent(name, { timeout = 30_000 } = {}) {
    if (name === "popup") return this.#task._waitForPopup(this, timeout);
    if (name === "dialog") {
      if (this.#dialog) return this.#dialog;
      let waiter;
      return withTimeout(
        new Promise((resolve) => {
          waiter = resolve;
          this.#dialogWaiters.add(waiter);
        }),
        timeout,
        `No dialog within ${timeout}ms`,
      ).finally(() => this.#dialogWaiters.delete(waiter));
    }
    if (name === "load") return this.#waitForCdpEvent("Page.loadEventFired", { timeout });
    if (name === "filechooser") return this.waitForFileChooser({ timeout });
    if (name === "download") return this.waitForDownload({ timeout });
    throw new Error(`Unknown event: ${name}`);
  }

  async #snapshotIn(context, options) {
    let text;
    try {
      text = await this.#libAt(context, "snapshot", options);
    } catch (error) {
      if (!TRANSIENT.test(error.message) || context.depth) throw error;
      await this.waitForLoadState("domcontentloaded", { timeout: 5_000 });
      text = await this.#libAt(context, "snapshot", options);
    }
    const lines = text.split("\n");
    const frameLine = /^(\s*)(?:[+-] )?@(\d+) iframe .*\(cross-origin\)$/;
    const inline = [];
    for (const [index, line] of lines.entries()) {
      const match = index > 0 && line.match(frameLine);
      if (match && !line.startsWith("- ") && context.depth < 3) inline.push({ index, ref: Number(match[2]), indent: match[1] + " " });
    }
    const expanded = new Set(inline.map((frame) => frame.ref));
    const extra = options.diff && context.depth < 3
      ? (await this.#libAt(context, "crossFrames", { visibleOnly: true }).catch(() => [])).filter((frame) => !expanded.has(frame.ref))
      : [];
    const [inlineLines, extraLines] = await Promise.all([
      Promise.all(inline.map((frame) => this.#frameSnapshotLines(context, frame.ref, options, frame.indent))),
      Promise.all(extra.map((frame) => this.#frameSnapshotLines(context, frame.ref, options, ""))),
    ]);
    const byIndex = new Map(inline.map((frame, position) => [frame.index, inlineLines[position]]));
    const output = [];
    for (const [index, line] of lines.entries()) {
      output.push(prefixRefs(line, context.prefix));
      output.push(...(byIndex.get(index) ?? []));
    }
    extra.forEach((frame, position) => {
      if (extraLines[position].length) output.push(`frame @${context.prefix}${frame.ref} "${frame.name}":`, ...extraLines[position]);
    });
    if (output.length > 2 && /^\(no change since last snapshot\)$/.test(output[1])) output.splice(1, 1);
    return output.join("\n");
  }

  async #frameSnapshotLines(context, ref, options, indent) {
    try {
      const child = await this.#childContext(context, ref);
      const inner = await this.#snapshotIn(child, { ...options, root: undefined, scope: "viewport" });
      const body = inner.split("\n").slice(1).filter((line) => !/^\((no change|nothing visible)/.test(line));
      return body.map((line) => indent + line);
    } catch (error) {
      return [`${indent}(frame not readable: ${error.message})`];
    }
  }

  async snapshot(options = {}) {
    await this.#attach();
    await this._tick();
    if ((await this.#evaluateExpression("document.contentType").catch(() => "")) === "application/pdf") {
      return `${await this.title()} | ${await this.url()}\n(PDF document. Use \`text\` to read it; use \`shot\` to see a page.)`;
    }
    if (!options.root) return this.#snapshotIn(ROOT_CONTEXT, options);
    options = { ...options, scope: "full_page" };
    const { path, local: rawLocal } = splitFrameSelector(options.root);
    let context = await this.#frameContext(path);
    let local = rawLocal;
    if (!/^(?:@|ref=)\d+$/.test(local)) {
      const target = await this.#target(options.root, { timeout: 5_000 });
      context = target.context;
      local = `@${target.ref}`;
    }
    const refMatch = local.match(/^(?:@|ref=)(\d+)$/);
    if (refMatch && (await this.#libAt(context, "refIsCrossFrame", Number(refMatch[1])))) {
      context = await this.#childContext(context, Number(refMatch[1]));
      return this.#snapshotIn(context, { ...options, root: undefined, scope: "viewport" });
    }
    return this.#snapshotIn(context, { ...options, root: local });
  }

  async #findIn(context, query, options) {
    const results = [];
    const own = await this.#libAt(context, "find", query, { limit: options.limit ?? 15 });
    if (!own.startsWith("no match")) results.push(...own.split("\n").map((line) => prefixRefs(line, context.prefix)));
    if (context.depth >= 3) return results;
    const frames = await this.#libAt(context, "crossFrames").catch(() => []);
    const nested = await Promise.all(
      frames.map((frame) =>
        this.#childContext(context, frame.ref)
          .then((child) => this.#findIn(child, query, options))
          .catch(() => []),
      ),
    );
    return [...results, ...nested.flat()];
  }

  async settle({ quiet = 120, max = 1_000 } = {}) {
    const deadline = Date.now() + max;
    let last = await this._lib("mutationCount").catch(() => null);
    let quietSince = Date.now();
    while (Date.now() < deadline) {
      await this._tick();
      await sleep(25);
      const count = await this._lib("mutationCount").catch(() => null);
      if (count !== last) {
        last = count;
        quietSince = Date.now();
      } else if (Date.now() - quietSince >= quiet) {
        return true;
      }
    }
    return false;
  }

  async table(selector, options = {}) {
    await this.#attach();
    await this._tick();
    if (!selector) return this._lib("tableText", options);
    const target = await this.#target(selector, { timeout: 5_000, visibleOnly: false });
    return this.#describeIn(target.context, await this.#libAt(target.context, "tableText", { ...options, ref: target.ref }));
  }

  async links(query = "", options = {}) {
    await this.#attach();
    await this._tick();
    return this._lib("linkList", { ...options, query });
  }

  async section(query, options = {}) {
    await this.#attach();
    await this._tick();
    return this._lib("sectionText", query, options);
  }

  async _notices() {
    return this._lib("notices").catch(() => []);
  }

  async find(query, options = {}) {
    await this.#attach();
    await this._tick();
    const results = await this.#findIn(ROOT_CONTEXT, query, options);
    return results.length ? results.join("\n") : `no match for "${query}"`;
  }

  async #pdfText(maxChars) {
    const url = await this.url();
    const file = path.join(STATE_DIR, "pdf", `${Date.now()}-${this.label}.pdf`);
    await this.fetch(url, { saveAs: file });
    const [command, args] =
      process.platform === "darwin"
        ? [
            "osascript",
            [
              "-l",
              "JavaScript",
              "-e",
              'ObjC.import("PDFKit"); function run(argv) { const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(argv[0])); return doc.isNil() ? "" : ObjC.unwrap(doc.string); }',
              file,
            ],
          ]
        : ["pdftotext", ["-enc", "UTF-8", file, "-"]];
    try {
      const { stdout } = await run(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).catch((error) => {
        if (error.code === "ENOENT") throw new Error("Reading a PDF on Linux needs pdftotext. Install poppler-utils.");
        throw error;
      });
      const value = stdout.replace(/\n{3,}/g, "\n\n").trim();
      return value.length > maxChars ? `${value.slice(0, maxChars)}\n… truncated (${value.length} chars total)` : value;
    } finally {
      await fs.rm(file, { force: true });
    }
  }

  async #googleExport(maxChars) {
    const url = new URL(await this.url());
    if (url.hostname !== "docs.google.com") return null;
    const match = url.pathname.match(/^\/(document|spreadsheets|presentation)\/d\/([\w-]+)/);
    if (!match) return null;
    const [, kind, id] = match;
    const gid = url.searchParams.get("gid") ?? url.hash.match(/gid=(\d+)/)?.[1];
    const exportUrl =
      kind === "spreadsheets"
        ? `/spreadsheets/d/${id}/export?format=csv${gid ? `&gid=${gid}` : ""}`
        : `/${kind}/d/${id}/export?format=txt`;
    const response = await this.fetch(exportUrl).catch(() => null);
    if (!response?.ok) return null;
    const value = response.body.replace(/\r\n/g, "\n").trim();
    return value.length > maxChars ? `${value.slice(0, maxChars)}\n… truncated (${value.length} chars total)` : value;
  }

  async text(options = {}) {
    await this.#attach();
    await this._tick();
    if (!options.frame && !options.selector) {
      const exported = await this.#googleExport(options.maxChars ?? 8_000).catch(() => null);
      if (exported !== null) return exported;
    }
    if (!options.frame && !options.selector && (await this.#evaluateExpression("document.contentType").catch(() => "")) === "application/pdf") {
      return this.#pdfText(options.maxChars ?? 8_000);
    }
    const { frame, selector, ...rest } = options;
    let context = frame ? await this.#frameOf(frame) : ROOT_CONTEXT;
    if (selector) {
      const { path, local } = splitFrameSelector(selector);
      context = await this.#frameContext(path);
      const refMatch = local.match(/^(?:@|ref=)(\d+)$/);
      if (refMatch && (await this.#libAt(context, "refIsCrossFrame", Number(refMatch[1])))) {
        context = await this.#childContext(context, Number(refMatch[1]));
      } else {
        const target = await this.#target(selector, { timeout: 1_000, visibleOnly: false });
        context = target.context;
        rest.ref = target.ref;
      }
    }
    const expression = `(() => {
      const body = ${libraryPrelude()}.text(${JSON.stringify(rest)});
      try {
        return { body, editors: ${editorPrelude()}.codeEditors() };
      } catch {
        return { body, editors: [] };
      }
    })()`;
    const { body, editors } = await this.#evaluateExpression(expression, scopeOf(context));
    if (!editors.length || rest.ref !== undefined) return body;
    const maxChars = rest.maxChars ?? 8_000;
    const sections = editors.map(({ kind, value }, index) => {
      const lines = value.split("\n").length;
      const shown = value.length > maxChars ? `${value.slice(0, maxChars)}\n… truncated (${value.length} chars total)` : value;
      return `--- ${kind} editor ${index + 1}/${editors.length}, ${lines} lines ---\n${shown}`;
    });
    return [body, ...sections].join("\n\n");
  }

  async #target(selector, { timeout, visibleOnly = true }) {
    if (!String(selector ?? "").trim()) throw fatal(new Error("Empty selector. Pass a ref like @12 or a selector."));
    await this.#attach();
    await this._tick();
    const { path, local } = splitFrameSelector(selector);
    return poll(
      async () => {
        const context = await this.#frameContext(path);
        try {
          const { ref, description } = await this.#libAt(context, "resolve", local, { visibleOnly });
          return { context, ref, description: this.#describeIn(context, description) };
        } catch (error) {
          if (/matches \d+ elements|stale or unknown|Cannot parse/.test(error.message)) throw fatal(new Error(this.#describeIn(context, error.message)));
          if (path.length || !/matches no element|and no visible one/.test(error.message) || /^(?:@|ref=)/.test(local.trim())) throw error;
          const found = await this.#resolveInFrames(context, local, visibleOnly, 2);
          if (found.length === 1) return found[0];
          if (found.length > 1) {
            throw fatal(new Error(`Selector ${selector} matches elements in ${found.length} frames:\n${found.map((item) => `  ${item.description}`).join("\n")}`));
          }
          throw error;
        }
      },
      { timeout, message: `Could not find ${selector} within ${timeout}ms` },
    );
  }

  async #resolveInFrames(context, local, visibleOnly, depth) {
    if (!depth) return [];
    const frames = await this.#libAt(context, "crossFrames", { visibleOnly: true }).catch(() => []);
    const results = await Promise.all(
      frames.map(async (frame) => {
        const child = await this.#childContext(context, frame.ref).catch(() => null);
        if (!child) return [];
        try {
          const { ref, description } = await this.#libAt(child, "resolve", local, { visibleOnly });
          return [{ context: child, ref, description: this.#describeIn(child, description) }];
        } catch (error) {
          if (/matches \d+ elements/.test(error.message)) throw fatal(new Error(this.#describeIn(child, error.message)));
          return this.#resolveInFrames(child, local, visibleOnly, depth - 1);
        }
      }),
    );
    return results.flat();
  }

  async #pointOf(target, { force = false, timeout = 5_000 } = {}) {
    const deadline = Date.now() + Math.min(timeout, 2_000);
    const { context, ref } = target;
    let point;
    while (true) {
      point = await this.#libAt(context, "actionPoint", ref);
      if (!point.covered || force) break;
      if (Date.now() >= deadline) {
        throw new Error(
          `${this.#describeIn(context, point.description)} is covered by ${this.#describeIn(context, point.covered)}. Close the overlay first, or pass { force: true }.`,
        );
      }
      await sleep(150);
    }
    const fresh = context.depth ? await this.#frameContext(pathOf(context)) : context;
    return {
      ...point,
      x: point.x + fresh.offset.x,
      y: point.y + fresh.offset.y,
      description: this.#describeIn(context, point.description),
      ref,
      context,
      input: fresh.input,
    };
  }

  async #actionPoint(selector, options = {}) {
    const target = await this.#target(selector, { timeout: options.timeout ?? 5_000 });
    return this.#pointOf(target, options);
  }

  async #receipt(action, description, work) {
    const downloads = [];
    const stopDownloads = this.#bridge.on((message) => {
      if (message.type === "download" && message.event === "created") downloads.push(message.item.finalUrl || message.item.url);
    });
    const popups = [];
    const stopWatching = this.#task._watchPopups(this, (page) => popups.push({ label: page.label, tabId: page.tabId }));
    let dialog = null;
    let waiter;
    const dialogOpened = new Promise((resolve) => {
      waiter = resolve;
      this.#dialogWaiters.add(waiter);
    });
    let trapped = null;
    try {
      if (this.openedBy === "user" && (this.#popupTrap || !(await this.#tab()).active || (await this.#bridge.emulated?.()))) {
        trapped = await this.#evaluateExpression(POPUP_TRAP, { timeout: 2_000 }).then(() => [], () => null);
        if (trapped) this.#popupTrap = true;
      }
      const outcome = work();
      outcome.catch(() => {});
      const first = await Promise.race([outcome.then(() => "done"), dialogOpened.then(() => "dialog")]);
      if (first === "dialog") dialog = this.#dialog;
      else {
        await outcome;
        if (this.openedBy === "user") await sleep(30);
      }
      if (!dialog && this.#dialog) dialog = this.#dialog;
      if (trapped && !dialog) trapped = await this.#takePopupTrap(popups);
    } finally {
      this.#dialogWaiters.delete(waiter);
      stopWatching();
      stopDownloads();
    }
    const shim = await this._takeShim();
    const { dialogs, events } = shim;
    const navigated = await this.#openPopups(trapped ?? shim.opens, popups, events, Boolean(trapped));
    if (navigated) await this.waitForLoadState("load", { timeout: 15_000 }).catch(() => {});
    return { action, target: description, popups, dialog, dialogs, navigated, downloads, blocked: events };
  }

  async #takePopupTrap(popups) {
    try {
      const opens = await this.#evaluateExpression(TAKE_POPUP_TRAP, { timeout: 2_000 });
      this.#popupTrap = false;
      if (!popups.length && opens.some((open) => open.kind === "window.open")) await sleep(300);
      return popups.length ? opens.filter((open) => open.kind !== "window.open") : opens;
    } catch {
      return [];
    }
  }

  async #openPopups(opens, popups, events, trapped) {
    let navigated = null;
    for (const open of opens) {
      if (open.kind === "form") {
        navigated = open.url;
        continue;
      }
      if (!open.url || open.url === "about:blank") continue;
      if (!/^https?:/i.test(open.url)) {
        events.push({ kind: "external link", detail: open.url });
        continue;
      }
      const opener = open.kind === "window.open" ? { tabId: this.tabId, stubId: open.id } : null;
      const page = await this.#task.newPage({ url: open.url, opener, openerTabId: trapped ? this.tabId : null });
      this.#task._announcePopup(this, page);
      popups.push({ label: page.label, tabId: page.tabId, via: open.kind });
    }
    return navigated;
  }

  async #clickTarget(target, { button = "left", clickCount = 1, delay = 0, force = false, modifiers = [], timeout = 5_000, label } = {}) {
    const point = await this.#pointOf(target, { force, timeout });
    const receipt = await this.#receipt("click", point.description, () =>
      this.mouse.click(point.x, point.y, { button, clickCount, delay, modifiers, label: label ?? `click ${point.description}`, input: point.input }),
    );
    if (point.disabled) receipt.disabled = true;
    return receipt;
  }

  async click(selector, options = {}) {
    const target = await this.#target(selector, { timeout: options.timeout ?? 5_000 });
    return this.#clickTarget(target, options);
  }

  async dblclick(selector, options = {}) {
    return this.click(selector, { ...options, clickCount: 2 });
  }

  async hover(selector, { force = false, timeout = 5_000, label } = {}) {
    const point = await this.#actionPoint(selector, { force, timeout });
    await this.mouse.move(point.x, point.y, { steps: 3, label: label ?? `hover ${point.description}`, input: point.input });
    return { action: "hover", target: point.description };
  }

  async #focusTarget(target) {
    const { context, ref } = target;
    if (context.depth) {
      const path = pathOf(context);
      for (let index = 0; index < path.length; index++) {
        const owner = await this.#frameContext(path.slice(0, index));
        await this.#libAt(owner, "focus", path[index]).catch(() => {});
      }
      const typed = await this.#withElement(
        context,
        ref,
        '(element.isContentEditable || element.tagName === "TEXTAREA" || (element.tagName === "INPUT" && !["button", "submit", "reset", "image", "checkbox", "radio", "file", "range", "color"].includes(element.type)))',
      );
      if (typed) {
        const point = await this.#pointOf(target, { force: true });
        await this.mouse.click(point.x, point.y, { label: false, input: point.input });
      }
    }
    return this.#describeIn(context, await this.#libAt(context, "focus", ref));
  }

  async focus(selector, { timeout = 5_000 } = {}) {
    return this.#focusTarget(await this.#target(selector, { timeout }));
  }

  async fill(selector, value, options = {}) {
    try {
      return await this.#fillOnce(selector, value, options);
    } catch (error) {
      const words = String(selector).trim().match(/^text=([^"'\]]+)$/)?.[1];
      if (!words || !/is not editable|is not a select/.test(error.message)) throw error;
      return this.#fillOnce(`role=textbox[name*="${words.trim()}"]`, value, options).catch(() => {
        throw error;
      });
    }
  }

  async #fillOnce(selector, value, { timeout = 5_000 } = {}) {
    const text = String(value);
    const target = await this.#target(selector, { timeout });
    const { context } = target;
    const valueInput = await this.#withElement(
      context,
      target.ref,
      '(element.tagName === "INPUT" && ["range", "color", "date", "time", "month", "week", "datetime-local"].includes(element.type))',
    );
    if (context.depth && !valueInput) await this.#focusTarget(target);
    const editor = await this.#withElement(
      context,
      target.ref,
      "(() => { const found = editors.prepare(element); return found && { kind: found.kind, api: found.api, x: found.x, y: found.y, description: lib.describe(found.root) }; })()",
    );
    if (editor) return this.#fillEditor(context, editor, text);
    const { kind, ref, x, y } = await this.#libAt(context, "prepareFill", target.ref);
    this._showCursor(x + context.offset.x, y + context.offset.y, `fill ${target.description}`);
    if (kind === "value") return this.#receipt("fill", target.description, () => this.#libAt(context, "fillValue", ref, text));
    const receipt = await this.#receipt("fill", target.description, async () => {
      if (text === "") {
        await this.keyboard.press("Backspace");
      } else {
        await this.cdp("Input.insertText", { text });
      }
      const actual = await this.#libAt(context, "valueOf", ref);
      if (kind === "input" && actual !== text) await this.#libAt(context, "forceValue", ref, text);
    });
    if (kind === "contenteditable" && text) {
      const normalize = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
      const actual = normalize(await this.#libAt(context, "valueOf", ref));
      if (!actual.includes(normalize(text))) receipt.warning = `${target.description} holds ${JSON.stringify(actual.slice(0, 120))} after fill`;
    }
    return receipt;
  }

  async #fillEditor(context, editor, text) {
    const ref = Number(/^@(\d+)/.exec(editor.description)[1]);
    const description = this.#describeIn(context, editor.description);
    const label = `${editor.kind} editor ${description}`;
    this._showCursor(editor.x + context.offset.x, editor.y + context.offset.y, `fill ${label}`);
    const receipt = await this.#receipt("fill", label, async () => {
      if (editor.api) {
        const result = await this.#withElement(context, ref, `editors.setValue(element, ${JSON.stringify(text)})`);
        if (result.ok) return;
      }
      await this.keyboard.press(process.platform === "darwin" ? "Meta+a" : "Control+a");
      if (text === "") await this.keyboard.press("Backspace");
      else await this.cdp("Input.insertText", { text });
    });
    const actual = await this.#withElement(context, ref, "editors.getValue(element)");
    const expected = text.replace(/\r\n?/g, "\n").replace(/ /g, " ");
    if (actual !== expected) {
      const shown = actual === null ? "nothing readable" : JSON.stringify(actual.length > 120 ? `${actual.slice(0, 119)}…` : actual);
      receipt.warning = `${label} holds ${shown} after fill`;
    }
    return { ...receipt, editor: editor.kind };
  }

  async press(selector, key, options = {}) {
    if (key === undefined) {
      await this.keyboard.press(selector, options);
      return { action: "press", target: null };
    }
    const target = await this.#target(selector, { timeout: options.timeout ?? 5_000 });
    const description = await this.#focusTarget(target);
    return this.#receipt("press", description, () => this.keyboard.press(key, options));
  }

  async check(selector, checked = true, options = {}) {
    const target = await this.#target(selector, { timeout: options.timeout ?? 5_000 });
    const state = () => this.#libAt(target.context, "checkedState", target.ref);
    const before = await state();
    if (before.checked === checked) return { action: "check", target: this.#describeIn(target.context, before.control), changed: false };
    const receipt = await this.#clickTarget(target, options);
    const after = await state();
    const control = this.#describeIn(target.context, after.control);
    if (after.checked !== checked) throw new Error(`${control} did not become ${checked ? "checked" : "unchecked"} after clicking ${target.description}.`);
    return { ...receipt, action: "check", target: control, changed: true };
  }

  async uncheck(selector, options = {}) {
    return this.check(selector, false, options);
  }

  async selectOption(selector, values, { timeout = 5_000 } = {}) {
    const target = await this.#target(selector, { timeout });
    return this.#libAt(target.context, "selectOption", target.ref, values);
  }

  async setInputFiles(selector, files, { timeout = 5_000 } = {}) {
    const list = (Array.isArray(files) ? files : [files]).map((file) => path.resolve(file));
    for (const file of list) await fs.access(file);
    const target = await this.#target(selector, { timeout, visibleOnly: false });
    const inputRef = await this.#libAt(target.context, "fileInput", target.ref);
    const objectId = await this.#objectIdAt(target.context, inputRef);
    await this.cdp("DOM.setFileInputFiles", { files: list, objectId }, { sessionId: target.context.sessionId });
    return { action: "setInputFiles", target: target.description, files: list };
  }

  async waitForFileChooser({ timeout = 30_000 } = {}) {
    await this.cdp("Page.setInterceptFileChooserDialog", { enabled: true });
    try {
      const event = await this.#waitForCdpEvent("Page.fileChooserOpened", { timeout });
      return {
        mode: event.mode,
        setFiles: async (files) => {
          const list = (Array.isArray(files) ? files : [files]).map((file) => path.resolve(file));
          for (const file of list) await fs.access(file);
          await this.cdp("DOM.setFileInputFiles", { files: list, backendNodeId: event.backendNodeId });
          if (this.openedBy === "user") await this.cdp("Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => {});
          return { files: list, dialog: this.#dialog };
        },
      };
    } catch (error) {
      if (this.openedBy === "user") await this.cdp("Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => {});
      throw error;
    }
  }

  async dragAndDrop(source, target, { steps = 12, force = false, timeout = 5_000 } = {}) {
    const sourceTarget = await this.#target(source, { timeout });
    await this.#pointOf(sourceTarget, { force, timeout });
    const to = await this.#actionPoint(target, { force: true, timeout });
    const from = await this.#pointOf(sourceTarget, { force: true, timeout });
    if (from.input !== ROOT_INPUT || to.input !== ROOT_INPUT) {
      await this.mouse.move(from.x, from.y, { label: `drag ${from.description}`, input: from.input });
      await this.mouse.down();
      await this.mouse.move(to.x, to.y, { steps, label: `drop on ${to.description}`, input: to.input });
      await this.mouse.up();
      return { action: "dragAndDrop", source: from.description, target: to.description, mode: "pointer" };
    }
    const draggable = await this.#withElement(
      sourceTarget.context,
      sourceTarget.ref,
      "Boolean(element.closest(\"[draggable=true]\") || (element.closest(\"a[href], img\") && !element.closest(\"[draggable=false]\")))",
    );
    const drag = await html5Drag(this, from, to, {
      steps,
      draggable,
      labels: { from: `drag ${from.description}`, to: `drop on ${to.description}` },
    });
    return { action: "dragAndDrop", source: from.description, target: to.description, mode: drag.intercepted ? "html5" : "pointer" };
  }

  async scroll(deltaY, { deltaX = 0, x, y, selector, label } = {}) {
    let context = ROOT_CONTEXT;
    let ref = null;
    if (selector) {
      const target = await this.#target(selector, { timeout: 5_000 });
      const point = await this.#pointOf(target, { force: true });
      ({ context, ref } = target);
      x = point.x;
      y = point.y;
    } else if (x === undefined || y === undefined) {
      const size = await this.evaluate("[innerWidth, innerHeight]");
      x = Math.round(size[0] / 2);
      y = Math.round(size[1] / 2);
    }
    const localX = x - context.offset.x;
    const localY = y - context.offset.y;
    const before = await this.#libAt(context, "scrollState", localX, localY, ref);
    await this.mouse.move(x, y, { label: false });
    await this.mouse.wheel(deltaX, deltaY, { label: label ?? "scroll" });
    let after = await this.#libAt(context, "scrollState", localX, localY, ref);
    if (after.top === before.top && after.left === before.left && (deltaY || deltaX)) {
      after = await this.#libAt(context, "scrollByProgram", localX, localY, ref, deltaX, deltaY);
    }
    return { scroller: this.#describeIn(context, after.name), scrollY: after.top, scrollX: after.left, height: after.height, view: after.view };
  }

  async seek(target, options = {}) {
    try {
      return await this.#seekScroll(target, options);
    } catch (error) {
      if (options.container || !/Found no scrollable|reached the end/.test(error.message)) throw error;
      const found = await this.#seekPages(target, options);
      if (found) return found;
      throw error;
    }
  }

  async #seekPages(target, { maxPages = 30 } = {}) {
    for (let page = 1; page <= maxPages; page++) {
      const found = await this._lib("seekFind", target);
      if (found) return page === 1 ? found : `${found} (page ${page})`;
      const next = await this._lib("nextPageControl");
      if (!next) return null;
      await this.click(`@${next}`);
      await this.settle();
    }
    return null;
  }

  async #seekScroll(target, { container, max = 400, timeout = 30_000, idle = 2_000, direction = "down" } = {}) {
    const sign = direction === "up" ? -1 : 1;
    const deadline = Date.now() + timeout;
    const probe = (scroller = null, advance = 0) => this._lib("seekProbe", target, { container, scroller, advance });
    const atEdge = (state) => (sign > 0 ? state.top >= state.max - 2 : state.top <= 1);
    let state = await probe();
    let wheel = false;
    let scrolled = false;
    let steps = 0;
    while (!state.found || scrolled) {
      if (state.found) {
        await this._frame();
        scrolled = false;
        state = await probe(state.scroller);
        continue;
      }
      if (atEdge(state)) {
        const grown = await this.#seekMore(state, probe, Math.min(idle, deadline - Date.now()));
        if (!grown) throw new Error(`No match for ${target} in ${state.name} after ${steps} scroll steps: reached the ${sign > 0 ? "end" : "top"}.`);
        state = grown;
        if (state.found) break;
        if (Date.now() >= deadline) throw new Error(`No match for ${target} in ${state.name} after ${steps} scroll steps (at y=${state.top}/${state.max}).`);
        continue;
      }
      if (steps >= max || Date.now() >= deadline) {
        throw new Error(`No match for ${target} in ${state.name} after ${steps} scroll steps (at y=${state.top}/${state.max}).`);
      }
      steps++;
      if (!wheel) {
        const next = await probe(state.scroller ?? null, sign);
        if (next.found) {
          state = next;
          continue;
        }
        if (next.after !== next.top) {
          scrolled = steps % 4 !== 0;
          if (!scrolled) await this._frame();
          state = { ...next, top: next.after };
          continue;
        }
        wheel = true;
      }
      if (this.mouse.x !== state.x || this.mouse.y !== state.y) {
        await this.mouse.move(state.x, state.y, { label: `seek ${target}` });
      }
      await this.mouse.wheel(0, sign * state.step);
      const next = await probe(state.scroller);
      if (!next.found && next.top === state.top) throw new Error(`Cannot scroll ${state.name} (stuck at y=${next.top}/${next.max}). Pass a container selector.`);
      state = next;
    }
    return state.found;
  }

  async #seekMore(state, probe, wait) {
    const until = Date.now() + Math.max(0, wait);
    do {
      await this._frame();
      const next = await probe(state.scroller);
      if (next.found || next.height > state.height + 2 || next.max > state.max + 2) return next;
      await sleep(80);
    } while (Date.now() < until);
    return null;
  }

  async screenshot({ path: filePath, fullPage = false, selector, scale = "css", timeout = 15_000 } = {}) {
    const [, metrics, [ratio, innerWidth]] = await Promise.all([
      this._lib("hideCursor").catch(() => {}),
      this.cdp("Page.getLayoutMetrics"),
      this.evaluate("[devicePixelRatio, innerWidth]"),
    ]);
    let clip = null;
    if (selector) {
      const target = await this.#target(selector, { timeout: 5_000 });
      const rect = await this.#libAt(target.context, "rectOf", target.ref);
      const fresh = target.context.depth ? await this.#frameContext(pathOf(target.context)) : target.context;
      const { cssVisualViewport: current } = await this.cdp("Page.getLayoutMetrics");
      clip = { x: current.pageX + rect.x + fresh.offset.x, y: current.pageY + rect.y + fresh.offset.y, width: rect.width, height: rect.height };
    } else if (fullPage) {
      clip = { x: 0, y: 0, width: metrics.cssContentSize.width, height: metrics.cssContentSize.height };
    }
    if (clip) {
      clip = {
        x: Math.floor(clip.x),
        y: Math.floor(clip.y),
        width: Math.max(1, Math.floor(clip.width)),
        height: Math.max(1, Math.floor(clip.height)),
        scale: 1,
      };
    }
    const width = clip ? clip.width : innerWidth;
    const png = Boolean(filePath && /\.png$/i.test(filePath));
    const format = png ? { format: "png" } : { format: "jpeg", quality: 80 };
    let data;
    try {
      ({ data } = await this.cdp(
        "Page.captureScreenshot",
        { ...format, ...(clip ? { clip, captureBeyondViewport: true } : {}) },
        { timeout },
      ));
    } catch (error) {
      if (/timed out/.test(error.message)) {
        throw new Error(
          `Screenshot of page ${this.label} timed out. Call await page.bringToFront() and retry.`,
        );
      }
      throw error;
    }
    const target = filePath ?? path.join(SCREENSHOT_DIR, `${new Date().toISOString().replace(/[:.]/g, "-")}-${this.label}.jpg`);
    await fs.mkdir(path.dirname(target), { recursive: true });
    if (!data) throw new Error(`Screenshot of page ${this.label} came back empty.`);
    await fs.writeFile(target, Buffer.from(data, "base64"));
    if (scale === "css" && ratio !== 1) {
      await run("sips", ["--resampleWidth", String(width), target], { encoding: "utf8" }).catch(() => {});
    }
    if (!filePath) await pruneScreenshots().catch(() => {});
    return target;
  }

  async bringToFront() {
    await this.#bridge.call("tabs.update", this.tabId, { active: true });
    this.#hidden = null;
    await sleep(200);
  }

  async #frameSessions() {
    const sessions = await this.#bridge.call("host.sessions", this.tabId).catch(() => []);
    return sessions.filter((session) => session.type === "iframe").map((session) => session.sessionId);
  }

  async #inProcessFrames(sessionId) {
    const { frameTree } = await this.cdp("Page.getFrameTree", {}, { sessionId, timeout: 2_000 });
    const frameIds = [];
    const visit = (tree) => {
      for (const child of tree.childFrames ?? []) {
        frameIds.push(child.frame.id);
        visit(child);
      }
    };
    visit(frameTree);
    const scopes = await Promise.all(
      frameIds.map(async (frameId) => {
        const { backendNodeId } = await this.cdp("DOM.getFrameOwner", { frameId }, { sessionId, timeout: 2_000 });
        const { node } = await this.cdp("DOM.describeNode", { backendNodeId }, { sessionId, timeout: 2_000 });
        return node.contentDocument ? this.#inProcessScope(sessionId, node) : null;
      }).map((scope) => scope.catch(() => null)),
    );
    return scopes.filter(Boolean);
  }

  async #shimScopes() {
    const sessions = [null, ...(await this.#frameSessions())];
    const nested = await Promise.all(sessions.map((sessionId) => this.#inProcessFrames(sessionId).catch(() => [])));
    return [...sessions.map((sessionId) => ({ sessionId, contextId: null })), ...nested.flat()];
  }

  async _takeShim() {
    if (this.openedBy === "user" || !this.#attached) return { dialogs: [], opens: [], events: [] };
    const expression =
      "(() => { const s = globalThis.__arcShim; if (!s) return { dialogs: [], opens: [], events: [] }; s.dialogs.policy = null; return { dialogs: s.dialogs.log.splice(0), opens: s.opens.splice(0), events: (s.events ?? []).splice(0) }; })()";
    const scopes = await this.#shimScopes();
    const results = await Promise.all(
      scopes.map((scope) => this.#evaluateExpression(expression, { timeout: 2_000, ...scope }).catch(() => ({ dialogs: [], opens: [], events: [] }))),
    );
    const native = await this.#bridge.call("host.handledDialogs", this.tabId).catch(() => []);
    const fileChoosers = native.filter((entry) => entry.type === "filechooser").map(() => ({ kind: "file chooser", detail: "use `upload <sel> <path>` instead" }));
    return {
      dialogs: [...results.flatMap((result) => result.dialogs), ...native.filter((entry) => entry.type !== "filechooser")],
      opens: results.flatMap((result) => result.opens),
      events: [...results.flatMap((result) => result.events ?? []), ...fileChoosers],
    };
  }

  async #handleDialog(params) {
    await this.#attach();
    if (this.#dialog) {
      await this.#bridge.call("debugger.send", this.tabId, "Page.handleJavaScriptDialog", params);
      this.#dialog = null;
      if (this.openedBy === "user") await this.#releasePopupTrap();
      return "answered";
    }
    if (this.openedBy === "user") throw new Error(`No dialog is open on page ${this.label}.`);
    const policy = JSON.stringify({ accept: params.accept, text: params.promptText });
    const expression = `(() => { if (!globalThis.__arcShim) return false; globalThis.__arcShim.dialogs.policy = ${policy}; return true; })()`;
    const scopes = await this.#shimScopes();
    await Promise.all(scopes.map((scope) => this.#evaluateExpression(expression, { timeout: 2_000, ...scope }).catch(() => false)));
    return "armed";
  }

  async #releasePopupTrap() {
    const popups = [];
    const stop = this.#task._watchPopups(this, (page) => popups.push(page));
    try {
      await sleep(50);
      const opens = await this.#takePopupTrap(popups);
      await this.#openPopups(opens, popups, [], true);
    } finally {
      stop();
    }
  }

  async acceptDialog(promptText) {
    return this.#handleDialog({ accept: true, promptText });
  }

  async dismissDialog() {
    return this.#handleDialog({ accept: false });
  }

  async fetch(url, { method = "GET", headers, body, credentials = "same-origin", timeout = 30_000, saveAs } = {}) {
    const response = await this.evaluate(
      async ({ url, init, binary, timeout }) => {
        const result = await fetch(url, { ...init, signal: AbortSignal.timeout(timeout) });
        let payload;
        if (binary) {
          const bytes = new Uint8Array(await result.arrayBuffer());
          let text = "";
          for (let index = 0; index < bytes.length; index += 0x8000) {
            text += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
          }
          payload = btoa(text);
        } else {
          payload = await result.text();
        }
        return {
          ok: result.ok,
          status: result.status,
          statusText: result.statusText,
          url: result.url,
          headers: Object.fromEntries(result.headers),
          body: payload,
        };
      },
      { url, init: { method, headers, body, credentials }, binary: Boolean(saveAs), timeout },
      { timeout: timeout + 5_000 },
    );
    if (saveAs) {
      if (!response.ok) throw new Error(`Fetch of ${response.url || url} returned HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}; nothing was saved.`);
      const target = path.resolve(saveAs);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, Buffer.from(response.body, "base64"));
      return { ...response, body: undefined, savedTo: target };
    }
    return response;
  }

  async close() {
    if (this.openedBy === "user") await this._detach();
    await this.#bridge.call("tabs.remove", this.tabId).catch(() => {});
    this.#task._forget(this.label);
  }
}
