/**
 * #374: dynamic zero-occlusion reflow for web-mv3 floating commentary.
 *
 * The static occlusion planner finds a zero-overlap slot for one layout. This
 * controller keeps that guarantee across window resize and DOM mutation: it
 * re-reads the real anchor/obstacle rectangles, coalesces event bursts into one
 * microtask, replans with `planZeroOcclusionPlacement`, and applies the new rect
 * before paint. It never treats the previous overlay rect as evidence of fit.
 *
 * `eventToReflowMs` and `reflowMs` are recorded from real `performance.now()`
 * timestamps; `withinFrame` is the one-frame (16.7ms) budget verdict for the
 * event-to-rect contribution. No timers, LLM calls or Cargo builds are involved.
 */
import type { Rect } from '../types.js';
import {
  planZeroOcclusionPlacement,
  type OcclusionEdge,
  type OcclusionObstacle,
  type ZeroOcclusionPlacementRequest,
  type ZeroOcclusionPlacementResult,
} from './occlusion-placement.js';

export const DYNAMIC_REFLOW_PROTOCOL = 'newtype.web-mv3.dynamic-reflow.v1' as const;
export const DYNAMIC_REFLOW_FRAME_BUDGET_MS = 16.7;

export type DynamicReflowReason = 'initial' | 'resize' | 'mutation' | 'scroll' | 'manual';
export type DynamicReflowScheduleKind = 'microtask' | 'sync' | 'raf';

export interface DynamicReflowConfig {
  readonly size: { readonly width: number; readonly height: number };
  readonly preferredEdges?: readonly OcclusionEdge[];
  readonly gap?: number;
  readonly viewportInset?: number;
}

export interface DynamicReflowLayout {
  readonly viewport: ZeroOcclusionPlacementRequest['viewport'];
  readonly anchor: Rect;
  readonly obstacles: readonly OcclusionObstacle[];
}

export interface DynamicReflowUpdate {
  readonly protocol: typeof DYNAMIC_REFLOW_PROTOCOL;
  readonly revision: number;
  readonly reason: DynamicReflowReason;
  readonly placement: ZeroOcclusionPlacementResult;
  readonly rect: Rect;
  readonly previousRect: Rect | null;
  readonly moved: boolean;
  readonly changed: boolean;
  /** Time from a coalesced event callback to the applied rect (null for initial). */
  readonly eventToReflowMs: number | null;
  /** Time spent re-reading layout + planning + applying. */
  readonly reflowMs: number;
  /** True when eventToReflowMs is inside the 60Hz one-frame budget. */
  readonly withinFrame: boolean;
}

export interface DynamicReflowStats {
  readonly running: boolean;
  readonly revision: number;
  readonly updateCount: number;
  readonly skippedCount: number;
  readonly eventCount: number;
  readonly lastReason: DynamicReflowReason | null;
  readonly lastUpdate: DynamicReflowUpdate | null;
  readonly lastReflowMs: number | null;
  readonly lastEventToReflowMs: number | null;
  readonly lastPlacement: ZeroOcclusionPlacementResult | null;
  readonly layoutReadCount: number;
  readonly unavailableCount: number;
}

export interface DynamicReflowWindowLike {
  addEventListener(type: string, listener: (...args: any[]) => void, options?: unknown): void;
  removeEventListener(type: string, listener: (...args: any[]) => void, options?: unknown): void;
}

export interface DynamicReflowDocumentLike {
  readonly documentElement?: unknown;
}

export interface DynamicReflowMutationObserverLike {
  observe(target: unknown, options: unknown): void;
  disconnect(): void;
}

export type DynamicReflowMutationObserverFactory = new (callback: (records?: readonly unknown[]) => void) => DynamicReflowMutationObserverLike;

export interface CreateDynamicReflowControllerOptions {
  readonly config: DynamicReflowConfig;
  /** Reads the current real DOM geometry; must include the anchor and every active obstacle. */
  readonly readLayout: () => DynamicReflowLayout | null;
  /** Called for each accepted placement; apply rect before its return. */
  readonly apply?: (update: DynamicReflowUpdate) => void;
  readonly window: DynamicReflowWindowLike;
  readonly document: DynamicReflowDocumentLike;
  readonly mutationObserver?: DynamicReflowMutationObserverFactory;
  /** Defaults to document.documentElement; pass the content root to exclude the overlay itself. */
  readonly mutationRoot?: unknown;
  /** Optional record-level filter for mutations unrelated to layout. */
  readonly ignoreMutation?: (record: unknown) => boolean;
  readonly scheduleKind?: DynamicReflowScheduleKind;
  readonly now?: () => number;
  readonly queueMicrotask?: (callback: () => void) => void;
  /** Opt-in document scroll listening (window capture, passive). */
  readonly observeScroll?: boolean;
  readonly requestAnimationFrame?: (callback: (time: number) => void) => number;
  readonly cancelAnimationFrame?: (handle: number) => void;
  /** Called when readLayout returns no usable layout; last signature is reset for restoration. */
  readonly onUnavailable?: () => void;
}

