const HOST_NAME = "com.arcforclaude.bridge";
const PROTOCOL_VERSION = "1.3";

let port = null;
let reconnectTimer = null;
let agentTabs = null;

function loadAgentTabs() {
  agentTabs ??= chrome.storage.session.get("agentTabs").then(
    (stored) => new Set(stored.agentTabs ?? []),
    (error) => {
      agentTabs = null;
      throw error;
    },
  );
  return agentTabs;
}

async function setAgentTab(tabId, enabled) {
  const tabs = await loadAgentTabs();
  if (enabled) tabs.add(tabId);
  else tabs.delete(tabId);
  await chrome.storage.session.set({ agentTabs: [...tabs] });
}

async function messageTab(tabId, message, options) {
  try {
    return (await chrome.tabs.sendMessage(tabId, message, options)) ?? true;
  } catch {
    return false;
  }
}

const debuggee = (target) => (typeof target === "number" ? { tabId: target } : target);

const hasDebugger = typeof chrome.debugger?.attach === "function" && /\[native code\]/.test(String(chrome.debugger.attach));

let earlyState = "off";

async function registerEarly() {
  if (hasDebugger || !chrome.scripting?.registerContentScripts) return;
  const script = { id: "claude4arc-early", matches: ["<all_urls>"], js: ["early.js"], runAt: "document_start", world: "MAIN", allFrames: true };
  await chrome.scripting.unregisterContentScripts({ ids: [script.id] }).catch(() => {});
  earlyState = await chrome.scripting.registerContentScripts([script]).then(
    () => "on",
    (error) => `failed: ${error.message}`,
  );
}

const openers = new Map();

const withOpener = (tab) => (tab && tab.openerTabId == null && openers.has(tab.id) ? { ...tab, openerTabId: openers.get(tab.id) } : tab);

function inlined(source) {
  const run = function () {};
  Object.defineProperty(run, "toString", { value: () => source });
  return run;
}

function evaluated(source) {
  let run;
  try {
    run = (0, eval)(source);
  } catch (error) {
    return { claude4arcError: `${error?.name ?? "Error"}: ${error?.message ?? error}` };
  }
  return run();
}

async function runInPage(target, source, world = "MAIN") {
  const details = { target, world };
  try {
    const [first] = await chrome.scripting.executeScript({ ...details, func: inlined(source) });
    if (first?.result?.claude4arc) return first.result;
  } catch (error) {
    if (!/SyntaxError|parse|Unexpected/i.test(String(error?.message))) throw error;
  }
  const [first] = await chrome.scripting.executeScript({ ...details, func: evaluated, args: [source] });
  if (first?.result?.claude4arcError) throw new Error(first.result.claude4arcError);
  return first?.result ?? null;
}

