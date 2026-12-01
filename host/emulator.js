import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { pageRuntime } from "./runtime.js";
import { virtualViewport } from "./viewport.js";
import { serializePage, renderMirror } from "./mirror.js";

const run = promisify(execFile);
const RUNTIME_KEY = `__claude4arcRuntime:${createHash("sha1").update(String(pageRuntime)).digest("hex").slice(0, 10)}`;
const RUNTIME = `(globalThis[${JSON.stringify(RUNTIME_KEY)}] ?? (Object.defineProperty(globalThis, ${JSON.stringify(RUNTIME_KEY)}, { value: (${pageRuntime})(), configurable: true }), globalThis[${JSON.stringify(RUNTIME_KEY)}]))`;
const CHUNK = 512 * 1024;
const NAVIGATE_WAIT_MS = 15_000;
const LOAD_FAILED = "Search could not load the page: the site is unreachable, refused the connection, or was blocked";
const MIME = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".pdf": "application/pdf", ".txt": "text/plain", ".csv": "text/csv", ".json": "application/json", ".zip": "application/zip", ".svg": "image/svg+xml" };
const NOOP = new Set([
  "Page.enable",
  "Page.disable",
  "Runtime.enable",
  "Runtime.disable",
  "Runtime.terminateExecution",
  "Target.setAutoAttach",
  "Emulation.setFocusEmulationEnabled",
  "Page.setInterceptFileChooserDialog",
  "Input.setInterceptDrags",
  "Network.enable",
  "DOM.enable",
]);

const wrap = (body) => `async () => {
  const runtime = ${RUNTIME};
  try {
    runtime.catchUp();
${body}
  } catch (error) {
    return { claude4arc: true, ...runtime.fail(error) };
  }
}`;

const evaluation = (expression, byValue, group) =>
  wrap(`    const value = await (${expression}
);
    return { claude4arc: true, result: runtime.remote(value, ${byValue}, ${JSON.stringify(group ?? null)}) };`);

const statements = (expression, byValue, group) =>
  wrap(`    const value = await (0, eval)(${JSON.stringify(expression)});
    return { claude4arc: true, result: runtime.remote(value, ${byValue}, ${JSON.stringify(group ?? null)}) };`);

const block = (head, tail, byValue, group) =>
  wrap(`    const value = await (async () => {
${head}
${tail === null ? "" : `return (${tail}\n);`}
    })();
    return { claude4arc: true, result: runtime.remote(value, ${byValue}, ${JSON.stringify(group ?? null)}) };`);

const skipQuoted = (code, start, quote) => {
  for (let index = start + 1; index < code.length; index++) {
    if (code[index] === "\\") index++;
    else if (code[index] === quote) return index;
    else if (quote === "/" && code[index] === "[") {
      while (index < code.length && code[index] !== "]") index += code[index] === "\\" ? 2 : 1;
    }
  }
  return code.length;
};

const statementCuts = (code) => {
  const cuts = [];
  let depth = 0;
  let significant = "";
  for (let index = 0; index < code.length; index++) {
    const char = code[index];
    if (char === "/" && code[index + 1] === "/") {
      const end = code.indexOf("\n", index);
      index = end < 0 ? code.length : end - 1;
      continue;
    }
    if (char === "/" && code[index + 1] === "*") {
      const end = code.indexOf("*/", index + 2);
      index = end < 0 ? code.length : end + 1;
      continue;
    }
    if (char === '"' || char === "'" || char === "`" || (char === "/" && (!significant || "(,=:[!&|?{};+-*%<>~^".includes(significant)))) {
      index = skipQuoted(code, index, char);
      significant = char;
      continue;
    }
    if ("([{".includes(char)) depth++;
    if (")]}".includes(char)) depth--;
    if (depth === 0 && (char === ";" || char === "\n" || char === "}")) cuts.push(index + 1);
    if (!/\s/.test(char)) significant = char;
  }
  return cuts.filter((cut) => code.slice(cut).trim()).reverse().slice(0, 3);
};

const call = (body) => wrap(`    return { claude4arc: true, result: await (async () => { ${body} })() };`);