export interface DynamicReflowController {
  start(): DynamicReflowUpdate | null;
  stop(): void;
  /** Queue a coalesced reflow from a known event (resize is wired automatically). */
  request(reason?: DynamicReflowReason): void;
  /** Reflow immediately (initial/manual or deterministic tests). */
  flush(reason?: DynamicReflowReason): DynamicReflowUpdate | null;
  stats(): DynamicReflowStats;
}

function defaultNow(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now();
  return Date.now();
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function rectKey(rect: Rect): string {
  return round(rect.x) + ',' + round(rect.y) + ',' + round(rect.width) + ',' + round(rect.height);
}

function layoutSignature(layout: DynamicReflowLayout): string {
  const v = layout.viewport;
  const view = round(v.x ?? 0) + ',' + round(v.y ?? 0) + ',' + round(v.width) + ',' + round(v.height);
  const obstacles = layout.obstacles
    .filter((obstacle) => obstacle && obstacle.rect && Number.isFinite(obstacle.rect.x) && Number.isFinite(obstacle.rect.y))
    .map((obstacle) => (obstacle.id ?? '') + '@' + rectKey(obstacle.rect))
    .sort();
  return view + '|' + rectKey(layout.anchor) + '|' + obstacles.join(';');
}

function sameRect(a: Rect, b: Rect | null): boolean {
  return b !== null && Math.abs(a.x - b.x) < 1e-9 && Math.abs(a.y - b.y) < 1e-9
    && Math.abs(a.width - b.width) < 1e-9 && Math.abs(a.height - b.height) < 1e-9;
}

/**
 * Create a DOM-event-driven reflow controller. Call `start()` once, call
 * `stop()` on teardown. Both resize listeners and MutationObserver callbacks
 * coalesce through one microtask; a duplicate layout signature is skipped.
 */
export function createDynamicReflowController(options: CreateDynamicReflowControllerOptions): DynamicReflowController {
  if (options === null || typeof options !== 'object' || typeof options.readLayout !== 'function') {
    throw new Error('dynamic reflow requires a readLayout function');
  }
  const now = options.now ?? defaultNow;
  const enqueue = options.queueMicrotask ?? ((callback: () => void) => { queueMicrotask(callback); });
  const scheduleKind = options.scheduleKind ?? 'microtask';
  let running = false;
  let observer: DynamicReflowMutationObserverLike | null = null;
  let revision = 0;
  let updateCount = 0;
  let skippedCount = 0;
  let eventCount = 0;
  let lastReason: DynamicReflowReason | null = null;
  let lastUpdate: DynamicReflowUpdate | null = null;
  let lastReflowMs: number | null = null;
  let lastEventToReflowMs: number | null = null;
  let lastPlacement: ZeroOcclusionPlacementResult | null = null;
  let lastSignature: string | null = null;
  let pendingReason: DynamicReflowReason | null = null;
  let pendingAt: number | null = null;
  let microtaskQueued = false;
  let rafHandle: number | null = null;
  let layoutReadCount = 0;
  let unavailableCount = 0;
  let wasUnavailable = false;

  const run = (reason: DynamicReflowReason, eventAt: number | null): DynamicReflowUpdate | null => {
    const started = now();
    let layout: DynamicReflowLayout | null = null;
    layoutReadCount += 1;
    try { layout = options.readLayout(); } catch { layout = null; }
    if (layout === null || layout === undefined) {
      if (!wasUnavailable) {
        wasUnavailable = true;
        unavailableCount += 1;
        try { options.onUnavailable?.(); } catch { /* cleanup must not break reflow */ }
      }
      // Forget the last placement so a re-shown anchor with identical geometry still restores.
      lastSignature = null;
      lastPlacement = null;
      return null;
    }
    wasUnavailable = false;
    const signature = layoutSignature(layout);
    if (lastSignature !== null && signature === lastSignature && lastPlacement !== null) {
      skippedCount += 1;
      lastReason = reason;
      return null;
    }
    const placement = planZeroOcclusionPlacement({
      ...options.config,
      viewport: layout.viewport,
      anchor: layout.anchor,
      obstacles: layout.obstacles,
    });
    if (placement === null) return null;
    revision += 1;
    updateCount += 1;
    lastReason = reason;
    const previousRect = lastPlacement ? lastPlacement.rect : null;
    const placedAtBeforeApply = now();
    const draft: DynamicReflowUpdate = {
      protocol: DYNAMIC_REFLOW_PROTOCOL,
      revision,
      reason,
      placement,
      rect: placement.rect,
      previousRect,
      moved: previousRect !== null && !sameRect(placement.rect, previousRect),
      changed: previousRect === null || !sameRect(placement.rect, previousRect),
      eventToReflowMs: null,
      reflowMs: placedAtBeforeApply - started,
      withinFrame: true,
    };
    try { options.apply?.(draft); } catch { /* apply failures must not mark a placement */ }
    const finished = now();
    const eventToReflowMs = eventAt === null ? null : finished - eventAt;
    const update: DynamicReflowUpdate = {
      ...draft,
      eventToReflowMs,
      reflowMs: finished - started,
      withinFrame: eventToReflowMs === null || eventToReflowMs <= DYNAMIC_REFLOW_FRAME_BUDGET_MS,
    };
    lastUpdate = update;
    lastPlacement = placement;
    lastSignature = signature;
    lastReflowMs = update.reflowMs;
    lastEventToReflowMs = eventToReflowMs;
    return update;
  };

  const flushPending = (): void => {
    const reason = pendingReason;
    const eventAt = pendingAt;
    pendingReason = null;
    pendingAt = null;
    if (!running || reason === null) return;
    run(reason, eventAt);
  };

  const schedule = (reason: DynamicReflowReason): void => {
    if (!running) return;
    eventCount += 1;
    if (pendingReason === null) pendingReason = reason;
    const at = now();
    if (pendingAt === null || at < pendingAt) pendingAt = at;
    if (scheduleKind === 'sync') { flushPending(); return; }
    if (scheduleKind === 'raf') {
      if (rafHandle !== null) return;
      const requestFrame = options.requestAnimationFrame
        ?? ((callback: (time: number) => void): number => (globalThis as unknown as {
          requestAnimationFrame: (callback: (time: number) => void) => number;
        }).requestAnimationFrame(callback));
      rafHandle = requestFrame(() => {
        rafHandle = null;
        if (!running) return;
        flushPending();
      });
      return;
    }
    if (microtaskQueued) return;
    microtaskQueued = true;
    enqueue(() => {
      microtaskQueued = false;
      flushPending();
    });
  };

  const onResize = (): void => { schedule('resize'); };
  const onScroll = (): void => { schedule('scroll'); };
  const onMutation = (records?: readonly unknown[]): void => {
    if (Array.isArray(records) && options.ignoreMutation && records.every((record) => options.ignoreMutation!(record))) return;
    schedule('mutation');
  };

  return {
    start(): DynamicReflowUpdate | null {
      if (running) return lastUpdate;
      running = true;
      options.window.addEventListener('resize', onResize, { passive: true });
      if (options.observeScroll) options.window.addEventListener('scroll', onScroll, { passive: true, capture: true });
      if (options.mutationObserver) {
        observer = new options.mutationObserver((records) => onMutation(records));
        try {
          observer.observe(options.mutationRoot ?? options.document.documentElement, {
            subtree: true, childList: true, characterData: true, attributes: true,
            attributeFilter: ['style', 'class', 'hidden', 'width', 'height', 'src'],
          });
        } catch { /* no layout target in a limited environment */ }
      }
      return run('initial', null);
    },
    stop(): void {
      if (!running) return;
      running = false;
      try { options.window.removeEventListener('resize', onResize); } catch { /* ignore */ }
      if (options.observeScroll) { try { options.window.removeEventListener('scroll', onScroll, { capture: true }); } catch { /* ignore */ } }
      try { observer?.disconnect(); } catch { /* ignore */ }
      observer = null;
      if (rafHandle !== null) {
        try { options.cancelAnimationFrame?.(rafHandle); } catch { /* ignore */ }
        rafHandle = null;
      }
      pendingReason = null;
      pendingAt = null;
      microtaskQueued = false;
    },
    request(reason: DynamicReflowReason = 'manual'): void { schedule(reason); },
    flush(reason: DynamicReflowReason = 'manual'): DynamicReflowUpdate | null {
      pendingReason = null; pendingAt = null; microtaskQueued = false;
      if (rafHandle !== null) {
        try { options.cancelAnimationFrame?.(rafHandle); } catch { /* ignore */ }
        rafHandle = null;
      }
      return run(reason, null);
    },
    stats(): DynamicReflowStats {
      return { running, revision, updateCount, skippedCount, eventCount, lastReason, lastUpdate, lastReflowMs, lastEventToReflowMs, lastPlacement, layoutReadCount, unavailableCount };
    },
  };
}

export const createWebMv3DynamicReflow = createDynamicReflowController;
