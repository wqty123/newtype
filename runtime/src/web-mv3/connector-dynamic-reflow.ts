/**
 * #374: dynamic zero-occlusion connector reflow.
 *
 * Composes the declarative connector primitive (#462/#469) with the #429/#443
 * dynamic reflow controller. The connector anchor and the zero-overlap target
 * placement are held as live data, never a cached once-placed SVG: scroll,
 * resize and DOM mutation bursts coalesce into one requestAnimationFrame read,
 * plan and DOM write pass. When the anchor is removed, zero-sized or fully
 * outside the viewport the rendered connector/content nodes are detached; a
 * later valid layout re-mounts fresh nodes because the reflow signature reset.
 */
import {
  planHostConnectorFusionFromSample,
  type HostConnectorFusionOptions,
} from '../host-border-connector-fusion.js';
import { sampleHostBorderStyle } from '../host-border-style-sampler.js';
import { connectorSvgMarkup, type ConnectorPlan } from './connector-primitive.js';
import {
  createDynamicReflowController,
  type DynamicReflowConfig,
  type DynamicReflowLayout,
  type DynamicReflowMutationObserverFactory,
  type DynamicReflowReason,
  type DynamicReflowScheduleKind,
  type DynamicReflowStats,
  type DynamicReflowUpdate,
  type DynamicReflowWindowLike,
} from './dynamic-reflow.js';
import type { ZeroOcclusionPlacementResult } from './occlusion-placement.js';

export const CONNECTOR_DYNAMIC_REFLOW_PROTOCOL = 'newtype.web-mv3.connector-dynamic-reflow.v1' as const;
export const CONNECTOR_DYNAMIC_REFLOW_ATTRIBUTE = 'data-newtype-connector-dynamic-reflow' as const;
export const CONNECTOR_DYNAMIC_REFLOW_CONTENT_ATTRIBUTE = 'data-newtype-connector-dynamic-content' as const;
export const CONNECTOR_DYNAMIC_REFLOW_DEFAULT_Z_INDEX = 2147483644;

/** The #469 fusion options except the reflow-owned target and clock. */
export type ConnectorDynamicReflowVisualOptions = Omit<HostConnectorFusionOptions, 'target' | 'now'>;

export interface ConnectorDynamicReflowDocumentLike {
  createElement(tagName: 'div'): HTMLElement;
  body?: HTMLElement | null;
  documentElement?: HTMLElement | null;
}

export interface ConnectorDynamicReflowBuildInput {
  readonly placement: ZeroOcclusionPlacementResult;
  readonly layout: DynamicReflowLayout;
  readonly anchorElement: Element;
}
export type ConnectorDynamicReflowBuilder = (input: ConnectorDynamicReflowBuildInput) => ConnectorPlan | null;

export interface ConnectorDynamicReflowOptions {
  readonly window: DynamicReflowWindowLike;
  readonly document: ConnectorDynamicReflowDocumentLike;
  readonly anchorElement: Element;
  /** Fresh viewport + anchor + obstacle geometry; return null when the anchor is unavailable. */
  readonly readLayout: () => DynamicReflowLayout | null;
  readonly config: DynamicReflowConfig;
  /** #469 host sampler/fusion options. Ignored when buildConnector is supplied. */
  readonly connector?: ConnectorDynamicReflowVisualOptions;
  /** Deterministic/custom planner hook; default samples the real anchor element and #469-fuses it. */
  readonly buildConnector?: ConnectorDynamicReflowBuilder;
  readonly container?: HTMLElement;
  readonly zIndex?: number;
  readonly mutationObserver?: DynamicReflowMutationObserverFactory;
  readonly mutationRoot?: unknown;
  readonly ignoreMutation?: (record: unknown) => boolean;
  /** Defaults to raf so a burst becomes one browser animation-frame pass. */
  readonly scheduleKind?: DynamicReflowScheduleKind;
  /** Defaults to true for connector tracking. */
  readonly observeScroll?: boolean;
  readonly now?: () => number;
  readonly queueMicrotask?: (callback: () => void) => void;
  readonly requestAnimationFrame?: (callback: (time: number) => void) => number;
  readonly cancelAnimationFrame?: (handle: number) => void;
  readonly onVisibilityChange?: (visible: boolean) => void;
}

export interface ConnectorDynamicReflowStats extends DynamicReflowStats {
  readonly protocol: typeof CONNECTOR_DYNAMIC_REFLOW_PROTOCOL;
  readonly mounted: boolean;
  readonly mountCount: number;
  readonly unmountCount: number;
  readonly renderCount: number;
  readonly buildFailureCount: number;
}

export interface ConnectorDynamicReflowController {
  /** Latest successful connector plan, or null after cleanup. */
  readonly plan: ConnectorPlan | null;
  readonly connectorElement: HTMLElement | null;
  readonly contentElement: HTMLElement | null;
  readonly containerElement: HTMLElement;
  start(): DynamicReflowUpdate | null;
  stop(): void;
  request(reason?: DynamicReflowReason): void;
  flush(reason?: DynamicReflowReason): DynamicReflowUpdate | null;
  stats(): ConnectorDynamicReflowStats;
}

