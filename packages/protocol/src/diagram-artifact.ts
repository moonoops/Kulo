import type { DiagramMotionMode } from "./diagram-validator.js";
import type { ChatAttachment } from "./domain.js";
import { sha256Bytes } from "./zod-common.js";

export const DIAGRAM_SEMANTIC_TOKEN_NAMES = [
  "--d-paper", "--d-paper-2", "--d-ink", "--d-muted", "--d-soft", "--d-rule", "--d-rule-solid",
  "--d-accent", "--d-accent-tint", "--d-link", "--d-success", "--d-warning", "--d-danger",
] as const;
export type DiagramSemanticTokenName = (typeof DIAGRAM_SEMANTIC_TOKEN_NAMES)[number];

export const DIAGRAM_DEFAULT_LIGHT_VARS: Record<DiagramSemanticTokenName, string> = {
  "--d-paper": "#ffffff", "--d-paper-2": "#f4f4f5", "--d-ink": "#18181b", "--d-muted": "#52525b",
  "--d-soft": "#71717a", "--d-rule": "rgba(24, 24, 27, 0.14)", "--d-rule-solid": "#d4d4d8",
  "--d-accent": "#2563eb", "--d-accent-tint": "rgba(37, 99, 235, 0.09)", "--d-link": "#1d4ed8",
  "--d-success": "#15803d", "--d-warning": "#b45309", "--d-danger": "#b91c1c",
};
export const DIAGRAM_DEFAULT_DARK_VARS: Record<DiagramSemanticTokenName, string> = {
  "--d-paper": "#18181b", "--d-paper-2": "#27272a", "--d-ink": "#f4f4f5", "--d-muted": "#a1a1aa",
  "--d-soft": "#8f8f99", "--d-rule": "rgba(244, 244, 245, 0.15)", "--d-rule-solid": "#3f3f46",
  "--d-accent": "#60a5fa", "--d-accent-tint": "rgba(96, 165, 250, 0.14)", "--d-link": "#93c5fd",
  "--d-success": "#4ade80", "--d-warning": "#fbbf24", "--d-danger": "#f87171",
};

