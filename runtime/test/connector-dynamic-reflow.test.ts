import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CONNECTOR_DYNAMIC_REFLOW_ATTRIBUTE,
  CONNECTOR_DYNAMIC_REFLOW_CONTENT_ATTRIBUTE,
  CONNECTOR_DYNAMIC_REFLOW_PROTOCOL,
  createWebMv3ConnectorDynamicReflow,
  isConnectorDynamicReflowAnchorVisible,
  occlusionOverlapArea,
  planConnector,
  type ConnectorPathSpec,
  type ConnectorPlan,
  type DynamicReflowLayout,
  type DynamicReflowMutationObserverFactory,
  type ZeroOcclusionPlacementResult,
} from '../src/index.js';

type Listener = (...args: any[]) => void;
class FakeEventTarget {
  readonly listeners = new Map<string, Set<Listener>>();
  addEventListener(type: string, listener: Listener, _options?: unknown): void {
    const set = this.listeners.get(type) ?? new Set<Listener>();
    set.add(listener); this.listeners.set(type, set);
  }
  removeEventListener(type: string, listener: Listener, _options?: unknown): void {
    this.listeners.get(type)?.delete(listener);
  }
  dispatch(type: string): void { for (const listener of [...(this.listeners.get(type) ?? new Set<Listener>())]) listener({ type }); }
  listenerCount(type: string): number { return this.listeners.get(type)?.size ?? 0; }
}
class FakeWindow extends FakeEventTarget {}

class FakeElement {
  readonly attributes = new Map<string, string>();
  readonly style = { cssText: '' };
  innerHTML = '';
  textContent = '';
  isConnected = false;
  parentNode: FakeElement | null = null;
  readonly children: FakeElement[] = [];
  constructor(readonly tagName: string) {}
  setAttribute(name: string, value: string): void { this.attributes.set(name, String(value)); }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
  removeAttribute(name: string): void { this.attributes.delete(name); }
  appendChild(child: FakeElement): FakeElement {
    if (child.parentNode) child.parentNode.removeChild(child);
    this.children.push(child);
    child.parentNode = this;
    child.isConnected = this.isConnected;
    return child;
  }
  removeChild(child: FakeElement): void {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    child.parentNode = null;
    child.isConnected = false;
  }
  remove(): void { this.parentNode?.removeChild(this); this.isConnected = false; }
}
class FakeDocument {
  readonly documentElement = new FakeElement('html');
  readonly body = new FakeElement('body');
  constructor() { this.documentElement.isConnected = true; this.documentElement.appendChild(this.body); this.body.isConnected = true; }
  createElement(tag: string): FakeElement { return new FakeElement(tag.toLowerCase()); }
  get allNodes(): FakeElement[] { return this.documentElement.children.flatMap((child) => [child, ...child.children]); }
}

let lastObserver: FakeMutationObserver | null = null;
class FakeMutationObserver {
  connected = false;
  constructor(private readonly callback: (records?: readonly unknown[]) => void) { lastObserver = this; }
  observe(): void { this.connected = true; }
  disconnect(): void { this.connected = false; }
  fire(records: readonly unknown[] = []): void { this.callback(records); }
}

interface Frame { readonly id: number; readonly callback: (time: number) => void; }
function makeFrames() {
  const queue: Frame[] = [];
  let nextId = 1;
  return {
    queue,
    request: (callback: (time: number) => void): number => { const id = nextId++; queue.push({ id, callback }); return id; },
    cancel: (id: number): void => { const i = queue.findIndex((frame) => frame.id === id); if (i >= 0) queue.splice(i, 1); },
    flush(): number { const pending = queue.splice(0); for (const frame of pending) frame.callback(16); return pending.length; },
  };
}

const BASE_LAYOUT: DynamicReflowLayout = {
  viewport: { width: 1000, height: 600 },
  anchor: { x: 300, y: 200, width: 200, height: 100 },
  obstacles: [],
};
const CONFIG = { size: { width: 160, height: 64 }, preferredEdges: ['right', 'left', 'bottom', 'top'] as const, gap: 8 };