const WRAPPER_STYLE = 'position:fixed;left:0;top:0;width:0;height:0;pointer-events:none;border:0;border-radius:0;box-shadow:none;background:transparent;outline:none;overflow:visible;';

function positionedConnectorSvg(svg: string): string {
  const box = /viewBox="([^"]+)"/.exec(svg);
  let left = 0;
  let top = 0;
  if (box) {
    const parts = box[1]!.trim().split(/\s+/).map(Number);
    if (parts.length === 4 && parts.every(Number.isFinite)) { left = parts[0]!; top = parts[1]!; }
  }
  return svg.replace('<svg ', '<svg style="position:fixed;left:' + left + 'px;top:' + top + 'px;pointer-events:none;overflow:visible" ');
}

/** A connector can only be placed for an in-view, connected, non-degenerate anchor. */
export function isConnectorDynamicReflowAnchorVisible(layout: DynamicReflowLayout | null, anchorElement?: Element | null): boolean {
  if (!layout) return false;
  if (anchorElement && anchorElement.isConnected === false) return false;
  const a = layout.anchor;
  const v = layout.viewport;
  if (!a || !v || !(a.width > 0) || !(a.height > 0) || !(v.width > 0) || !(v.height > 0)) return false;
  const vx = typeof v.x === 'number' && Number.isFinite(v.x) ? v.x : 0;
  const vy = typeof v.y === 'number' && Number.isFinite(v.y) ? v.y : 0;
  return a.x < vx + v.width && a.x + a.width > vx && a.y < vy + v.height && a.y + a.height > vy;
}

/**
 * Create a live connector controller. Call start() after the real host element
 * exists; call stop() on teardown. The default schedule is RequestAnimationFrame
 * with scroll (capture/passive), resize and MutationObserver all coalesced.
 */
