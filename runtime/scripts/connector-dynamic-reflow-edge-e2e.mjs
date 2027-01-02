#!/usr/bin/env node
/**
 * #374 real Edge 159 headless E2E: declarative connector + dynamic zero-occlusion reflow.
 * Exercises host-edge extension, dashed bezier, rounded elbow and bracket paths while a
 * live host anchor moves on scroll, viewport resize and DOM mutation; then proves
 * off-screen, zero-rect and removed anchors unmount every connector/content node and restore.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const distRoot = join(root, 'runtime', 'dist', 'src');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const a = { timeoutMs: 60000, keepTemp: false };
  for (let i = 0; i < argv.length; i += 1) {
    const x = argv[i];
    if (x === '--browser') a.browser = argv[++i] || '';
    else if (x.startsWith('--browser=')) a.browser = x.slice(10);
    else if (x === '--timeout-ms') a.timeoutMs = Number(argv[++i]);
    else if (x === '--keep-temp') a.keepTemp = true;
    else if (x === '--help' || x === '-h') { console.log('Usage: node runtime/scripts/connector-dynamic-reflow-edge-e2e.mjs [--browser <path>] [--timeout-ms <n>] [--keep-temp]'); process.exit(0); }
    else throw new Error('unknown argument: ' + x);
  }
  return a;
}
function resolveBrowser(explicit) {
  if (explicit) { if (!existsSync(explicit)) throw new Error('browser not found: ' + explicit); return explicit; }
  const keys = [process.env.WEB_MV3_E2E_BROWSER, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe'];
  for (const c of keys) if (c && existsSync(c)) return c;
  throw new Error('no Edge browser found');
}
class CdpClient {
  constructor(url) { this.url = url; this.ws = null; this.nextId = 0; this.pending = new Map(); }
  connect() {
    return new Promise((ok, bad) => {
      const ws = new WebSocket(this.url); this.ws = ws;
      ws.onopen = () => ok();
      ws.onerror = () => bad(new Error('CDP open error'));
      ws.onmessage = (event) => { const m = JSON.parse(String(event.data)); if (typeof m.id !== 'number') return; const p = this.pending.get(m.id); if (!p) return; this.pending.delete(m.id); if (m.error) p.reject(new Error('CDP ' + p.method + ': ' + JSON.stringify(m.error))); else p.resolve(m.result); };
      ws.onclose = () => { for (const p of this.pending.values()) p.reject(new Error('CDP closed')); this.pending.clear(); };
    });
  }
  send(method, params = {}) { const id = ++this.nextId; return new Promise((ok, bad) => { this.pending.set(id, { method, resolve: ok, reject: bad }); this.ws.send(JSON.stringify({ id, method, params })); }); }
  close() { try { this.ws && this.ws.close(); } catch { /* ignore */ } }
}
async function waitFor(fn, ms, label) { const end = Date.now() + ms; let err = null; for (;;) { try { const v = await fn(); if (v) return v; } catch (e) { err = e; } if (Date.now() > end) throw new Error('timeout waiting for ' + label + (err ? ': ' + err.message : '')); await sleep(100); } }
async function targets(port) { try { const r = await fetch('http://127.0.0.1:' + port + '/json/list'); return r.ok ? await r.json() : []; } catch { return []; } }
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === 'EPERM'; } }

const VARIANTS = [
  { name: 'host-edge-extension', path: 'straight', strokeStyle: 'solid', content: 'Host edge extension note' },
  { name: 'dashed-bezier', path: { kind: 'bezier', bend: -24 }, strokeStyle: 'dashed', content: 'Dashed curve note' },
  { name: 'rounded-elbow', path: { kind: 'elbow', orientation: 'vertical-first', cornerRadius: 8 }, strokeStyle: 'solid', anchorEdge: 'right', content: 'Elbow line note' },
  { name: 'bracket-elbow', path: { kind: 'elbow', orientation: 'horizontal-first', cornerRadius: 5, via: [{ from: 'anchor', dx: 12, dy: 0 }, { from: 'anchor', dx: 12, dy: 26 }, { from: 'target', dx: -12, dy: 26 }, { from: 'target', dx: -12, dy: 0 }] }, strokeStyle: 'dashed', content: 'Bracket note' },
];