/** Single audited bridge + optional step-playback controller pinned by Base64 SHA-256 CSP. */
export const CANONICAL_DIAGRAM_BRIDGE_SCRIPT = `(function(){
"use strict";
var ALLOWED={"--d-paper":1,"--d-paper-2":1,"--d-ink":1,"--d-muted":1,"--d-soft":1,"--d-rule":1,"--d-rule-solid":1,"--d-accent":1,"--d-accent-tint":1,"--d-link":1,"--d-success":1,"--d-warning":1,"--d-danger":1};
var COLOR=/^(?:#[0-9a-f]{6}|rgba?\\(\\d{1,3},\\s*\\d{1,3},\\s*\\d{1,3}(?:,\\s*(?:0|1|0?\\.\\d+))?\\))$/i;
var docEl=document.documentElement,root=document.getElementById("kulo-diagram-root");
var lastH=0,ready=false,expanded=false,locale="zh",motionSync=null;
function postHeight(force){
  if(!root||!window.parent||window.parent===window||(expanded&&!force))return;
  var h=Math.ceil(root.getBoundingClientRect().height);
  if(h<=0)return;
  if(force||!ready){ready=true;lastH=h;window.parent.postMessage({type:"kulo:diagram-ready",height:h},"*");}
  else if(Math.abs(h-lastH)>=2){lastH=h;window.parent.postMessage({type:"kulo:diagram-height",height:h},"*");}
}
if(root&&typeof ResizeObserver!=="undefined")new ResizeObserver(function(){postHeight(false);}).observe(root);
window.addEventListener("message",function(ev){
  var d=ev.source===window.parent&&ev.data;
  if(!d||d.type!=="kulo:diagram-theme")return;
  if(d.theme==="light"||d.theme==="dark")docEl.dataset.theme=d.theme;
  if(typeof d.reduceMotion==="boolean")docEl.dataset.reduceMotion=String(d.reduceMotion);
  if(typeof d.expanded==="boolean"){expanded=d.expanded;docEl.dataset.expanded=String(expanded);if(!expanded)lastH=0;}
  if(d.locale==="en"||d.locale==="zh")locale=d.locale;
  if(d.vars&&typeof d.vars==="object")Object.keys(d.vars).forEach(function(k){
    var v=d.vars[k];if(ALLOWED[k]&&typeof v==="string"&&COLOR.test(v.trim()))docEl.style.setProperty(k,v.trim());
  });
  if(motionSync)motionSync();
  requestAnimationFrame(function(){postHeight(true);});
});
(function initMotion(){
  var mode=root&&(root.dataset.motionMode||"none"),controls=root&&root.querySelector("[data-motion-controls]");
  if(!root||mode==="none"||!controls)return;
  var items=Array.prototype.slice.call(root.querySelectorAll("[data-motion-item]"));
  var maxStep=items.reduce(function(m,el){return Math.max(m,parseInt(el.getAttribute("data-step")||"0",10));},0);
  if(maxStep<=0){controls.hidden=true;return;}
  var step=maxStep,playing=false,timer=null;
  var mql=window.matchMedia?window.matchMedia("(prefers-reduced-motion: reduce)"):null;
  var statusEl=controls.querySelector("[data-motion-status]");
  var qAct=function(a){return controls.querySelector('[data-motion-action="'+a+'"]');};
  var labels={zh:{play:"播放",pause:"暂停",replay:"重播",prev:"上一步",next:"下一步"},en:{play:"Play",pause:"Pause",replay:"Replay",prev:"Prev",next:"Next"}};
  var isReduced=function(){return docEl.dataset.reduceMotion==="true"||Boolean(mql&&mql.matches);};
  var updateStatus=function(){if(statusEl)statusEl.textContent=locale==="en"?("Step "+step+" / "+maxStep):("第 "+step+" / "+maxStep+" 步");};
  function applyLocale(){
    var map=labels[locale]||labels.zh;
    controls.querySelectorAll("[data-motion-action]").forEach(function(b){var a=b.getAttribute("data-motion-action");if(a&&map[a])b.textContent=map[a];});
    updateStatus();
  }
  function pause(){
    playing=false;if(timer){clearTimeout(timer);timer=null;}
    var p=qAct("play");if(p)p.setAttribute("aria-pressed","false");
  }
  function render(next){
    step=Math.max(0,Math.min(maxStep,next));
    items.forEach(function(el){el.setAttribute("data-motion-visible",parseInt(el.getAttribute("data-step")||"1",10)<=step?"true":"false");});
    var prev=qAct("prev"),nxt=qAct("next");if(prev)prev.disabled=step<=0;if(nxt)nxt.disabled=step>=maxStep;
    updateStatus();
  }
  function jump(target){pause();render(target);}
  function tick(){if(!playing)return;if(step>=maxStep){pause();return;}render(step+1);if(step<maxStep)timer=setTimeout(tick,720);else pause();}
  function play(fromStart){
    if(isReduced())return;
    pause();if(fromStart||step>=maxStep)render(0);playing=true;
    var p=qAct("play");if(p)p.setAttribute("aria-pressed","true");timer=setTimeout(tick,480);
  }
  function syncReduced(){
    applyLocale();
    if(isReduced()){jump(maxStep);controls.hidden=true;root.classList.remove("motion-ready");}
    else{controls.hidden=false;root.classList.add("motion-ready");}
  }
  controls.addEventListener("click",function(ev){
    var btn=ev.target&&ev.target.closest?ev.target.closest("[data-motion-action]"):null;
    var act=btn&&btn.getAttribute("data-motion-action");
    if(act==="play")play(false);else if(act==="pause")pause();else if(act==="replay")play(true);
    else if(act==="prev")jump(step-1);else if(act==="next")jump(step+1);
  });
  root.addEventListener("keydown",function(ev){
    if(isReduced())return;
    var k=ev.key;
    if(k==="ArrowLeft"){ev.preventDefault();jump(step-1);}
    else if(k==="ArrowRight"){ev.preventDefault();jump(step+1);}
    else if(k==="Home"){ev.preventDefault();jump(0);}
    else if(k==="End"){ev.preventDefault();jump(maxStep);}
    else if(ev.code==="Space"&&(!ev.target||!ev.target.closest("button"))){ev.preventDefault();playing?pause():play(false);}
    else if(!ev.ctrlKey&&!ev.metaKey&&!ev.altKey&&k.toLowerCase()==="r"){ev.preventDefault();play(true);}
  });
  if(mql&&mql.addEventListener)mql.addEventListener("change",syncReduced);
  motionSync=syncReduced;
  if(isReduced())syncReduced();
  else{root.classList.add("motion-ready");applyLocale();if(mode==="reveal"){render(0);play(false);}else render(maxStep);}
})();
requestAnimationFrame(function(){postHeight(false);});
})();`;

export const CANONICAL_DIAGRAM_BRIDGE_SCRIPT_SHA256 = btoa(String.fromCharCode(...sha256Bytes(CANONICAL_DIAGRAM_BRIDGE_SCRIPT)));