function connectorPlan(layout: DynamicReflowLayout, placement: ZeroOcclusionPlacementResult, path: ConnectorPathSpec = 'straight'): ConnectorPlan {
  return planConnector({
    anchor: { kind: 'rect-edge', rect: layout.anchor, edge: 'right', align: 'center' },
    target: { kind: 'placement', placement, edge: 'left', align: 'center' },
    path,
    stroke: { style: 'dashed', width: 2, color: 'rgb(30,58,138)' },
    marker: { start: 'dot', end: 'arrow' },
    content: 'dynamic connector note',
  });
}
function setup(build = (input: { layout: DynamicReflowLayout; placement: ZeroOcclusionPlacementResult }): ConnectorPlan | null => connectorPlan(input.layout, input.placement)) {
  const window = new FakeWindow();
  const document = new FakeDocument();
  const anchor = document.createElement('button') as unknown as Element;
  (anchor as unknown as { isConnected: boolean }).isConnected = true;
  const frames = makeFrames();
  let layout: DynamicReflowLayout | null = BASE_LAYOUT;
  const controller = createWebMv3ConnectorDynamicReflow({
    window: window as never,
    document: document as never,
    anchorElement: anchor,
    readLayout: () => layout,
    config: CONFIG,
    buildConnector: (input) => build({ layout: input.layout, placement: input.placement }),
    mutationObserver: FakeMutationObserver as unknown as DynamicReflowMutationObserverFactory,
    mutationRoot: document.body,
    requestAnimationFrame: frames.request,
    cancelAnimationFrame: frames.cancel,
  });
  return { window, document, anchor, frames, controller, setLayout: (next: DynamicReflowLayout | null) => { layout = next; } };
}

test('connector dynamic reflow: raf-coalesced scroll/resize/mutation updates anchor + placement with one layout read per frame', () => {
  const ctx = setup();
  const initial = ctx.controller.start();
  assert.ok(initial);
  assert.equal(initial.reason, 'initial');
  assert.equal(initial.placement.ok, true);
  assert.equal(ctx.controller.stats().layoutReadCount, 1);
  assert.equal(ctx.window.listenerCount('scroll'), 1);
  assert.equal(ctx.window.listenerCount('resize'), 1);
  const firstPlan = ctx.controller.plan!;
  assert.equal(firstPlan.protocol, 'newtype.connector-primitive.v1');
  assert.equal(firstPlan.anchor.point.x, 500);
  assert.equal(firstPlan.anchor.point.y, 250);
  assert.equal(firstPlan.target.placement!.rect.x, initial.rect.x);
  assert.ok(ctx.controller.connectorElement && ctx.controller.contentElement);

  // Scroll shift: anchor moves; the connector anchor and target landing point follow.
  ctx.setLayout({ ...BASE_LAYOUT, anchor: { ...BASE_LAYOUT.anchor, y: 260 } });
  ctx.window.dispatch('scroll');
  ctx.window.dispatch('resize');
  lastObserver!.fire([{ target: ctx.document.body }]);
  assert.equal(ctx.frames.queue.length, 1, 'scroll + resize + mutation must coalesce into one rAF callback');
  assert.equal(ctx.frames.flush(), 1);
  const afterScroll = ctx.controller.stats();
  assert.equal(afterScroll.updateCount, 2);
  assert.equal(afterScroll.lastReason, 'scroll');
  assert.equal(afterScroll.eventCount, 3);
  assert.equal(afterScroll.layoutReadCount, 2, 'one shared geometry read for the whole rAF burst');
  assert.equal(afterScroll.lastUpdate!.reason, 'scroll');
  assert.equal(afterScroll.lastUpdate!.placement.ok, true);
  assert.equal(afterScroll.lastUpdate!.withinFrame, true);
  assert.equal(ctx.controller.plan!.anchor.point.y, 310);
  assert.equal(ctx.controller.plan!.target.placement!.rect.y, afterScroll.lastUpdate!.rect.y);
  assert.equal(afterScroll.lastUpdate!.rect.y > initial.rect.y, true);

  // Real viewport resize shrinks the viewport and adds a right-side obstacle.
  ctx.setLayout({
    viewport: { width: 760, height: 520 },
    anchor: { x: 160, y: 140, width: 200, height: 100 },
    obstacles: [{ id: 'right-block', rect: { x: 368, y: 150, width: 100, height: 80 } }],
  });
  ctx.window.dispatch('resize');
  assert.equal(ctx.frames.queue.length, 1);
  ctx.frames.flush();
  const afterResize = ctx.controller.stats();
  assert.equal(afterResize.lastReason, 'resize');
  assert.equal(afterResize.updateCount, 3);
  assert.equal(afterResize.layoutReadCount, 3);
  const resizeUpdate = afterResize.lastUpdate!;
  assert.deepEqual(resizeUpdate.rect, { x: 180, y: 248, width: 160, height: 64 });
  assert.equal(resizeUpdate.placement.ok, true);
  assert.equal(resizeUpdate.placement.edge, 'bottom');
  assert.equal(occlusionOverlapArea(resizeUpdate.rect, ctx.document.body ? { x: 160, y: 140, width: 200, height: 100 } : { x: 0, y: 0, width: 0, height: 0 }), 0);
  assert.equal(afterResize.lastUpdate!.placement.overlaps.length, 0);
  assert.equal(ctx.controller.plan!.target.placement!.rect.x, 180);

  // DOM mutation/layout shift: a new block fills the old bottom slot; placement moves top, still zero overlap.
  const previous = resizeUpdate.rect;
  ctx.setLayout({
    ...({ viewport: { width: 760, height: 520 }, anchor: { x: 160, y: 140, width: 200, height: 100 } }),
    obstacles: [
      { id: 'right-block', rect: { x: 368, y: 150, width: 100, height: 80 } },
      { id: 'loaded-content', rect: { x: 180, y: previous.y - 6, width: 300, height: 60 } },
    ],
  });
  lastObserver!.fire([{ target: ctx.document.body, type: 'childList' }]);
  assert.equal(ctx.frames.queue.length, 1);
  ctx.frames.flush();
  const afterMutation = ctx.controller.stats();
  assert.equal(afterMutation.lastReason, 'mutation');
  assert.equal(afterMutation.updateCount, 4);
  assert.equal(afterMutation.layoutReadCount, 4);
  assert.equal(afterMutation.lastUpdate!.placement.ok, true);
  assert.equal(afterMutation.lastUpdate!.placement.edge, 'top');
  assert.equal(afterMutation.lastUpdate!.moved, true);
  assert.notDeepEqual(afterMutation.lastUpdate!.rect, previous);
  assert.equal(ctx.controller.plan!.anchor.point.x, 360);
  assert.equal(ctx.controller.plan!.target.placement!.rect.y, afterMutation.lastUpdate!.rect.y);
  ctx.controller.stop();
  assert.equal(ctx.window.listenerCount('scroll'), 0);
  assert.equal(ctx.window.listenerCount('resize'), 0);
  assert.equal(ctx.controller.stats().mounted, false);
});