function fixtureHtml() {
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Connector Dynamic Reflow E2E</title>',
    '<style>',
    'html,body{margin:0;padding:0;height:2300px;background:rgb(248,250,252);color:rgb(15,23,42);font:16px/24px Arial,sans-serif}',
    '#scene{position:relative;width:100%;height:2300px}',
    '#host-anchor{position:absolute;left:160px;top:220px;width:240px;height:64px;box-sizing:border-box;border:2px dashed rgb(30,58,138);border-radius:12px;background-color:rgb(238,242,255);color:rgb(15,23,42);font:16px/24px Arial,sans-serif;padding:8px 12px}',
    '#obstacle-one{position:absolute;left:470px;top:200px;width:180px;height:140px;background-color:rgb(219,234,254)}',
    '#obstacle-two{position:absolute;left:40px;top:360px;width:260px;height:80px;background-color:rgb(254,243,199)}',
    '#focus-probe{position:absolute;left:40px;top:500px;width:260px;height:28px;box-sizing:border-box}',
    '</style><script type="importmap">{"imports":{"perfect-freehand":"/vendor/perfect-freehand.mjs"}}<\/script></head><body>',
    '<div id="scene" aria-label="Connector dynamic reflow scene">',
    '<button id="host-anchor" type="button">Host anchor button for connector tracking</button>',
    '<div id="obstacle-one" data-reflow-obstacle="1">Paragraph obstacle one</div>',
    '<div id="obstacle-two" data-reflow-obstacle="1">Paragraph obstacle two</div>',
    '<input id="focus-probe" value="focus stays here">',
    '</div>',
    '<script type="module">import("/src/web-mv3/connector-dynamic-reflow.js").then((m) => { window.__ntCDR = m; window.__ntReady = true; }).catch((e) => { window.__ntImportError = String(e && e.stack || e); });<\/script>',
    '</body></html>',
  ].join('\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const browserPath = resolveBrowser(args.browser);
  for (const name of ['web-mv3/connector-dynamic-reflow.js', 'web-mv3/connector-primitive.js', 'web-mv3/dynamic-reflow.js', 'web-mv3/occlusion-placement.js', 'host-border-connector-fusion.js', 'host-border-style-sampler.js']) {
    assert.ok(existsSync(join(distRoot, name)), 'missing compiled module ' + name + '; run npm --prefix runtime run build');
  }
  const server = http.createServer((req, res) => {
    const p = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (p === '/' || p === '/index.html') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(fixtureHtml()); return; }
    if (p === '/vendor/perfect-freehand.mjs') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' }); res.end(readFileSync(join(root, 'node_modules', 'perfect-freehand', 'dist', 'esm', 'index.mjs'))); return; }
    if (p.startsWith('/src/')) {
      const rel = decodeURIComponent(p.slice(5));
      const file = resolve(distRoot, rel);
      if (!file.startsWith(distRoot) || !file.endsWith('.js') || !existsSync(file)) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' }); res.end(readFileSync(file)); return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found');
  });
  await new Promise((ok, bad) => { server.once('error', bad); server.listen(0, '127.0.0.1', ok); });
  const pageUrl = 'http://127.0.0.1:' + server.address().port + '/';
  const profileDir = mkdtempSync(join(tmpdir(), 'newtype-connector-dynamic-reflow-e2e-'));
  let browser = null; let stderr = ''; let port = 0; const clients = []; let summary = null; let failure = null; let cleanup = null; let product = 'unknown';
  try {
    const bArgs = ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--user-data-dir=' + profileDir, '--remote-debugging-port=0', '--disable-extensions', '--window-size=1280,900', pageUrl];
    browser = spawn(browserPath, bArgs, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    browser.stderr.on('data', (c) => { stderr += c.toString(); if (stderr.length > 16000) stderr = stderr.slice(-16000); });
    const portFile = join(profileDir, 'DevToolsActivePort');
    await waitFor(() => { if (browser.exitCode !== null) throw new Error('browser exited: ' + stderr.slice(-1000)); if (!existsSync(portFile)) return false; const lines = readFileSync(portFile, 'utf8').trim().split(/\r?\n/); if (lines.length < 2 || !/^[0-9]+$/.test(lines[0])) return false; port = Number(lines[0]); return true; }, args.timeoutMs, 'DevToolsActivePort');
    const pageT = await waitFor(async () => (await targets(port)).find((t) => t.type === 'page' && t.url.startsWith('http://127.0.0.1:')) || null, args.timeoutMs, 'page target');
    const page = new CdpClient(pageT.webSocketDebuggerUrl); await page.connect(); clients.push(page);
    try { const v = await page.send('Browser.getVersion', {}); if (v && typeof v.product === 'string') product = v.product; } catch { /* ignore */ }
    assert(product.includes('Edg/159.'), 'real Edge 159 required: ' + product);
    const evaluate = async (expression) => { const r = await page.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error('page eval failed: ' + JSON.stringify(r.exceptionDetails)); return r.result ? r.result.value : undefined; };
    await waitFor(async () => (await evaluate('window.__ntReady === true')) === true, args.timeoutMs, 'connector-dynamic-reflow module load');
    const setup = await evaluate('(() => {' +
      ' window.__ntOrigRaf = window.requestAnimationFrame.bind(window);' +
      ' window.__ntCancelRaf = window.cancelAnimationFrame.bind(window);' +
      ' window.__ntRafRequests = 0;' +
      ' window.__ntRequestFrame = (cb) => { window.__ntRafRequests += 1; return window.__ntOrigRaf(cb); };' +
      ' window.__ntFrames2 = () => new Promise((resolve) => window.__ntOrigRaf(() => window.__ntOrigRaf(() => resolve())));' +
      ' window.__ntWaitFor = async (test, ms) => { const start = performance.now(); for (;;) { if (test()) return true; if (performance.now() - start > ms) return false; await new Promise((resolve) => window.__ntOrigRaf(resolve)); } };' +
      ' window.__ntScene = document.getElementById("scene");' +
      ' window.__ntAnchor = document.getElementById("host-anchor");' +
      ' window.__ntReadLayout = () => {' +
      '   const h = document.getElementById("host-anchor"); if (!h || h.isConnected === false) return null;' +
      '   const r = h.getBoundingClientRect(); if (!(r.width > 0) || !(r.height > 0)) return null;' +
      '   const obstacles = []; for (const el of document.querySelectorAll("[data-reflow-obstacle]")) { const b = el.getBoundingClientRect(); obstacles.push({ id: el.id, kind: "element", rect: { x: b.x, y: b.y, width: b.width, height: b.height } }); }' +
      '   return { viewport: { width: innerWidth, height: innerHeight }, anchor: { x: r.x, y: r.y, width: r.width, height: r.height }, obstacles };' +
      ' };' +
      ' window.__ntChromeOffenders = () => {' +
      '   let offenders = 0;' +
      '   for (const el of document.querySelectorAll("[data-newtype-connector-dynamic-reflow=\\"1\\"]")) {' +
      '     const s = getComputedStyle(el);' +
      '     const widths = ["borderTopWidth","borderRightWidth","borderBottomWidth","borderLeftWidth"];' +
      '     if (widths.some((k) => parseFloat(s[k]) !== 0) || parseFloat(s.borderTopLeftRadius) !== 0 || parseFloat(s.borderTopRightRadius) !== 0 || parseFloat(s.borderBottomRightRadius) !== 0 || parseFloat(s.borderBottomLeftRadius) !== 0 || s.boxShadow !== "none" || s.backgroundColor !== "rgba(0, 0, 0, 0)" || s.backgroundImage !== "none" || s.outlineStyle !== "none" || s.pointerEvents !== "none") offenders += 1;' +
      '   }' +
      '   return offenders;' +
      ' };' +
      ' window.__ntInspect = () => {' +
      '   const c = window.__ntCtrl; const s = c.stats(); const w = c.connectorElement; const t = c.contentElement; const p = c.plan;' +
      '   const path = w ? w.querySelector("path[data-connector-path]") : null;' +
      '   const ar = document.getElementById("host-anchor") ? document.getElementById("host-anchor").getBoundingClientRect() : null;' +
      '   const fp = document.getElementById("focus-probe");' +
      '   return { stats: { updateCount: s.updateCount, eventCount: s.eventCount, layoutReadCount: s.layoutReadCount, unavailableCount: s.unavailableCount, mountCount: s.mountCount, unmountCount: s.unmountCount, renderCount: s.renderCount, mounted: s.mounted, lastReason: s.lastReason },' +
      '     update: s.lastUpdate ? { reason: s.lastUpdate.reason, rect: s.lastUpdate.rect, eventToReflowMs: s.lastUpdate.eventToReflowMs, reflowMs: s.lastUpdate.reflowMs, withinFrame: s.lastUpdate.withinFrame, moved: s.lastUpdate.moved, placement: { ok: s.lastUpdate.placement.ok, overlapArea: s.lastUpdate.placement.overlapArea, edge: s.lastUpdate.placement.edge, fitsViewport: s.lastUpdate.placement.fitsViewport } } : null,' +
      '     plan: p ? { protocol: p.protocol, anchorKind: p.anchor.kind, anchorEdge: p.anchor.edge, anchorPoint: p.anchor.point, anchorRect: p.anchor.rect, targetPlacementOk: p.target.placementOk, targetRect: p.target.rect, targetPlacementRect: p.target.placement ? p.target.placement.rect : null, pathKind: p.path.kind, pathD: p.path.d, strokeStyle: p.stroke.style, strokeWidth: p.stroke.width, strokeColor: p.stroke.color, markerCount: p.marker.items.length, chrome: p.chrome, contentStyle: p.content.style } : null,' +
      '     dom: { connectorCount: document.querySelectorAll("[data-newtype-connector-dynamic-reflow=\\"1\\"]").length, svgCount: document.querySelectorAll("svg").length, wrapperConnected: w ? w.isConnected : false, contentConnected: t ? t.isConnected : false, pathKindAttr: path ? path.getAttribute("data-connector-path") : null, pathD: path ? path.getAttribute("d") : null, pathLength: path ? path.getTotalLength() : null, markerCount: w ? w.querySelectorAll("path[data-connector-marker]").length : 0, chromeOffenders: window.__ntChromeOffenders() },' +
      '     anchorRect: ar ? { x: ar.x, y: ar.y, width: ar.width, height: ar.height } : null,' +
      '     viewport: { width: innerWidth, height: innerHeight }, focus: { activeId: document.activeElement ? document.activeElement.id : null, start: fp ? fp.selectionStart : null, end: fp ? fp.selectionEnd : null },' +
      '   };' +
      ' };' +
      ' window.__ntMake = (variant) => {' +
      '   window.__ntCtrl = window.__ntCDR.createWebMv3ConnectorDynamicReflow({ window, document, anchorElement: document.getElementById("host-anchor"), readLayout: window.__ntReadLayout,' +
      '     config: { size: { width: 260, height: 56 }, preferredEdges: ["right","left","bottom","top"], gap: 8, viewportInset: 8 },' +
      '     connector: { path: variant.path, anchorEdge: variant.anchorEdge || "nearest", stroke: { style: variant.strokeStyle, width: 2 }, marker: { start: "dot", end: "arrow", size: 9 }, content: variant.content },' +
      '     mutationObserver: MutationObserver, mutationRoot: window.__ntScene, requestAnimationFrame: window.__ntRequestFrame, cancelAnimationFrame: window.__ntCancelRaf, container: document.body });' +
      '   return window.__ntCtrl;' +
      ' };' +
      ' window.__ntVariants = ' + JSON.stringify(VARIANTS) + ';' +
      ' const fp = document.getElementById("focus-probe"); fp.focus(); fp.setSelectionRange(2, 5);' +
      ' return JSON.stringify({ viewport: { width: innerWidth, height: innerHeight }, activeId: document.activeElement && document.activeElement.id, selectionStart: fp.selectionStart, selectionEnd: fp.selectionEnd, variants: window.__ntVariants.length });' +
      '})()');
    const setupInfo = JSON.parse(setup);
    assert.equal(setupInfo.activeId, 'focus-probe'); assert.equal(setupInfo.selectionStart, 2); assert.equal(setupInfo.selectionEnd, 5);

    const scrollScript = '(async () => {' +
      ' const out = [];' +
      ' for (const variant of window.__ntVariants) {' +
      '   window.scrollTo(0, 0); await window.__ntFrames2();' +
      '   if (window.__ntCtrl) { try { window.__ntCtrl.stop(); } catch {} window.__ntCtrl = null; }' +
      '   const ctrl = window.__ntMake(variant); window.__ntCtrl = ctrl;' +
      '   const initUpdate = ctrl.start(); if (!initUpdate) throw new Error("initial update missing for " + variant.name);' +
      '   const initial = window.__ntInspect();' +
      '   const rafBefore = window.__ntRafRequests; const countBefore = ctrl.stats().updateCount;' +
      '   window.scrollTo(0, 120);' +
      '   const moved = await window.__ntWaitFor(() => ctrl.stats().updateCount > countBefore, 4000); if (!moved) throw new Error("scroll update timeout for " + variant.name);' +
      '   await window.__ntFrames2();' +
      '   const after = window.__ntInspect();' +
      '   out.push({ name: variant.name, initial, after, rafRequests: window.__ntRafRequests - rafBefore, scrollY: window.scrollY });' +
      '   ctrl.stop(); if (window.__ntCtrl === ctrl) window.__ntCtrl = null;' +
      '   if (document.querySelectorAll("[data-newtype-connector-dynamic-reflow=\\"1\\"]").length !== 0) throw new Error("stop left connector nodes for " + variant.name);' +
      ' }' +
      ' window.scrollTo(0, 0); await window.__ntFrames2();' +
      ' return JSON.stringify(out);' +
      '})()';
    const scrollRaw = await evaluate(scrollScript);
    const scrollResults = JSON.parse(scrollRaw);
    assert.equal(scrollResults.length, 4);
    for (const r of scrollResults) {
      assert.equal(r.after.stats.updateCount, 2, r.name + ' scroll update count');
      assert.equal(r.after.stats.lastReason, 'scroll');
      assert.equal(r.after.stats.layoutReadCount, 2, r.name + ' one shared layout read');
      assert.equal(r.after.update.withinFrame, true, r.name + ' withinFrame');
      assert.equal(r.after.update.placement.ok, true, r.name + ' zero overlap');
      assert.equal(r.after.update.moved, true, r.name + ' moved');
      assert.equal(r.after.plan.anchorRect.y, r.initial.plan.anchorRect.y - 120, r.name + ' anchor follows scroll');
      assert.equal(r.after.plan.anchorRect.x, r.initial.plan.anchorRect.x);
      assert.equal(r.after.plan.anchorPoint.y, r.initial.plan.anchorPoint.y - 120, r.name + ' anchor point follows scroll');
      assert.equal(r.after.plan.targetPlacementRect.y, r.after.update.rect.y, r.name + ' target landing follows');
      assert.notEqual(r.after.plan.pathD, r.initial.plan.pathD, r.name + ' path recalculated');
      assert.equal(r.after.dom.pathKindAttr, r.after.plan.pathKind, r.name + ' DOM path kind');
      assert.equal(r.after.dom.pathLength >= 8, true, r.name + ' visible path length');
      assert.equal(r.after.dom.connectorCount, 2, r.name + ' wrapper + content nodes');
      assert.equal(r.after.dom.chromeOffenders, 0, r.name + ' zero chrome');
      assert.equal(r.after.dom.markerCount, r.after.plan.markerCount, r.name + ' marker DOM count');
      assert.equal(r.after.focus.activeId, 'focus-probe'); assert.equal(r.after.focus.start, 2); assert.equal(r.after.focus.end, 5);
      assert.equal(r.rafRequests, 1, r.name + ' one rAF request per scroll burst');
    }

    // Dedicated viewport resize + DOM mutation/layout shift + cleanup/restore on the bracket variant.
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1000, height: 700, deviceScaleFactor: 1, mobile: false });
    const startBracket = await evaluate('(() => { window.__ntCtrl = window.__ntMake(window.__ntVariants[3]); const u = window.__ntCtrl.start(); if (!u) throw new Error("bracket initial missing"); return JSON.stringify(window.__ntInspect()); })()');
    const bracketInitial = JSON.parse(startBracket);
    assert.equal(bracketInitial.viewport.width, 1000); assert.equal(bracketInitial.viewport.height, 700);
    assert.equal(bracketInitial.plan.pathKind, 'elbow');
    const beforeResizeCount = bracketInitial.stats.updateCount;
    await page.send('Emulation.setDeviceMetricsOverride', { width: 820, height: 320, deviceScaleFactor: 1, mobile: false });
    const resizeWait = await evaluate('(async () => { const ctrl = window.__ntCtrl; const start = performance.now(); while (ctrl.stats().updateCount <= ' + beforeResizeCount + ') { if (performance.now() - start > 4000) return false; await new Promise((r) => window.__ntOrigRaf(r)); } await window.__ntFrames2(); return true; })()');
    assert.equal(resizeWait, true, 'viewport resize reflow timeout');
    const bracketAfterResize = JSON.parse(await evaluate('JSON.stringify(window.__ntInspect())'));
    assert.equal(bracketAfterResize.stats.lastReason, 'resize');
    assert.equal(bracketAfterResize.viewport.width, 820); assert.equal(bracketAfterResize.viewport.height, 320);
    assert.equal(bracketAfterResize.update.withinFrame, true, 'resize withinFrame');
    assert.equal(bracketAfterResize.update.placement.ok, true, 'resize zero overlap');
    assert.notDeepEqual(bracketAfterResize.update.rect, bracketInitial.update.rect, 'resize must replan the landing rect');
    assert.equal(bracketAfterResize.plan.anchorRect.y, bracketInitial.plan.anchorRect.y, 'resize keeps same anchor y');
    assert.equal(bracketAfterResize.plan.targetPlacementRect.y, bracketAfterResize.update.rect.y);
    assert.equal(bracketAfterResize.dom.chromeOffenders, 0);

    const previousRect = bracketAfterResize.update.rect;
    const mutationRaw = await evaluate('(async () => {' +
      ' const ctrl = window.__ntCtrl; const beforeCount = ctrl.stats().updateCount; const prev = ' + JSON.stringify(previousRect) + ';' +
      ' const p = document.createElement("div"); p.id = "nt-mutation-block"; p.setAttribute("data-reflow-obstacle", "1"); p.textContent = "loaded barrier";' +
      ' p.style.cssText = "position:absolute;left:" + prev.x + "px;top:" + (prev.y - 4) + "px;width:" + prev.width + "px;height:44px;background:rgb(254,226,226);margin:0;padding:2px;box-sizing:border-box";' +
      ' window.__ntScene.appendChild(p);' +
      ' const changed = await window.__ntWaitFor(() => ctrl.stats().updateCount > beforeCount, 4000); if (!changed) throw new Error("mutation update timeout");' +
      ' await window.__ntFrames2();' +
      ' return JSON.stringify(window.__ntInspect());' +
      '})()');
    const bracketAfterMutation = JSON.parse(mutationRaw);
    assert.equal(bracketAfterMutation.stats.lastReason, 'mutation');
    assert.equal(bracketAfterMutation.update.placement.ok, true, 'mutation zero overlap');
    assert.equal(bracketAfterMutation.update.moved, true, 'mutation moved the landing rect');
    assert.notDeepEqual(bracketAfterMutation.update.rect, previousRect, 'mutation shifted the target landing');
    assert.equal(bracketAfterMutation.plan.targetPlacementRect.y, bracketAfterMutation.update.rect.y);
    assert.equal(bracketAfterMutation.dom.chromeOffenders, 0);

    // Off-screen scroll: the connector and content slot must vanish immediately, not remain at stale coordinates.
    const offscreenRaw = await evaluate('(async () => {' +
      ' const ctrl = window.__ntCtrl; const oldWrapper = ctrl.connectorElement; window.__ntOldWrapper = oldWrapper;' +
      ' window.scrollTo(0, 1000);' +
      ' const hidden = await window.__ntWaitFor(() => ctrl.stats().mounted === false, 4000); if (!hidden) throw new Error("offscreen cleanup timeout");' +
      ' await window.__ntFrames2();' +
      ' return JSON.stringify({ inspect: window.__ntInspect(), oldWrapperConnected: oldWrapper ? oldWrapper.isConnected : null, bodyConnectorChildren: document.querySelectorAll("[data-newtype-connector-dynamic-reflow=\\"1\\"]").length, scrollY: window.scrollY });' +
      '})()');
    const offscreen = JSON.parse(offscreenRaw);
    assert.equal(offscreen.inspect.stats.mounted, false, 'offscreen anchor unmounted');
    assert.equal(offscreen.inspect.plan, null, 'cleanup clears plan');
    assert.equal(offscreen.inspect.dom.connectorCount, 0, 'offscreen leaves zero connector nodes');
    assert.equal(offscreen.inspect.dom.svgCount, 0, 'offscreen leaves zero orphan SVG');
    assert.equal(offscreen.oldWrapperConnected, false, 'old wrapper detached');
    assert.equal(offscreen.scrollY > 0, true);

    const restoredAfterScroll = JSON.parse(await evaluate('(async () => { window.scrollTo(0, 0); const ctrl = window.__ntCtrl; const ok = await window.__ntWaitFor(() => ctrl.stats().mounted === true, 4000); if (!ok) throw new Error("scroll restore timeout"); await window.__ntFrames2(); return JSON.stringify(window.__ntInspect()); })()'));
    assert.equal(restoredAfterScroll.stats.mounted, true, 'scroll restoration');
    assert.equal(restoredAfterScroll.dom.connectorCount, 2, 'restored wrapper + content');
    assert.equal(restoredAfterScroll.dom.chromeOffenders, 0);

    // Zero rect: shrink the host anchor; must unmount, then restore when shown again.
    const zeroRaw = await evaluate('(async () => {' +
      ' const ctrl = window.__ntCtrl; const anchor = document.getElementById("host-anchor");' +
      ' anchor.style.display = "none";' +
      ' const hid = await window.__ntWaitFor(() => ctrl.stats().mounted === false, 4000); if (!hid) throw new Error("zero-rect cleanup timeout");' +
      ' await window.__ntFrames2();' +
      ' const hidden = { inspect: window.__ntInspect(), svgs: document.querySelectorAll("svg").length };' +
      ' anchor.style.display = "";' +
      ' const shown = await window.__ntWaitFor(() => ctrl.stats().mounted === true, 4000); if (!shown) throw new Error("zero-rect restore timeout");' +
      ' await window.__ntFrames2();' +
      ' return JSON.stringify({ hidden, restored: window.__ntInspect() });' +
      '})()');
    const zero = JSON.parse(zeroRaw);
    assert.equal(zero.hidden.inspect.stats.mounted, false, 'zero-rect anchor unmounted');
    assert.equal(zero.hidden.inspect.dom.connectorCount, 0, 'zero-rect leaves zero connector nodes');
    assert.equal(zero.hidden.svgs, 0, 'zero-rect leaves zero orphan SVG');
    assert.equal(zero.restored.stats.mounted, true, 'zero-rect restore');
    assert.equal(zero.restored.dom.connectorCount, 2);

    // Removed from the DOM: remove the host anchor, verify cleanup; reinsert, verify restoration.
    const removedRaw = await evaluate('(async () => {' +
      ' const ctrl = window.__ntCtrl; const anchor = document.getElementById("host-anchor"); const parent = anchor.parentNode;' +
      ' anchor.remove();' +
      ' const hid = await window.__ntWaitFor(() => ctrl.stats().mounted === false, 4000); if (!hid) throw new Error("removed-anchor cleanup timeout");' +
      ' await window.__ntFrames2();' +
      ' const hidden = { inspect: window.__ntInspect(), anchorPresent: !!document.getElementById("host-anchor"), svgs: document.querySelectorAll("svg").length };' +
      ' parent.appendChild(anchor);' +
      ' const shown = await window.__ntWaitFor(() => ctrl.stats().mounted === true, 4000); if (!shown) throw new Error("removed-anchor restore timeout");' +
      ' await window.__ntFrames2();' +
      ' return JSON.stringify({ hidden, restored: window.__ntInspect(), anchorPresent: !!document.getElementById("host-anchor") });' +
      '})()');
    const removed = JSON.parse(removedRaw);
    assert.equal(removed.hidden.inspect.stats.mounted, false, 'removed anchor unmounted');
    assert.equal(removed.hidden.anchorPresent, false);
    assert.equal(removed.hidden.inspect.dom.connectorCount, 0, 'removed anchor leaves zero connector nodes');
    assert.equal(removed.hidden.svgs, 0, 'removed anchor leaves zero orphan SVG');
    assert.equal(removed.restored.stats.mounted, true, 'removed anchor restoration');
    assert.equal(removed.restored.dom.connectorCount, 2);
    assert.equal(removed.restored.dom.chromeOffenders, 0);

    const stopInfo = JSON.parse(await evaluate('(() => { const ctrl = window.__ntCtrl; ctrl.stop(); return JSON.stringify({ nodes: document.querySelectorAll("[data-newtype-connector-dynamic-reflow=\\"1\\"]").length, svgs: document.querySelectorAll("svg").length, focus: { activeId: document.activeElement && document.activeElement.id, start: document.getElementById("focus-probe").selectionStart, end: document.getElementById("focus-probe").selectionEnd } }); })()'));
    assert.equal(stopInfo.nodes, 0); assert.equal(stopInfo.svgs, 0); assert.equal(stopInfo.focus.activeId, 'focus-probe'); assert.equal(stopInfo.focus.start, 2); assert.equal(stopInfo.focus.end, 5);

    summary = {
      ok: true, browser: browserPath, browserProduct: product, pageUrl, scrollResults,
      bracket: { initial: bracketInitial, afterResize: bracketAfterResize, afterMutation: bracketAfterMutation },
      cleanup: { offscreen: { stats: offscreen.inspect.stats, dom: offscreen.inspect.dom, oldWrapperConnected: offscreen.oldWrapperConnected }, zero: { hidden: zero.hidden.inspect.dom, restored: zero.restored.dom, stats: zero.restored.stats }, removed: { hidden: removed.hidden.inspect.dom, restored: removed.restored.dom, stats: removed.restored.stats } },
      stopInfo,
    };
  } catch (e) { failure = e; } finally {
    for (const c of clients) c.close();
    let browserExited = !browser || !pidAlive(browser.pid);
    if (browser && !browserExited) { spawnSync('taskkill', ['/PID', String(browser.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); const end = Date.now() + 6000; while (Date.now() < end && pidAlive(browser.pid)) await sleep(100); browserExited = !pidAlive(browser.pid); }
    await sleep(250); await new Promise((r) => { const t = setTimeout(r, 1500); server.close(() => { clearTimeout(t); r(); }); if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); });
    let profileRemoved = false; if (!args.keepTemp) { for (let i = 0; i < 20 && existsSync(profileDir); i += 1) { try { rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {} if (existsSync(profileDir)) await sleep(250); } profileRemoved = !existsSync(profileDir); }
    cleanup = { browserExited, profileRemoved, tempKept: args.keepTemp, serverClosed: !server.listening };
    if (summary) summary.cleanupInfo = cleanup;
  }
  console.log('cleanup: ' + JSON.stringify(cleanup));
  if (summary) console.log('CONNECTOR_DYNAMIC_REFLOW_E2E_RESULT=' + JSON.stringify(summary));
  if (failure) throw failure;
  assert.equal(cleanup.browserExited, true); if (!args.keepTemp) assert.equal(cleanup.profileRemoved, true); assert.equal(cleanup.serverClosed, true);
}
main().catch((e) => { console.error('CONNECTOR_DYNAMIC_REFLOW_E2E_FAILED: ' + (e && e.stack ? e.stack : String(e))); process.exitCode = 1; });
