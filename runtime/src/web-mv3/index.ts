/**
 * #374 macro adapter 1 - generic Web MV3 capture / injection / structure
 * extraction kit. Pure TypeScript, DOM-free so the runtime can validate and
 * project extension frames without a browser.
 *
 * The installable Chrome MV3 skeleton lives in extensions/web-mv3/.
 */
export * from './protocol.js';
export * from './structure.js';
export * from './living-nodes.js';
export * from './bridge.js';
export * from './manifest.js';
export * from './host-ingest.js';
export * from './packaging.js';
export * from './circle-local-do.js';
export * from './local-do-overlay.js';
export * from '../spatial-ink-contour.js';
export * from './live-typeset-overlay.js';
export * from './adaptive-local-do.js';
export * from './circle-to-ask.js';
export * from './occlusion-placement.js';
export * from './dynamic-reflow.js';
export * from './stale-cleanup.js';
export * from './circle-to-ask-overlay.js';
export * from './loopback-ws-bridge.js';
export * from './connector-primitive.js';
export * from './connector-dynamic-reflow.js';
