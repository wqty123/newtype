# #374 连接线动态零遮挡重排 — real Edge 159 E2E

- **Baseline:** `origin/main @ 42181ef7536d7f88f4ed255dd22d938ba3686b37`（已含 #462/#469 声明式连接线 / host-border fusion）
- **Branch:** `feat/374-connector-dynamic-reflow`
- **Result:** TS build exit 0；targeted unit suite **35/35 pass**；real headless Edge 159 connector E2E **exit 0 three times**（final 5.7s）；zero Cargo。
- **Scope:** 只新增/调整 dynamic reflow、connector dynamic reflow、export、unit/E2E 与本报告；未改 S1/S2/S3/S4 文件，未改 docs gap audit。

## 实现

- `runtime/src/web-mv3/connector-dynamic-reflow.ts`：把 `connector-primitive` / `host-border-connector-fusion` / host border sampler 接在工作帧驱动的 `dynamic-reflow` 上。`createWebMv3ConnectorDynamicReflow` 用默认 host-sampled + OKLCH fusion 生成任意 path/stroke/marker/content；也支持 `buildConnector` 注入用于通用正交接口测试。
- `runtime/src/web-mv3/dynamic-reflow.ts` 向后兼容地扩展：`scheduleKind:'raf'`（`requestAnimationFrame / cancelAnimationFrame`）、capture/passive scroll listener、`layoutReadCount`/`unavailableCount`、unavailable 时一次性 cleanup callback 并重置布局 signature（同一几何重新出现仍恢复）。既有默认 microtask 与 API 不变。
- Connector DOM 是 wrapper (`data-newtype-connector-dynamic-reflow="1"`) + content slot (`data-newtype-connector-dynamic-content="1"`)；reflow 时在同一帧内先读布局、再重算 placement + connector、最后写 DOM。零边框/零圆角/无阴影/透明背景/无 outline/pointer-events none。自身 mutation 被 ignore；off-screen / width=height=0 / removed / unavailable 时两个节点立即 remove 且 plan 清空；重新可见时重新挂载 fresh nodes。

## Real Edge 159 headless E2E（Edg/159.0.4402.78）

命令：`node runtime/scripts/connector-dynamic-reflow-edge-e2e.mjs` — **exit 0 twice**；`ok=true`，cleanup `browserExited=true, profileRemoved=true, serverClosed=true`。

### Scroll（4 种连接原语形态，真实 scrollY 0 → 120）

| variant | path kind | updateCount Δ | layoutReadCount Δ | rafRequests | eventToReflowMs / reflowMs | withinFrame | anchor point Δy | chrome offenders |
|---|---|---|---:|---:|---:|---:|---:|---:|
| host-edge-extension | straight | +1 | +1 | 1 | 3.0 / 2.8 | true | −120 | 0 |
| dashed-bezier | bezier | +1 | +1 | 1 | 1.6 / 1.6 | true | −120 | 0 |
| rounded-elbow | elbow | +1 | +1 | 1 | 1.7 / 1.6 | true | −120 | 0 |
| bracket-elbow | elbow | +1 | +1 | 1 | 1.3 / 1.2 | true | −120 | 0 |

全部：placement `ok=true`、`overlapArea=0`、`moved=true`，target landing rect 与最新 update rect 一致；path `d` 相对 initial 重新计算；2 个 marker 可见；wrapper+content 正好 2 节点；`chromeOffenders=0`；`focus=focus-probe`` 与 selection 2..5 保持。每个 scroll 事件只有一个 rAF request（`rafRequests=1`），整个 burst 只有一个 layout read 与一个 update。

### Resize（真实 `Emulation.setDeviceMetricsOverride` 1000×700 → 820×320）

- initial placement `{x:150,y:292,width:260,height:56}` edge bottom → after `{x:150,y:156,width:260,height:56}` edge top；`moved=true`、`ok=true`、`overlapArea=0`、`fitsViewport=true`，无主机内容遮挡。
- updateCount 1→2，`eventToReflowMs=1.5`、`reflowMs=1.5`、`withinFrame=true`；connector path/geometry 同步更新，zero-chrome offenders=0。

### DOM mutation / layout shift

在上一 placement rect 处追加真实 `data-reflow-obstacle` 元素，MutationObserver 触发后：updateCount 2→3、`eventToReflowMs=16.5`、`reflowMs=4.7`、`withinFrame=true`；placement 从 `{150,156}` 改为 `{x:8,y:96}` edge left（moved=true、ok=true、overlapArea=0）。path 重算，DOM connector 与 placement 一致。

### Off-screen / zero-rect / removed + restore

- **offscreen scroll**：window.scrollTo(0,1000) 后 `mounted=false`、`unavailableCount=1`、`unmountCount=1`、connectorCount=0、svgCount=0、old wrapper `isConnected=false`；scroll 回 0 后恢复 mounted、2 节点。
- **zero rect**：anchor `display:none`（rect 零尺寸）后 mounted=false、connectorCount=0、svgCount=0；恢复 display 后 mounted、connectorCount=2、chrome offenders=0。
- **removed DOM**：host anchor `remove()` 后 mounted=false、connectorCount=0、svgCount=0；重新 append 后 mounted、connectorCount=2。
- 每次隐藏都是同帧 rAF 中的 read→unavailable cleanup；`stop()` 后 `nodes=0, svgs=0`，focus 仍 `focus-probe`、selection 2..5。

## 验证命令

- `npm --prefix runtime run build` → exit 0
- `node --test runtime/dist/test/connector-dynamic-reflow.test.js` → **4/4 pass**
- `node --test runtime/dist/test/connector-dynamic-reflow.test.js runtime/dist/test/web-mv3-dynamic-reflow.test.js runtime/dist/test/web-mv3-dynamic-reflow-stress.test.js runtime/dist/test/connector-primitive.test.js runtime/dist/test/web-mv3-host-connector.test.js runtime/dist/test/host-border-connector-fusion.test.js runtime/dist/test/host-border-style-sampler.test.js runtime/dist/test/docs-notices-audit.test.js runtime/dist/test/readme-p1-mcp-contract.test.js` → **41/41 pass** (35 connector/reflow + 6 docs)
- `node runtime/scripts/connector-dynamic-reflow-edge-e2e.mjs` → **exit 0 three times** on Edg/159.0.4402.78（final run 5.7s）
- An extra full `npm --prefix runtime test` under concurrent load: 1288 tests / 1285 pass / 3 timing flakes; all three files pass 14/14 in an immediate isolated retry. The three were transform-cache temp SQLite EBUSY, viewport first-frame 300ms timing, and circle localDo sub-frame timing — none in the new connector/reflow tests.

## Limits

本报告只声明 connector/annotation 子链在 headless Edge 159 的真实 scroll/resize/mutation 与 cleanup/restore 证据；不宣称 Scenario A–G 整场景或真实桌面 IME 全链路。No Cargo/rustc was run.