const PATH_CASES: readonly { name: string; kind: 'straight' | 'elbow' | 'bezier'; path: ConnectorPathSpec }[] = [
  { name: 'host-edge extension straight', kind: 'straight', path: 'straight' },
  { name: 'dashed bezier curve', kind: 'bezier', path: { kind: 'bezier', bend: -18 } },
  { name: 'rounded elbow', kind: 'elbow', path: { kind: 'elbow', orientation: 'vertical-first', cornerRadius: 8 } },
  { name: 'bracket via elbow', kind: 'elbow', path: { kind: 'elbow', orientation: 'horizontal-first', cornerRadius: 4, via: [{ from: 'anchor', dx: 12, dy: 0 }, { from: 'anchor', dx: 12, dy: 24 }, { from: 'target', dx: -12, dy: 24 }, { from: 'target', dx: -12, dy: 0 }] } },
];

test('connector dynamic reflow: straight, dashed bezier, elbow and bracket paths re-anchor on scroll', () => {
  for (const pathCase of PATH_CASES) {
    const ctx = setup(({ layout, placement }) => connectorPlan(layout, placement, pathCase.path));
    ctx.controller.start();
    assert.equal(ctx.controller.plan!.path.kind, pathCase.kind, pathCase.name);
    const initialD = ctx.controller.plan!.path.d;
    ctx.setLayout({ ...BASE_LAYOUT, anchor: { ...BASE_LAYOUT.anchor, y: 260 } });
    ctx.window.dispatch('scroll');
    assert.equal(ctx.frames.queue.length, 1);
    ctx.frames.flush();
    assert.equal(ctx.controller.stats().lastReason, 'scroll', pathCase.name);
    assert.equal(ctx.controller.stats().updateCount, 2, pathCase.name);
    assert.equal(ctx.controller.plan!.anchor.rect!.y, 260, pathCase.name + ' anchor y');
    assert.equal(ctx.controller.plan!.target.placement!.rect.y, ctx.controller.stats().lastUpdate!.rect.y, pathCase.name + ' target');
    assert.notEqual(ctx.controller.plan!.path.d, initialD, pathCase.name + ' path must recalculate');
    const wrapper = ctx.controller.connectorElement!;
    assert.equal(wrapper.getAttribute('data-connector-path-kind'), pathCase.kind);
    assert.ok(wrapper.innerHTML.includes('data-connector-path="' + pathCase.kind + '"'), pathCase.name);
    const content = ctx.controller.contentElement!;
    assert.equal(content.getAttribute(CONNECTOR_DYNAMIC_REFLOW_CONTENT_ATTRIBUTE), '1');
    assert.equal(content.style.cssText.includes('border:0'), true);
    assert.equal(content.style.cssText.includes('box-shadow:none'), true);
    assert.equal(content.style.cssText.includes('background:transparent'), true);
    assert.equal(wrapper.style.cssText.includes('border:0'), true);
    ctx.controller.stop();
  }
});

