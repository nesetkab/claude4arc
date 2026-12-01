import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export function serializePage() {
  const mirrorSetup = () => {
    const roots = [document];
    const names = new Set();
    for (let index = 0; index < roots.length; index++) {
      for (const element of roots[index].querySelectorAll("*")) {
        if (element.localName.includes("-")) names.add(element.localName);
        if (element.shadowRoot) roots.push(element.shadowRoot);
      }
    }
    for (const name of names) {
      try {
        if (!customElements.get(name)) customElements.define(name, class extends HTMLElement {});
      } catch {}
    }
    for (const element of document.querySelectorAll("[data-claude4arc-scroll]")) {
      const [x, y] = element.getAttribute("data-claude4arc-scroll").split(",").map(Number);
      element.scrollLeft = x;
      element.scrollTop = y;
    }
  };

  const absolute = (text, base) =>
    text.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^'")\s]+))\s*\)/g, (whole, double, single, bare) => {
      const url = double ?? single ?? bare;
      if (/^(data|blob|about|#)/i.test(url)) return whole;
      try {
        return `url("${new URL(url, base).href}")`;
      } catch {
        return whole;
      }
    });

  const DAMAGED = /[{;]\s*[\w-]+:\s*;/;

  const quote = (value) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

  const sheetText = (sheet) => {
    let rules;
    try {
      rules = sheet.cssRules;
    } catch {
      return null;
    }
    const base = sheet.href ?? location.href;
    const texts = [...rules].map((rule) => rule.cssText);
    const media = sheet.media?.mediaText;
    const wrap = (body) => (media && media !== "all" ? `@media ${media} {\n${body}\n}` : body);
    if (texts.some((text) => DAMAGED.test(text))) {
      if (sheet.href) return { href: sheet.href, media };
      const raw = sheet.ownerNode?.textContent;
      if (raw?.trim()) return wrap(absolute(raw, location.href));
    }
    return wrap(texts.map((text) => absolute(text, base)).join("\n"));
  };

  const styleTags = (sheets) => {
    const out = [];
    for (const sheet of sheets) {
      if (sheet.disabled) continue;
      const text = sheetText(sheet) ?? (sheet.href ? { href: sheet.href, media: sheet.media?.mediaText } : null);
      if (typeof text === "string") out.push(`<style>${text.replace(/<\/style/gi, "<\\/style")}</style>`);
      else if (text) out.push(`<link rel="stylesheet" href="${quote(text.href)}"${text.media && text.media !== "all" ? ` media="${quote(text.media)}"` : ""}>`);
    }
    return out.join("");
  };

  let inlineBudget = 8_000_000;

  const inlineImage = (image) => {
    const width = image.naturalWidth;
    const height = image.naturalHeight;
    if (!image.complete || !width || !height || width * height > 4_000_000 || inlineBudget <= 0) return null;
    try {
      if (new URL(image.currentSrc).origin !== location.origin) return null;
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      canvas.getContext("2d").drawImage(image, 0, 0);
      const data = canvas.toDataURL("image/png");
      if (data.length > inlineBudget) return null;
      inlineBudget -= data.length;
      return data;
    } catch {
      return null;
    }
  };

  const copyState = (original, copy) => {
    const tag = original.tagName;
    if (tag === "INPUT") {
      if (original.type === "checkbox" || original.type === "radio") {
        if (original.checked) copy.setAttribute("checked", "");
        else copy.removeAttribute("checked");
      } else if (original.type !== "file" && original.type !== "password") {
        copy.setAttribute("value", original.value);
      } else if (original.type === "password") {
        copy.setAttribute("value", "•".repeat(original.value.length));
      }
    } else if (tag === "TEXTAREA") {
      copy.textContent = original.value;
    } else if (tag === "SELECT") {
      [...original.options].forEach((option, index) => {
        if (option.selected) copy.options[index]?.setAttribute("selected", "");
        else copy.options[index]?.removeAttribute("selected");
      });
    } else if (tag === "CANVAS") {
      try {
        const image = document.createElement("img");
        image.src = original.toDataURL();
        image.setAttribute("style", original.getAttribute("style") ?? "");
        image.className = original.className;
        image.width = original.width;
        image.height = original.height;
        const box = original.getBoundingClientRect();
        image.style.width = `${box.width}px`;
        image.style.height = `${box.height}px`;
        copy.replaceWith(image);
      } catch {}
    } else if (tag === "IMG" && original.currentSrc) {
      copy.setAttribute("src", inlineImage(original) ?? original.currentSrc);
      copy.removeAttribute("srcset");
      copy.removeAttribute("loading");
    } else if (tag === "VIDEO" && original.poster) {
      copy.setAttribute("poster", original.poster);
    }
    if (original.getAnimations?.().length) {
      const style = getComputedStyle(original);
      for (const name of ["opacity", "transform", "translate", "scale", "rotate", "visibility", "clip-path"]) copy.style?.setProperty(name, style.getPropertyValue(name), "important");
    }
    if (original.scrollTop || original.scrollLeft) {
      copy.setAttribute("data-claude4arc-scroll", `${original.scrollLeft},${original.scrollTop}`);
    }
  };

  const cloneTree = (root) => {
    let copy;
    if (root.nodeType === 11) {
      copy = document.createDocumentFragment();
      for (const child of root.childNodes) copy.appendChild(child.cloneNode(true));
    } else {
      copy = root.cloneNode(true);
    }
    const originals = root.nodeType === 11 ? [...root.querySelectorAll("*")] : [root, ...root.querySelectorAll("*")];
    const copies = copy.nodeType === 11 ? [...copy.querySelectorAll("*")] : [copy, ...copy.querySelectorAll("*")];
    const drop = [];
    originals.forEach((original, index) => {
      const target = copies[index];
      if (!target) return;
      if (original.tagName === "SCRIPT" || original.tagName === "NOSCRIPT" || original.hasAttribute?.("data-claude4arc-probe")) {
        drop.push(target);
        return;
      }
      if (original.tagName === "LINK" && /stylesheet/i.test(original.rel)) drop.push(target);
      if (original.tagName === "STYLE") drop.push(target);
      if (original.shadowRoot) {
        const template = document.createElement("template");
        template.setAttribute("shadowrootmode", "open");
        const inner = cloneTree(original.shadowRoot);
        const holder = document.createElement("div");
        holder.appendChild(inner);
        template.innerHTML = styleTags([...original.shadowRoot.styleSheets, ...(original.shadowRoot.adoptedStyleSheets ?? [])]) + holder.innerHTML;
        target.prepend(template);
      }
      copyState(original, target);
      target.removeAttribute("data-claude4arc-fixed");
    });
    for (const node of drop) node.remove();
    return copy;
  };

  const clone = cloneTree(document.documentElement);
  const head = clone.querySelector("head") ?? clone.insertBefore(document.createElement("head"), clone.firstChild);
  const base = document.createElement("base");
  base.href = document.baseURI;
  head.prepend(base);
  const styles = document.createElement("template");
  styles.innerHTML = styleTags([...document.styleSheets, ...(document.adoptedStyleSheets ?? [])]);
  head.append(styles.content);
  const still = document.createElement("style");
  still.textContent = "*, *::before, *::after { animation-duration: 0s !important; animation-delay: 0s !important; transition-duration: 0s !important; transition-delay: 0s !important; }";
  head.append(still);
  const restore = document.createElement("script");
  restore.textContent = `(${mirrorSetup})();`;
  clone.querySelector("body")?.append(restore);
  const root = document.scrollingElement ?? document.documentElement;
  return {
    html: `<!doctype html>${clone.outerHTML}`,
    url: document.baseURI,
    scrollX,
    scrollY,
    width: innerWidth,
    height: innerHeight,
    contentWidth: Math.max(root.scrollWidth, innerWidth),
    contentHeight: Math.max(root.scrollHeight, innerHeight),
  };
}

const RENDER = `ObjC.import("AppKit");
ObjC.import("WebKit");
function run(argv) {
  const [htmlPath, baseUrl, outPath, w, h, sx, sy, format] = argv;
  const width = Number(w);
  const height = Number(h);
  const html = $.NSString.stringWithContentsOfFileEncodingError(htmlPath, $.NSUTF8StringEncoding, null);
  const config = $.WKWebViewConfiguration.alloc.init;
  config.websiteDataStore = $.WKWebsiteDataStore.nonPersistentDataStore;
  const view = $.WKWebView.alloc.initWithFrameConfiguration($.NSMakeRect(0, 0, width, height), config);
  const win = $.NSWindow.alloc.initWithContentRectStyleMaskBackingDefer($.NSMakeRect(-30000, -30000, width, height), 0, $.NSBackingStoreBuffered, false);
  win.contentView = view;
  view.loadHTMLStringBaseURL(html, $.NSURL.URLWithString(baseUrl));
  const until = (check, seconds) => {
    const end = Date.now() + seconds * 1000;
    while (!check() && Date.now() < end) $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.05));
  };
  until(() => !view.isLoading, 15);
  let ready = false;
  view.evaluateJavaScriptCompletionHandler("window.scrollTo(" + Number(sx) + ", " + Number(sy) + "); 1", () => { ready = true; });
  until(() => ready, 5);
  $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.4));
  let image = null;
  let done = false;
  view.takeSnapshotWithConfigurationCompletionHandler($.WKSnapshotConfiguration.alloc.init, (result) => { image = result; done = true; });
  until(() => done, 15);
  if (!image || image.isNil()) throw new Error("snapshot failed");
  const rep = $.NSBitmapImageRep.alloc.initWithData(image.TIFFRepresentation);
  const type = format === "png" ? $.NSBitmapImageFileTypePNG : $.NSBitmapImageFileTypeJPEG;
  const options = format === "png" ? $({}) : $({ NSImageCompressionFactor: 0.8 });
  rep.representationUsingTypeProperties(type, options).writeToFileAtomically(outPath, true);
  return "ok";
}`;

const MAX_HEIGHT = 16_000;

export async function renderMirror(snapshot, { clip, format }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "claude4arc-mirror-"));
  try {
    const htmlPath = path.join(dir, "page.html");
    const outPath = path.join(dir, format === "png" ? "shot.png" : "shot.jpg");
    await fs.writeFile(htmlPath, snapshot.html);
    const whole = Boolean(clip);
    const width = snapshot.width;
    const height = whole ? Math.min(snapshot.contentHeight, MAX_HEIGHT) : snapshot.height;
    const args = [htmlPath, snapshot.url, outPath, String(width), String(height), String(whole ? 0 : snapshot.scrollX), String(whole ? 0 : snapshot.scrollY), format];
    await run("osascript", ["-l", "JavaScript", "-e", RENDER, ...args], { timeout: 45_000 }).catch((error) => {
      const reason = String(error.stderr ?? "").trim().split("\n").at(-1) || error.message.split("\n")[0];
      throw new Error(`Rendering a picture of the hidden tab failed: ${reason}`);
    });
    if (clip) {
      const { stdout } = await run("sips", ["-g", "pixelWidth", outPath], { encoding: "utf8" });
      const ratio = Number(/pixelWidth: (\d+)/.exec(stdout)?.[1] ?? width) / width;
      const left = Math.max(0, Math.round(clip.x * ratio));
      const top = Math.max(0, Math.round(clip.y * ratio));
      const cropWidth = Math.max(1, Math.round(Math.min(clip.width, width - clip.x) * ratio));
      const cropHeight = Math.max(1, Math.round(Math.min(clip.height, height - clip.y) * ratio));
      await run("sips", ["--cropToHeightWidth", String(cropHeight), String(cropWidth), "--cropOffset", String(top), String(left), outPath]);
    }
    return (await fs.readFile(outPath)).toString("base64");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