export function createEmulator({ callExtension, emit, log }) {
  const tabs = new Map();
  let nextScript = 1;
  let nextLoader = 1;
  let webNavigation = false;

  const state = (tabId) => {
    let entry = tabs.get(tabId);
    if (!entry) {
      entry = { scripts: new Map(), url: null, bindings: new Set(), sessions: new Map() };
      tabs.set(tabId, entry);
    }
    return entry;
  };

  const frameId = (tabId) => `claude4arc-frame-${tabId}`;

  const event = (tabId, method, params = {}) => emit({ type: "event", tabId, method, params });

  async function runSource(tabId, source, frame = 0) {
    const deadline = Date.now() + 8_000;
    for (;;) {
      const reply = await callExtension("page.run", [{ tabId, frameIds: [frame] }, source, "MAIN"]).catch((error) => {
        if (/Could not execute script|frame|loading/i.test(error.message)) return null;
        throw error;
      });
      if (reply?.claude4arc) return reply;
      const failed = tabs.get(tabId)?.failed;
      if (failed && frame === 0) throw new Error(`The tab shows Search's error page (${failed}). Use goto or reload.`);
      const tab = await callExtension("tabs.get", [tabId]);
      if (tab.status !== "loading" || Date.now() > deadline) throw new Error(`Page ${tabId} did not run the script (it may be loading or blocked)`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  async function page(tabId, body, frame = 0) {
    const reply = await runSource(tabId, call(body), frame);
    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? "Page script failed");
    return reply.result;
  }

  async function evaluate(tabId, params, frame) {
    const byValue = Boolean(params.returnByValue);
    const code = params.expression;
    const group = params.objectGroup;
    const attempts = [
      evaluation(code, byValue, group),
      statements(code, byValue, group),
      ...statementCuts(code).map((cut) => block(code.slice(0, cut), code.slice(cut).trim().replace(/;$/, ""), byValue, group)),
      block(code, null, byValue, group),
    ];
    const unparsed = (message) => /SyntaxError|Unexpected|parse|EvalError|unsafe-eval/i.test(message);
    let reply = null;
    let syntax = null;
    for (const source of attempts) {
      try {
        reply = await runSource(tabId, source, frame);
      } catch (error) {
        if (!unparsed(error.message)) throw error;
        if (/SyntaxError/.test(error.message)) syntax ??= error;
        continue;
      }
      const description = reply.exceptionDetails?.exception?.description ?? "";
      if (source === attempts[1] && /EvalError|unsafe-eval/.test(description)) {
        reply = null;
        continue;
      }
      break;
    }
    if (!reply) throw syntax ?? new Error("SyntaxError: the code does not parse (this site blocks eval, so the exact error is not available)");
    if (reply.exceptionDetails) return { result: { type: "object", subtype: "error" }, exceptionDetails: reply.exceptionDetails };
    return { result: reply.result };
  }

  async function callFunctionOn(tabId, params, frame) {
    const args = (params.arguments ?? []).map((arg) => (arg.objectId ? { objectId: arg.objectId } : { value: arg.value ?? null }));
    const body = `
      const target = ${params.objectId ? `runtime.objects.get(${JSON.stringify(params.objectId)})` : "globalThis"};
      if (target === undefined) throw new Error("Could not find object with given id");
      const args = ${JSON.stringify(args)}.map((arg) => ("objectId" in arg ? runtime.objects.get(arg.objectId) : arg.value));
      const value = await (${params.functionDeclaration}
).apply(target, args);
      return runtime.remote(value, ${Boolean(params.returnByValue)}, ${JSON.stringify(params.objectGroup ?? null)});`;
    const reply = await runSource(tabId, call(body), frame);
    if (reply.exceptionDetails) return { result: { type: "object", subtype: "error" }, exceptionDetails: reply.exceptionDetails };
    return { result: reply.result };
  }

  const sessionOf = (frame) => `claude4arc-frame:${frame}`;

  function frameOf(tabId, target) {
    if (typeof target !== "object" || !target.sessionId) return 0;
    const session = tabs.get(tabId)?.sessions.get(target.sessionId);
    if (!session) throw new Error("Session with given id not found.");
    return session.frame;
  }

  async function childFrame(tabId, frame, objectId) {
    const all = await callExtension("frames.list", [tabId]).catch(() => []);
    const children = (all ?? []).filter((item) => item.parentFrameId === frame && item.frameId !== frame);
    if (!children.length) return null;
    await Promise.all(children.map((child) => page(tabId, "return true;", child.frameId).catch(() => {})));
    const token = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const posted = await page(tabId, `return runtime.postToken(${JSON.stringify(objectId)}, ${JSON.stringify(token)});`, frame);
    if (!posted) return null;
    for (let attempt = 0; attempt < 10; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      for (const child of children) {
        const seen = await page(tabId, "return runtime.frameToken();", child.frameId).catch(() => null);
        if (seen === token) return child;
      }
    }
    return null;
  }

  const focusCache = new Map();

  async function keyFrame(tabId, frame) {
    for (let depth = 0; depth < 4; depth++) {
      const objectId = await page(tabId, "return runtime.focusedFrame();", frame).catch(() => null);
      if (!objectId) return frame;
      const key = `${tabId}:${frame}:${objectId}`;
      let child = focusCache.get(key);
      if (child === undefined) {
        child = (await childFrame(tabId, frame, objectId))?.frameId ?? null;
        focusCache.set(key, child);
      }
      if (child === null) return frame;
      frame = child;
    }
    return frame;
  }

  async function describeNode(tabId, params, frame) {
    if (!params.objectId) throw new Error("Search cannot describe nodes by id");
    const node = await page(tabId, `return runtime.node(${JSON.stringify(params.objectId)});`, frame);
    if (node.nodeName !== "IFRAME" && node.nodeName !== "FRAME") return { node };
    const child = await childFrame(tabId, frame, params.objectId);
    if (!child) return { node };
    const sessionId = sessionOf(child.frameId);
    state(tabId).sessions.set(sessionId, { sessionId, targetId: sessionId, type: "iframe", url: child.url, parent: frame ? sessionOf(frame) : null, frame: child.frameId });
    return { node: { ...node, frameId: sessionId } };
  }

  async function navigate(tabId, url) {
    const tab = await callExtension("tabs.get", [tabId]);
    const strip = (value) => String(value ?? "").split("#")[0];
    const sameDocument = tab.url && strip(tab.url) === strip(url) && url.includes("#") && tab.url !== url;
    const entry = state(tabId);
    entry.url = url;
    if (sameDocument) {
      await callExtension("tabs.update", [tabId, { url }]);
      return { frameId: frameId(tabId) };
    }
    const settled = new Promise((resolve) => {
      entry.committing = resolve;
      setTimeout(resolve, NAVIGATE_WAIT_MS);
    });
    await callExtension("tabs.update", [tabId, { url }]);
    const outcome = await settled;
    entry.committing = null;
    const result = { frameId: frameId(tabId), loaderId: `claude4arc-loader-${nextLoader++}` };
    return outcome?.error ? { ...result, errorText: outcome.error } : result;
  }

  async function capture(tabId, params) {
    const clip = params.clip;
    if (clip && clip.width <= 1 && clip.height <= 1) return { data: "" };
    const tab = await callExtension("tabs.get", [tabId]);
    const format = params.format === "png" ? "png" : "jpeg";
    const window = await callExtension("windows.getLastFocused", []).catch(() => null);
    if (tab.active && window?.id === tab.windowId && window?.focused !== false) {
      const options = format === "png" ? { format } : { format, quality: params.quality ?? 80 };
      const dataUrl = await callExtension("tabs.capture", [tab.windowId, options]);
      const data = String(dataUrl ?? "").replace(/^data:[^,]*,/, "");
      if (!clip || !data) return { data };
      return { data: await crop(tabId, data, clip, format) };
    }
    return { data: await renderMirror(await pageSnapshot(tabId), { clip, format }) };
  }

  async function pageSnapshot(tabId) {
    await sizeViewport(tabId);
    const head = await page(tabId, `const snapshot = (${serializePage})(); const html = snapshot.html; delete snapshot.html; runtime.chunks.set("mirror", html); return { ...snapshot, length: html.length };`);
    let html = "";
    for (let offset = 0; offset < head.length; offset += CHUNK) {
      html += await page(tabId, `return runtime.chunks.get("mirror").slice(${offset}, ${offset + CHUNK});`);
    }
    await page(tabId, `runtime.chunks.delete("mirror"); return true;`).catch(() => {});
    return { ...head, html };
  }

  async function crop(tabId, data, clip, format) {
    const metrics = await page(tabId, "return runtime.layout();");
    const ratio = metrics.devicePixelRatio || 1;
    const view = metrics.cssVisualViewport;
    const left = Math.max(0, clip.x - view.pageX);
    const top = Math.max(0, clip.y - view.pageY);
    const right = Math.min(view.clientWidth, clip.x - view.pageX + clip.width);
    const bottom = Math.min(view.clientHeight, clip.y - view.pageY + clip.height);
    if (right <= left || bottom <= top) return data;
    const file = path.join(os.tmpdir(), `claude4arc-crop-${process.pid}-${Date.now()}.${format === "png" ? "png" : "jpg"}`);
    await fs.writeFile(file, Buffer.from(data, "base64"));
    try {
      const height = Math.round((bottom - top) * ratio);
      const width = Math.round((right - left) * ratio);
      await run("sips", ["--cropToHeightWidth", String(height), String(width), "--cropOffset", String(Math.round(top * ratio)), String(Math.round(left * ratio)), file]);
      return (await fs.readFile(file)).toString("base64");
    } catch {
      return data;
    } finally {
      await fs.rm(file, { force: true });
    }
  }

  async function defaultViewport() {
    const window = await callExtension("windows.getLastFocused", []).catch(() => null);
    return { width: Math.max(800, (window?.width ?? 1440) - 240), height: Math.max(600, (window?.height ?? 900) - 90) };
  }

  async function sizeViewport(tabId) {
    const entry = state(tabId);
    entry.viewport ??= await defaultViewport();
    const size = entry.viewport;
    return page(tabId, `return (${virtualViewport})(${size.width}, ${size.height});`).then(
      () => true,
      () => false,
    );
  }

  async function setFiles(tabId, params, frame = 0) {
    const objectId = params.objectId ?? (typeof params.backendNodeId === "string" ? params.backendNodeId : null);
    if (!objectId) throw new Error("Search can only set files on an element it found");
    const list = [];
    for (const file of params.files ?? []) {
      const bytes = (await fs.readFile(file)).toString("base64");
      const stat = await fs.stat(file);
      const ids = [];
      for (let offset = 0; offset < bytes.length; offset += CHUNK) {
        const id = `${Date.now()}-${list.length}-${offset}`;
        await page(tabId, `runtime.chunks.set(${JSON.stringify(id)}, ${JSON.stringify(bytes.slice(offset, offset + CHUNK))}); return true;`, frame);
        ids.push(id);
      }
      list.push({ name: path.basename(file), type: MIME[path.extname(file).toLowerCase()] ?? "", lastModified: stat.mtimeMs, chunks: ids });
    }
    await page(tabId, `return runtime.files(${JSON.stringify(objectId)}, null, ${JSON.stringify(list)});`, frame);
    return {};
  }

  async function clipboardText() {
    try {
      const { stdout } = await run("pbpaste", [], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
      return stdout;
    } catch {
      return "";
    }
  }

  async function installBindings(tabId) {
    const names = [...(tabs.get(tabId)?.bindings ?? [])];
    if (names.length) await page(tabId, `for (const name of ${JSON.stringify(names)}) runtime.bind(name); return true;`).catch(() => {});
  }

  let polling = null;
  const pollBindings = () => {
    polling ??= setInterval(async () => {
      const bound = [...tabs.entries()].filter(([, entry]) => entry.bindings.size);
      if (!bound.length) {
        clearInterval(polling);
        polling = null;
        return;
      }
      for (const [tabId] of bound) {
        const calls = await page(tabId, "return runtime.bindingCalls.splice(0);").catch(() => []);
        for (const call of calls) event(tabId, "Runtime.bindingCalled", { name: call.name, payload: call.payload, executionContextId: 1 });
      }
    }, 200);
  };

  async function injectScripts(tabId) {
    const entry = tabs.get(tabId);
    await sizeViewport(tabId);
    await installBindings(tabId);
    if (!entry?.scripts.size) return;
    for (const source of entry.scripts.values()) {
      await page(tabId, `${source}\n; return true;`).catch(() => {});
    }
  }

  async function send(target, method, params = {}) {
    const tabId = typeof target === "number" ? target : target.tabId;
    const frame = frameOf(tabId, target);
    if (NOOP.has(method)) return {};
    switch (method) {
      case "Runtime.evaluate":
        return evaluate(tabId, params, frame);
      case "Runtime.callFunctionOn":
        return callFunctionOn(tabId, params, frame);
      case "Runtime.getProperties":
        return { result: await page(tabId, `return runtime.properties(${JSON.stringify(params.objectId)}, null);`, frame) };
      case "Runtime.releaseObject":
        await page(tabId, `runtime.release(${JSON.stringify(params.objectId)}); return true;`, frame).catch(() => {});
        return {};
      case "Runtime.releaseObjectGroup":
        await page(tabId, `runtime.releaseGroup(${JSON.stringify(params.objectGroup)}); return true;`, frame).catch(() => {});
        return {};
      case "Runtime.addBinding":
        state(tabId).bindings.add(params.name);
        await installBindings(tabId);
        pollBindings();
        return {};
      case "DOM.describeNode":
        return describeNode(tabId, params, frame);
      case "DOM.resolveNode":
        if (typeof params.backendNodeId !== "string") throw new Error("Search cannot resolve nodes by number");
        return { object: { type: "object", subtype: "node", objectId: params.backendNodeId } };
      case "DOM.setFileInputFiles":
        return setFiles(tabId, params, frame);
      case "Page.addScriptToEvaluateOnNewDocument": {
        const identifier = String(nextScript++);
        if (!frame) state(tabId).scripts.set(identifier, params.source);
        if (params.runImmediately) await page(tabId, `${params.source}\n; return true;`, frame).catch(() => {});
        return { identifier };
      }
      case "Page.removeScriptToEvaluateOnNewDocument":
        tabs.get(tabId)?.scripts.delete(params.identifier);
        return {};
      case "Page.getFrameTree": {
        const tab = await callExtension("tabs.get", [tabId]);
        return { frameTree: { frame: { id: frameId(tabId), loaderId: "", url: tab.url ?? "", securityOrigin: "", mimeType: "text/html" }, childFrames: [] } };
      }
      case "Emulation.setDeviceMetricsOverride":
        state(tabId).viewport = { width: params.width, height: params.height };
        await sizeViewport(tabId);
        return {};
      case "Page.getLayoutMetrics":
        return page(tabId, "return runtime.layout();", frame);
      case "Page.navigate":
        return navigate(tabId, params.url);
      case "Page.reload":
        await callExtension("tabs.reload", [tabId]);
        return {};
      case "Page.captureScreenshot":
        return capture(tabId, params);
      case "Page.handleJavaScriptDialog":
        throw new Error("No dialog is showing");
      case "Input.dispatchMouseEvent": {
        const chooser = await page(tabId, `runtime.mouse(${JSON.stringify(params)}); return runtime.takeChooser();`, frame);
        if (chooser) event(tabId, "Page.fileChooserOpened", { frameId: frameId(tabId), mode: chooser.multiple ? "selectMultiple" : "selectSingle", backendNodeId: chooser.objectId });
        return {};
      }
      case "Input.dispatchKeyEvent": {
        const focused = await keyFrame(tabId, frame);
        if (params.commands?.includes("paste")) {
          const text = await clipboardText();
          await page(tabId, `runtime.paste(${JSON.stringify(text)}); return true;`, focused);
          return {};
        }
        await page(tabId, `runtime.key(${JSON.stringify(params)}); return true;`, focused);
        return {};
      }
      case "Input.insertText":
        await page(tabId, `runtime.insertText(${JSON.stringify(params.text ?? "")}); return true;`, await keyFrame(tabId, frame));
        return {};
      default:
        throw new Error(`${method} isn't supported in Search`);
    }
  }

  async function attach(tabId) {
    const tab = await callExtension("tabs.get", [tabId]);
    const fresh = !tabs.has(tabId);
    const entry = state(tabId);
    const blank = !tab.url || tab.url === "about:blank";
    if (fresh && !tab.active && !blank && !(await sizeViewport(tabId)) && tab.status === "complete" && /^https?:/.test(tab.url)) entry.failed = LOAD_FAILED;
    return { already: !fresh && !blank && !entry.failed };
  }

  function detach(tabId) {
    tabs.delete(tabId);
  }

  function loadFailed(tabId, error) {
    const entry = tabs.get(tabId);
    if (!entry || entry.failed) return;
    entry.failed = error || LOAD_FAILED;
    entry.committing?.({ error: entry.failed });
    event(tabId, "Page.loadEventFired", { timestamp: Date.now() / 1000 });
    event(tabId, "Page.frameStoppedLoading", { frameId: frameId(tabId) });
  }

  function onMessage(message) {
    if (message.type === "navigation") {
      webNavigation = true;
      const { details } = message;
      if (details.frameId !== 0 || !tabs.has(message.tabId)) return;
      const tabId = message.tabId;
      if (message.event === "onErrorOccurred") loadFailed(tabId, details.error);
      if (message.event === "onCommitted" || message.event === "onHistoryStateUpdated" || message.event === "onReferenceFragmentUpdated") tabs.get(tabId).committed = true;
      if (message.event === "onCommitted") {
        tabs.get(tabId).failed = null;
        tabs.get(tabId).committing?.({});
        tabs.get(tabId).sessions.clear();
        for (const key of focusCache.keys()) if (key.startsWith(`${tabId}:`)) focusCache.delete(key);
        event(tabId, "Page.frameStartedLoading", { frameId: frameId(tabId) });
        event(tabId, "Page.frameNavigated", { frame: { id: frameId(tabId), url: details.url, loaderId: `claude4arc-loader-${nextLoader++}` }, type: "Navigation" });
        injectScripts(tabId);
      }
      if (message.event === "onDOMContentLoaded") event(tabId, "Page.domContentEventFired", { timestamp: details.timeStamp / 1000 });
      if (message.event === "onCompleted") {
        event(tabId, "Page.loadEventFired", { timestamp: details.timeStamp / 1000 });
        event(tabId, "Page.frameStoppedLoading", { frameId: frameId(tabId) });
      }
      if (message.event === "onHistoryStateUpdated" || message.event === "onReferenceFragmentUpdated") {
        event(tabId, "Page.navigatedWithinDocument", { frameId: frameId(tabId), url: details.url });
      }
      return;
    }
    if (message.type === "tabUpdated" && tabs.has(message.tabId) && webNavigation) {
      const entry = tabs.get(message.tabId);
      if (message.change.status === "loading") entry.committed = false;
      if (message.change.status === "complete" && entry.committed === false) {
        setTimeout(() => {
          if (entry.committed === false) loadFailed(message.tabId);
        }, 300);
      }
    }
    if (message.type === "tabUpdated" && tabs.has(message.tabId) && message.change.url && message.change.status !== "loading") {
      event(message.tabId, "Page.navigatedWithinDocument", { frameId: frameId(message.tabId), url: message.change.url });
    }
    if (message.type === "tabUpdated" && tabs.has(message.tabId) && !webNavigation) {
      const tabId = message.tabId;
      if (message.change.status === "loading") {
        event(tabId, "Page.frameStartedLoading", { frameId: frameId(tabId) });
        if (message.change.url) event(tabId, "Page.frameNavigated", { frame: { id: frameId(tabId), url: message.change.url }, type: "Navigation" });
        injectScripts(tabId);
      }
      if (message.change.status === "complete") {
        event(tabId, "Page.domContentEventFired", { timestamp: Date.now() / 1000 });
        event(tabId, "Page.loadEventFired", { timestamp: Date.now() / 1000 });
        event(tabId, "Page.frameStoppedLoading", { frameId: frameId(tabId) });
      }
    }
    if (message.type === "tabRemoved") tabs.delete(message.tabId);
  }

  const sessions = (tabId) => [...(tabs.get(tabId)?.sessions.values() ?? [])];

  return { attach, detach, send, onMessage, sessions, attached: () => [...tabs.keys()], log };
}