test('connector dynamic reflow: unavailable anchor unmounts all nodes, restores on re-show, and removes false ghosts', () => {
  const ctx = setup();
  assert.ok(ctx.controller.start());
  assert.equal(ctx.controller.stats().mounted, true);
  assert.equal(ctx.document.body.children.length, 2);
  const firstWrapper = ctx.controller.connectorElement!;
  const firstContent = ctx.controller.contentElement!;
  assert.equal(firstWrapper.getAttribute(CONNECTOR_DYNAMIC_REFLOW_ATTRIBUTE), '1');
  assert.equal(ctx.controller.stats().protocol, CONNECTOR_DYNAMIC_REFLOW_PROTOCOL);

  // zero-size anchor
  ctx.setLayout({ ...BASE_LAYOUT, anchor: { ...BASE_LAYOUT.anchor, width: 0, height: 0 } });
  ctx.window.dispatch('scroll'); ctx.frames.flush();
  assert.equal(ctx.controller.stats().mounted, false, 'zero-size anchor must unmount');
  assert.equal(ctx.document.body.children.length, 0, 'no orphan SVG/DOM nodes after zero-size anchor');
  assert.equal(ctx.controller.plan, null);
  assert.equal(firstWrapper.isConnected, false);
  assert.equal(firstContent.isConnected, false);
  assert.equal(ctx.controller.stats().unavailableCount, 1);

  // Re-shown same geometry must restore even though no geometry changed.
  ctx.setLayout(BASE_LAYOUT);
  ctx.window.dispatch('scroll'); ctx.frames.flush();
  assert.equal(ctx.controller.stats().mounted, true);
  assert.equal(ctx.document.body.children.length, 2);
  assert.equal(ctx.controller.stats().mountCount, 2);

  // anchor fully off-screen after scroll
  ctx.setLayout({ ...BASE_LAYOUT, anchor: { ...BASE_LAYOUT.anchor, y: -400 } });
  ctx.window.dispatch('scroll'); ctx.frames.flush();
  assert.equal(ctx.controller.stats().mounted, false, 'offscreen anchor must unmount');
  assert.equal(ctx.document.body.children.length, 0);
  assert.equal(isConnectorDynamicReflowAnchorVisible({ ...BASE_LAYOUT, anchor: { ...BASE_LAYOUT.anchor, y: -400 } }, ctx.anchor), false);

  ctx.setLayout(BASE_LAYOUT);
  ctx.window.dispatch('scroll'); ctx.frames.flush();
  assert.equal(ctx.controller.stats().mounted, true);
  assert.equal(ctx.controller.stats().mountCount, 3);

  // anchor removed from DOM
  (ctx.anchor as unknown as { isConnected: boolean }).isConnected = false;
  ctx.window.dispatch('scroll'); ctx.frames.flush();
  assert.equal(ctx.controller.stats().mounted, false, 'removed anchor must unmount');
  assert.equal(ctx.document.body.children.length, 0);
  assert.equal(ctx.controller.stats().unavailableCount, 3);

  // re-inserted anchor restores a fresh connector + content pair
  (ctx.anchor as unknown as { isConnected: boolean }).isConnected = true;
  ctx.window.dispatch('scroll'); ctx.frames.flush();
  assert.equal(ctx.controller.stats().mounted, true);
  assert.equal(ctx.document.body.children.length, 2, 'exactly fresh wrapper + content, no orphan');
  assert.equal(ctx.controller.stats().mountCount, 4);
  assert.notEqual(ctx.document.body.children[0], firstWrapper, 'restore mounts fresh nodes');
  ctx.controller.stop();
  assert.equal(ctx.document.body.children.length, 0);
});

test('connector dynamic reflow: ignored self-mutations do not schedule another frame and stop cancels pending rAF', () => {
  const ctx = setup();
  ctx.controller.start();
  const framesAfterStart = ctx.frames.queue.length;
  const before = ctx.controller.stats();
  lastObserver!.fire([{ target: ctx.controller.connectorElement }]);
  lastObserver!.fire([{ target: ctx.document.body, addedNodes: [ctx.controller.connectorElement] }]);
  assert.equal(ctx.frames.queue.length, framesAfterStart, 'own DOM mutations must not schedule reflow');
  assert.equal(ctx.controller.stats().eventCount, before.eventCount);

  // Genuine external mutation schedules exactly one rAF, and stop cancels it.
  lastObserver!.fire([{ target: ctx.document.body, addedNodes: [ctx.document.createElement('div')] }]);
  assert.equal(ctx.frames.queue.length, 1);
  ctx.controller.stop();
  assert.equal(ctx.frames.queue.length, 0);
  assert.equal(ctx.controller.stats().mounted, false);
  assert.equal(ctx.document.body.children.length, 0);
  assert.equal(ctx.window.listenerCount('scroll'), 0);
});