const handlers = {
  "tabs.query": async (query) => (await chrome.tabs.query(query ?? {})).map(withOpener),
  "tabs.get": async (tabId) => withOpener(await chrome.tabs.get(tabId)),
  "tabs.create": async (props) => {
    const tab = await chrome.tabs.create(props ?? {});
    if (props?.openerTabId != null && tab.openerTabId == null) openers.set(tab.id, props.openerTabId);
    return withOpener(tab);
  },
  "tabs.update": (tabId, props) => chrome.tabs.update(tabId, props),
  "tabs.remove": (tabId) => chrome.tabs.remove(tabId),
  "tabs.reload": (tabId) => chrome.tabs.reload(tabId),
  "tabs.goBack": (tabId) => chrome.tabs.goBack(tabId),
  "tabs.goForward": (tabId) => chrome.tabs.goForward(tabId),
  "windows.getAll": (query) => chrome.windows.getAll(query ?? {}),
  "windows.getLastFocused": () => chrome.windows.getLastFocused(),
  "windows.update": (windowId, props) => chrome.windows.update(windowId, props),
  "windows.create": (props) => chrome.windows.create(props ?? {}),
  "windows.remove": (windowId) => chrome.windows.remove(windowId),
  "debugger.attach": (target) => chrome.debugger.attach(debuggee(target), PROTOCOL_VERSION),
  "debugger.detach": (target) => chrome.debugger.detach(debuggee(target)),
  "debugger.send": (target, method, params) => chrome.debugger.sendCommand(debuggee(target), method, params ?? {}),
  "debugger.getTargets": () => chrome.debugger.getTargets(),
  "page.run": (target, source, world) => runInPage(target, source, world),
  "tabs.capture": (windowId, options) => chrome.tabs.captureVisibleTab(windowId, options ?? {}),
  "frames.list": (tabId) => chrome.webNavigation.getAllFrames({ tabId }),
  "extension.info": () => ({
    version: chrome.runtime.getManifest().version,
    id: chrome.runtime.id,
    url: chrome.runtime.getURL(""),
    userAgent: navigator.userAgent,
    debugger: hasDebugger,
    early: earlyState,
    features: ["sessions", "reload", "guard", "downloads", "sweep-once", "page-run"],
  }),
  "guard.enable": async (tabId) => {
    await setAgentTab(tabId, true);
    return messageTab(tabId, { type: "arc-guard" });
  },
  "guard.disable": (tabId) => setAgentTab(tabId, false).then(() => true),
  "guard.sweep": async (tabId) => {
    await setAgentTab(tabId, true);
    return messageTab(tabId, { type: "arc-sweep" });
  },
  "guard.sweepOnce": (tabId) => messageTab(tabId, { type: "arc-sweep-once" }),
  "guard.foreignFrames": async (tabId) => {
    const frames = await messageTab(tabId, { type: "arc-foreign?" }, { frameId: 0 });
    return Array.isArray(frames) ? frames : [];
  },
  "downloads.search": (query) => chrome.downloads.search(query ?? {}),
  "downloads.erase": (query) => chrome.downloads.erase(query ?? {}),
  "extension.reload": () => {
    setTimeout(() => chrome.runtime.reload(), 50);
    return true;
  },
};

function post(message) {
  try {
    port?.postMessage(message);
  } catch {
    port = null;
  }
}

async function handle({ id, api, args = [] }) {
  const handler = handlers[api];
  if (!handler) {
    post({ id, error: `Unknown api: ${api}` });
    return;
  }
  try {
    const result = await handler(...args);
    post({ id, result: result ?? null });
  } catch (error) {
    post({ id, error: String(error?.message ?? error) });
  }
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, 1000);
}

function connect() {
  if (port) return;
  try {
    port = chrome.runtime.connectNative(HOST_NAME);
  } catch {
    port = null;
    scheduleReconnect();
    return;
  }
  port.onMessage.addListener(handle);
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    port = null;
    scheduleReconnect();
  });
  post({ type: "hello", version: chrome.runtime.getManifest().version });
}

if (hasDebugger) {
  chrome.debugger.onEvent.addListener((source, method, params) => {
    post({ type: "event", tabId: source.tabId, sessionId: source.sessionId, method, params: params ?? {} });
  });

  chrome.debugger.onDetach.addListener((source, reason) => {
    post({ type: "detached", tabId: source.tabId, reason });
  });
}

chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  post({ type: "tabUpdated", tabId, change, tab });
});

for (const name of ["onCommitted", "onDOMContentLoaded", "onCompleted", "onHistoryStateUpdated", "onReferenceFragmentUpdated", "onErrorOccurred"]) {
  chrome.webNavigation?.[name]?.addListener((details) => post({ type: "navigation", event: name, tabId: details.tabId, details }));
}

chrome.tabs.onCreated.addListener((tab) => {
  post({ type: "tabCreated", tab });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  openers.delete(tabId);
  post({ type: "tabRemoved", tabId });
  setAgentTab(tabId, false).catch(() => {});
});

chrome.downloads?.onCreated?.addListener((item) => {
  post({ type: "download", event: "created", item });
});

chrome.downloads?.onChanged?.addListener((delta) => {
  post({ type: "download", event: "changed", delta });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== "arc-guard?" || !sender.tab) return false;
  loadAgentTabs().then((tabs) => sendResponse(tabs.has(sender.tab.id)));
  return true;
});

chrome.alarms.create("keepalive", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(connect);
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);

registerEarly();
connect();