export function createWebMv3ConnectorDynamicReflow(options: ConnectorDynamicReflowOptions): ConnectorDynamicReflowController {
  if (!options || !options.window || !options.document || !options.anchorElement || typeof options.readLayout !== 'function' || !options.config) {
    throw new Error('connector dynamic reflow requires window, document, anchorElement, readLayout and config');
  }
  const container = options.container ?? options.document.body ?? options.document.documentElement ?? null;
  if (!container) throw new Error('connector dynamic reflow needs a DOM container (container, body or documentElement)');
  const zIndex = Number.isFinite(options.zIndex) ? Math.trunc(options.zIndex as number) : CONNECTOR_DYNAMIC_REFLOW_DEFAULT_Z_INDEX;

  let connectorElement: HTMLElement | null = null;
  let contentElement: HTMLElement | null = null;
  let currentPlan: ConnectorPlan | null = null;
  let mounted = false;
  let mountCount = 0;
  let unmountCount = 0;
  let renderCount = 0;
  let buildFailureCount = 0;
  let lastLayout: DynamicReflowLayout | null = null;

  const isOwnNode = (node: unknown): boolean => {
    let current = node as { parentNode?: unknown; nodeType?: number; hasAttribute?: (name: string) => boolean } | null;
    for (let depth = 0; current && depth < 200; depth += 1) {
      if (current === connectorElement || current === contentElement) return true;
      if (current.nodeType === 1 && typeof current.hasAttribute === 'function' && current.hasAttribute(CONNECTOR_DYNAMIC_REFLOW_ATTRIBUTE)) return true;
      current = (current.parentNode ?? null) as typeof current;
    }
    return false;
  };
  const isOwnMutation = (record: unknown): boolean => {
    if (!record || typeof record !== 'object') return false;
    const r = record as { target?: unknown; addedNodes?: ArrayLike<unknown>; removedNodes?: ArrayLike<unknown> };
    if (isOwnNode(r.target)) return true;
    const changed = [...Array.from(r.addedNodes ?? []), ...Array.from(r.removedNodes ?? [])];
    return changed.length > 0 && changed.every((node) => isOwnNode(node));
  };

  function unmount(): void {
    const had = mounted || connectorElement !== null || contentElement !== null || currentPlan !== null;
    const ce = connectorElement;
    const se = contentElement;
    connectorElement = null;
    contentElement = null;
    currentPlan = null;
    try { if (ce) ce.remove(); } catch { /* cleanup is best effort */ }
    try { if (se) se.remove(); } catch { /* cleanup is best effort */ }
    if (had && mounted) {
      mounted = false;
      unmountCount += 1;
      try { options.onVisibilityChange?.(false); } catch { /* never break cleanup */ }
    } else if (had) {
      unmountCount += 1;
    }
  }

  const ensureNodes = (): { wrapper: HTMLElement; content: HTMLElement } => {
    if (connectorElement === null) {
      connectorElement = options.document.createElement('div');
      connectorElement.setAttribute(CONNECTOR_DYNAMIC_REFLOW_ATTRIBUTE, '1');
      connectorElement.setAttribute('data-connector-dynamic-reflow-protocol', CONNECTOR_DYNAMIC_REFLOW_PROTOCOL);
      connectorElement.setAttribute('data-newtype-zero-occlusion', '1');
      connectorElement.setAttribute('aria-hidden', 'true');
    }
    if (contentElement === null) {
      contentElement = options.document.createElement('div');
      contentElement.setAttribute(CONNECTOR_DYNAMIC_REFLOW_ATTRIBUTE, '1');
      contentElement.setAttribute(CONNECTOR_DYNAMIC_REFLOW_CONTENT_ATTRIBUTE, '1');
      contentElement.setAttribute('data-newtype-zero-occlusion', '1');
      contentElement.setAttribute('aria-hidden', 'true');
    }
    return { wrapper: connectorElement, content: contentElement };
  };

  const renderPlan = (plan: ConnectorPlan): void => {
    const { wrapper, content } = ensureNodes();
    const previous = wrapper.getAttribute('data-connector-path-kind');
    wrapper.setAttribute('data-connector-path-kind', plan.path.kind);
    if (previous !== null && previous !== plan.path.kind) wrapper.setAttribute('data-connector-path-shift', '1');
    else wrapper.removeAttribute('data-connector-path-shift');
    wrapper.style.cssText = WRAPPER_STYLE + 'z-index:' + zIndex;
    wrapper.innerHTML = positionedConnectorSvg(connectorSvgMarkup(plan));

    for (const [name, value] of Object.entries(plan.content.attributes)) content.setAttribute(name, value);
    content.textContent = plan.content.text;
    content.style.cssText = plan.content.styleText + ';z-index:' + (zIndex + 1);
    if (!mounted) {
      container.appendChild(wrapper);
      container.appendChild(content);
      mounted = true;
      mountCount += 1;
      try { options.onVisibilityChange?.(true); } catch { /* visibility callback is advisory */ }
    } else {
      if (wrapper.parentNode !== container) container.appendChild(wrapper);
      if (content.parentNode !== container) container.appendChild(content);
    }
    currentPlan = plan;
    renderCount += 1;
  };

  function defaultBuild(input: ConnectorDynamicReflowBuildInput): ConnectorPlan | null {
    const sample = sampleHostBorderStyle(input.anchorElement, {
      viewport: { width: input.layout.viewport.width, height: input.layout.viewport.height },
    });
    if (!sample) return null;
    const fusion = planHostConnectorFusionFromSample(sample, {
      ...(options.connector ?? {}),
      ...(options.now ? { now: options.now } : {}),
      target: { kind: 'placement', placement: input.placement },
    });
    return fusion.connector;
  }
  const buildConnector = options.buildConnector ?? defaultBuild;

  const inner = createDynamicReflowController({
    config: options.config,
    window: options.window,
    document: { documentElement: options.document.documentElement },
    ...(options.mutationObserver ? { mutationObserver: options.mutationObserver } : {}),
    ...(options.mutationRoot !== undefined ? { mutationRoot: options.mutationRoot } : {}),
    ...(options.ignoreMutation ? { ignoreMutation: options.ignoreMutation } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.queueMicrotask ? { queueMicrotask: options.queueMicrotask } : {}),
    ...(options.requestAnimationFrame ? { requestAnimationFrame: options.requestAnimationFrame } : {}),
    ...(options.cancelAnimationFrame ? { cancelAnimationFrame: options.cancelAnimationFrame } : {}),
    scheduleKind: options.scheduleKind ?? 'raf',
    observeScroll: options.observeScroll ?? true,
    ignoreMutation: (record: unknown): boolean => {
      if (options.ignoreMutation?.(record)) return true;
      return isOwnMutation(record);
    },
    readLayout: (): DynamicReflowLayout | null => {
      let layout: DynamicReflowLayout | null = null;
      try { layout = options.readLayout(); } catch { layout = null; }
      if (!isConnectorDynamicReflowAnchorVisible(layout, options.anchorElement)) {
        lastLayout = null;
        return null;
      }
      lastLayout = layout;
      return layout;
    },
    onUnavailable: () => { unmount(); },
    apply: (update: DynamicReflowUpdate): void => {
      if (!lastLayout) { unmount(); return; }
      let plan: ConnectorPlan | null = null;
      try { plan = buildConnector({ placement: update.placement, layout: lastLayout, anchorElement: options.anchorElement }); }
      catch { plan = null; }
      if (!plan) {
        buildFailureCount += 1;
        unmount();
        return;
      }
      renderPlan(plan);
    },
  });

  return {
    get plan() { return currentPlan; },
    get connectorElement() { return connectorElement; },
    get contentElement() { return contentElement; },
    get containerElement() { return container; },
    start() { return inner.start(); },
    stop() { inner.stop(); unmount(); },
    request(reason = 'manual') { inner.request(reason); },
    flush(reason = 'manual') { return inner.flush(reason); },
    stats() {
      return { ...inner.stats(), protocol: CONNECTOR_DYNAMIC_REFLOW_PROTOCOL, mounted, mountCount, unmountCount, renderCount, buildFailureCount };
    },
  };
}

/** Short alias for callers that prefer the primitive naming. */
export const createConnectorDynamicReflow = createWebMv3ConnectorDynamicReflow;