const COMMON_CSP = "connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
export const HTML_DIAGRAM_CSP = `default-src 'none'; sandbox allow-scripts; script-src 'sha256-${CANONICAL_DIAGRAM_BRIDGE_SCRIPT_SHA256}'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src 'none'; ${COMMON_CSP}`;
export const HTML_DIAGRAM_BROWSER_CSP = HTML_DIAGRAM_CSP.replace("frame-src 'none'", "frame-src about:");
export const HTML_ARTIFACT_CSP = `default-src 'none'; sandbox allow-scripts allow-forms; script-src 'unsafe-inline' data: blob:; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; media-src data: blob:; ${COMMON_CSP}`;
export const HTML_ARTIFACT_BROWSER_CSP = HTML_ARTIFACT_CSP.replace("frame-src 'none'", "frame-src about:");

const escapeHtmlText = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeHtmlAttr = (v: string) => escapeHtmlText(v).replace(/"/g, "&quot;");
const cssVarsBlock = (vars: Record<DiagramSemanticTokenName, string>) => Object.entries(vars).map(([k, v]) => `${k}:${v}`).join(";");

export const isHtmlArtifact = (asset: Pick<ChatAttachment, "name" | "mimeType">): boolean =>
  /\.html?$/i.test(asset.name) && asset.mimeType.split(";", 1)[0]?.trim().toLowerCase() === "text/html";

// Runs inside the opaque-origin frame. Only the rendered height leaves it.
// Pre-focus hidden label targets so their native activation does not scroll
// the outer conversation to a checkbox at the other end of the document.
const ARTIFACT_LAYOUT = `<script data-kulo-layout>(function () {
  document.addEventListener("click", function (event) {
    if (event.defaultPrevented || !(event.target instanceof Element)) return;
    var label = event.target.closest("label");
    var input = label && label.control;
    if (!(input instanceof HTMLInputElement) || !/^(checkbox|radio)$/.test(input.type) || input.disabled) return;
    var box = input.getBoundingClientRect();
    if ((box.width <= 2 && box.height <= 2) || getComputedStyle(input).opacity === "0") {
      input.focus({ preventScroll: true });
    }
  });
  if (window.parent === window) return;
  var last = 0, root = document.documentElement;
  function measure() {
    var body = document.body;
    if (!body) return;
    var bottom = body.getBoundingClientRect().bottom + window.scrollY + (parseFloat(getComputedStyle(body).marginBottom) || 0);
    var height = Math.ceil(root.scrollHeight > root.clientHeight + 1 ? root.scrollHeight : bottom);
    if (height !== last) {
      last = height;
      parent.postMessage({ type: "kulo:artifact-height", height: height }, "*");
    }
  }
  window.addEventListener("message", function (event) {
    var data = event.data;
    if (event.source !== window.parent || !data || data.type !== "kulo:artifact-view") return;
    root.style.colorScheme = data.dark === true ? "dark" : "light";
    if (Number.isFinite(data.zoom) && data.zoom >= .5 && data.zoom <= 3) root.style.zoom = data.zoom;
    measure();
  });
  document.addEventListener("DOMContentLoaded", function () {
    measure();
    if (document.body && window.ResizeObserver) new ResizeObserver(measure).observe(document.body);
  });
  window.addEventListener("resize", measure);
  window.addEventListener("load", measure);
})();</script>`;

export function htmlArtifactDocument(html: string): string {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style data-kulo-artifact>html{scrollbar-width:thin;scrollbar-color:var(--scrollbar-thumb,var(--muted,#a1a1aa)) transparent}::-webkit-scrollbar{width:6px;height:6px}::-webkit-scrollbar-track{background:transparent}::-webkit-scrollbar-thumb{border-radius:3px;background:var(--scrollbar-thumb,var(--muted,#a1a1aa))}</style>${ARTIFACT_LAYOUT}${html}`;
}

function buildIsolatedBrowserFrame(srcdoc: string, title: string, sandbox: string, colorScheme: string): string {
  const t = escapeHtmlAttr(title);
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${t}</title><style>html,body{margin:0;width:100%;height:100%;color-scheme:${colorScheme};background:Canvas}iframe{display:block;border:0;width:100%;height:100%;color-scheme:${colorScheme};background:Canvas}</style></head><body><iframe title="${t}" sandbox="${sandbox}" referrerpolicy="no-referrer" srcdoc="${escapeHtmlAttr(srcdoc)}"></iframe></body></html>`;
}

export const htmlArtifactBrowserDocument = (html: string, name = "HTML"): string =>
  buildIsolatedBrowserFrame(htmlArtifactDocument(html), name, "allow-scripts allow-forms", "light");

export function diagramDisplayName(title: string): string {
  const cleaned = title.replace(/[/\\\x00-\x1f\x7f<>:"|?*]/g, " ").replace(/\s+/g, " ").trim().replace(/\.html?$/i, "").trim();
  return `${Array.from(cleaned).slice(0, 120).join("").trim() || "diagram"}.html`;
}

export const diagramTitleFromName = (name: string): string => name.replace(/\.html?$/i, "").trim() || name;

export function wrapInlineDiagramDocument(input: { title: string; svg: string; motion?: DiagramMotionMode }): string {
  const motion: DiagramMotionMode = input.motion ?? "none";
  const controls = motion === "none" ? "" : `<div class="kulo-diagram-controls" data-motion-controls role="group" aria-label="演示控制"><button type="button" data-motion-action="prev">上一步</button><button type="button" data-motion-action="play" aria-pressed="false">播放</button><button type="button" data-motion-action="pause">暂停</button><button type="button" data-motion-action="next">下一步</button><button type="button" data-motion-action="replay">重播</button><span class="kulo-diagram-status" data-motion-status aria-live="polite"></span></div>`;
  const styles = [
    `*,*::before,*::after{box-sizing:border-box}`,
    `:root{${cssVarsBlock(DIAGRAM_DEFAULT_LIGHT_VARS)};--d-font-sans:ui-sans-serif,-apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans SC",system-ui,sans-serif;--d-font-mono:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,"Liberation Mono",monospace;color-scheme:light dark}`,
    `@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){${cssVarsBlock(DIAGRAM_DEFAULT_DARK_VARS)}}}`,
    `:root[data-theme="dark"]{${cssVarsBlock(DIAGRAM_DEFAULT_DARK_VARS)};color-scheme:dark}:root[data-theme="light"]{color-scheme:light}`,
    `html,body{margin:0;padding:0;height:auto;min-height:0;overflow-x:auto;overflow-y:hidden;background:var(--d-paper);color:var(--d-ink);font-family:var(--d-font-sans);scrollbar-width:thin;scrollbar-color:var(--d-soft) transparent}`,
    `::-webkit-scrollbar{width:6px;height:6px}::-webkit-scrollbar-track{background:transparent}::-webkit-scrollbar-thumb{border-radius:3px;background:var(--d-soft)}`,
    `#kulo-diagram-root{width:100%;padding:16px;display:flex;flex-direction:column;align-items:center;gap:12px}#kulo-diagram-root svg{width:100%;height:auto;max-height:520px;display:block}`,
    `:root[data-expanded="true"],:root[data-expanded="true"] body{height:100%;overflow:auto}:root[data-expanded="true"] #kulo-diagram-root{min-height:100%;justify-content:center;padding:24px}:root[data-expanded="true"] #kulo-diagram-root svg{width:auto;height:auto;max-width:100%;max-height:calc(100vh - 72px);margin:0 auto}`,
    `.motion-ready [data-motion-item]{transition:opacity 240ms ease-out}.motion-ready [data-motion-item][data-motion-visible="false"]{opacity:0.08}`,
    `.kulo-diagram-controls{display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:6px;width:100%}.kulo-diagram-controls[hidden]{display:none}`,
    `.kulo-diagram-controls button{appearance:none;border:1px solid var(--d-rule-solid);background:var(--d-paper-2);color:var(--d-ink);border-radius:8px;padding:4px 10px;min-height:28px;font:500 12px/18px var(--d-font-sans);cursor:pointer}`,
    `.kulo-diagram-controls button:hover:not(:disabled){border-color:var(--d-muted)}.kulo-diagram-controls button:disabled{opacity:.42;cursor:default}.kulo-diagram-controls button:focus-visible{outline:2px solid var(--d-accent);outline-offset:1px}`,
    `.kulo-diagram-status{font:400 12px/18px var(--d-font-sans);color:var(--d-muted);margin-inline-start:6px;font-variant-numeric:tabular-nums}`,
    `@media (prefers-reduced-motion:reduce){.motion-ready [data-motion-item]{transition:none;opacity:1!important}[data-motion-controls]{display:none!important}}`,
    `:root[data-reduce-motion="true"] .motion-ready [data-motion-item]{transition:none;opacity:1!important}:root[data-reduce-motion="true"] [data-motion-controls]{display:none!important}`,
    `@media print{#kulo-diagram-root{padding:8px}#kulo-diagram-root svg{max-height:none}[data-motion-controls]{display:none!important}}`,
  ].join("");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtmlText(input.title)}</title><style>${styles}</style></head><body><div id="kulo-diagram-root" data-motion-mode="${motion}">${input.svg}${controls}</div><script>${CANONICAL_DIAGRAM_BRIDGE_SCRIPT}</script></body></html>`;
}

export const htmlDiagramBrowserDocument = (html: string, name = "Diagram"): string =>
  buildIsolatedBrowserFrame(html, diagramTitleFromName(name), "allow-scripts", "light dark");
