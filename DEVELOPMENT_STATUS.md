# pi-visor DEVELOPMENT_STATUS

目标：架构 v3 / AGY UI API v1 消费者。本文件脱敏，仅使用合成标识。

## V5 后续：Pi 原生输入框上边框状态对齐（2026-11-20，已验收）

- **范围**：Pi 1.5.2 默认编辑器内嵌的 `working`、`compaction`、`retry`、`branchSummary`，只要有可见文案，状态片段整体左移一显示列；支持裁切文案和隐藏转轮。ANSI 字节、总宽及 `↑ N more` 的绝对列不变。仅转轮、未知形状、自定义编辑器和非嵌入回退保留原生输出；不改状态所有权、计时、倒计时或取消流程。
- **自动化与独立复审**：typecheck、边框定点 **23/23**、全量 **357/357**；另用 Pi 原生组件对照修前与现用版，验证无帧、空帧、仅含 ANSI 的不可见帧在常宽、带滚动标记和文案裁切下的 **9 个场景**。自动压缩和重试只记离线原生组件／事件验证。
- **真实 TUI**：用户确认 `Working`、`/compact`（含 Esc）和 `/tree` 分支摘要通过。本项不扩大 AGY 或完整 V5 的真机验收范围。
- **基线**：`agent/extension-backups/20261120-105141-visor-native-border-alignment-confirmed/`（仅 Visor，带逐项校验）。两份修前备份 `20261120-100908-before-native-top-border-alignment/` 和 `20261120-103222-before-border-empty-spinner/`、上一份 Pending 验收基线及原 V5 成对备份均保留。收口仅更新状态文档和实施计划、建立备份；不改生产代码、Native 或 settings，不启动或重载 Pi。

## V5 后续：普通 Pi 单工具 Pending 等待钟（2026-11-19，已验收）

- **范围**：仅普通 Pi 实时纳入 Visor Run 的单工具。首次确认真实 `toolCallId` 后显示灰点 `pending · 0s` 并递增；派发时切到亮点 `running`，执行钟独立计时。终态不带等待时间；执行前取消不造 `0ms`，历史不补等待数字。AGY v1／legacy、Native 回退、Run／Working 及权限流程不变。
- **自动化与独立复审**：Visor typecheck、全量 **339/339**，独立定点 **242/242**。实际 Pi 1.5.2 agent loop、离线 Faux 与原生工具组件验证正常执行和执行前取消：等待 5 秒不计入 120ms 的执行结果；派发前取消无 `running` 或执行耗时。组件回归另覆盖无增量刷新、迟到首帧、并行工具独立计时与原生 Edit diff。
- **真实 TUI**：用户确认普通 Pi 的 Pending 等待钟测试通过；不据此扩大 AGY、工具权限或完整 V5 的验收范围。
- **基线**：`agent/extension-backups/20261119-165428-visor-pi-tool-pending-clock-confirmed/`（仅 Visor，带逐项校验）。实现前备份为 `agent/extension-backups/20261119-141231-before-pi-tool-pending-clock/`。收口只补本文件；不修改生产代码或 settings，不启动或重载 Pi。

## V5 成对基线收口（历史记录）
Stage V0–V4 与 UI Gate 1/2 的独立验收保留。**V5 成对基线已按用户实测范围收口；不作完整 V5 无例外签收。** 原成对候选为 `agent/extension-backups/20261118-234813-paired-visor-native-working-alignment-confirmed/`。验收记录及已知例外见 [`V5_HOST_ACCEPTANCE.md`](V5_HOST_ACCEPTANCE.md)。

- **自动化协议与交付代码**：Visor typecheck、全量 **310/310**、契约＋真实双入口 **65/65**（6＋59）；加原生 Working **70/70**。Native 独立 `npm run check` 与 **82/82** 是同一未变更 Native 基线的既有结果；六份共享 Fixtures 不改。合成 ACP、组件回归与磁盘恢复结果不代签终端操作。
- **真实 Pi 1.5.2**：用户在固定深色 Ghostty 中确认普通 Pi／AGY 无工具问答状态和尾注、H01-B 动态场景、用户行时刻、Run 起点和上边框对齐；AGY 三次重载／退出恢复与后续 Run，普通 Pi 重载后的时刻、尾注和原生 diff；`Ctrl+O` 级联及后到工具继承、鼠标／复制／链接／滚动、图片与宽窄缩放、长输出、四个 `/visor` 命令、问卷和取消。细分边界以验收表为准。
- **未标通过**：`Ctrl+T` 已知不修；用户固定深色，不补浅色组合或实时明暗切换；Task 未触发不补测；工具权限、专用 MCP renderer 和未实际产生的整轮失败／中断不代签。
- **版本与回滚**：当时 settings 两包加载项各一次、无过滤，字节与该候选一致。原 V5 收口仅补三份验收文档，候选本体不变。恢复原 V5 成对基线须授权、停实例、先校验 staging 后成对回滚，默认不恢复 settings。原 V5 收口未启动或重载 TUI。

以下为开发历程，保留各阶段当时的实现、测试数和待验状态；不覆盖上面的收口结论。

## H01 阶段 B（2026-11-17，历史修订记录）
- B1：新增 `src/activity-pulse.ts` 实例级 500ms 相位源；固定 Working、活跃 Run 头灯、运行中工具（含 WebSearch/原生外部工具）、活跃 Thinking 共用同一 `bright`。亮点为 `warning ●`，暗相位为 `dim ○`（Thinking 暗相位不再留黄色）。`Waiting` 恒静态中性圈；已完成/失败工具与永久尾注保持静态。
- 文字去重与动画分离：`TurnBar.paint()` 每相位重绘，相同行才跳过；`RunGroup.usePulse()` 只请求宿主 `requestRender`，不 `invalidate()` 缓存、不重建原生 diff/图片组件。订阅归零、settle、`/reload`、shutdown 都立即 `clearInterval`；定时器 `unref`。
- B2：`flatAssistant` 追踪本轮未归组正文；后续同轮真实工具到达后，把已结束、纯文本、不含 toolCall 的先前组件原位移入 Run 成为 Commentary。流式中文本不动；纯文本不建空 Run；最终正文与永久尾注始终在组外。
- 混合消息（同一条 assistant 内既有 text 又有 toolCall）：Pi 公开边界不提供可靠分段组件，按用户裁定整条留在组外可见，仅其工具块进 Run；不猜字符串切割、不改 `message.content`、不丢/不重文本与 Thinking。此限制已在交付文档记录。
- 用户手动收起/展开与 Ctrl+O 继承不被归组重置；`agent_settled` 仍只对干净未操作的 Run 自动收起一次。
- 新增 `tests/stage-b.test.ts` 8 项（假时钟四灯同相位同色、Commentary→工具→Commentary→工具→最终→settled、未确认文本后归位、混合消息不吞文本、用户选择、reload 不重复）。本机 typecheck 通过、全量 **272/272**、契约＋双入口 **43/43**。
- **Thinking 第四轮（第三轮复审未通过）**：实际 Pi 1.5.2 组件配合合成事件证实历史行串用活跃数据、同消息第二个思考区间被旧冻结记录压成静态。本轮按 `message_start` 与真实流式组件更新绑定，只有绑定组件参与活跃区间；缓存不判活，未绑定历史行不借用计时/token。同一流支持无 ID 浅拷贝，新区间复用累计时长但立即恢复闪灯。277/277、43/43，typecheck 通过。当时材料引用 `agent/extension-backups/20261118-102621-paired-visor-native-stage-b-thinking-owner/`，后续核对未找到，不作为回滚点；当时 H01-A/B 与 V5 未签收。
- **真实 TUI 第三轮修复（历史，已被第四轮取代）**：
  1. `thinking_delta` 期间同步 `this.msgRef = message ?? this.msgRef`，使 `msgRef` 始终等于最新流式对象（Pi 每次 shallow copy，常无 `id`/`messageId`）。
  2. `buildLine()` 判活改为区间自身状态：`live = this.active && !this.frozen.has(current)`，不再因对象引用浅拷贝而误判；`isStreaming` 与 `snap === null` 都不再参与。
  3. 关键配套修正：`snapshotPending()` 现在只在区间**不活跃**时写入 `frozen`/`frozenByContent`/`frozenByHash`。此前活跃期间也会登记当前流式对象，使第 2 条判据把正在流式的消息当成已冻结（自相矛盾的死锁），是本轮"思考不闪且有延迟"的直接原因。
  - 新增回归：`tests/thinking.test.ts` 的 "live thinking survives a shallow-copied streaming message without id"，覆盖 `thinking_start` 后 `owner.lastMessage` 换成无 `id` 新对象仍为 `live`（`● Thinking · 5s`、`warning ●`），并在 `text_delta` 冻结后立刻静止为 `● Thought · 5s`。
  - 本机 typecheck 通过、全量 **276/276**、契约＋双入口 **43/43**。
- **真实 TUI 第二轮修复（2 项）**：
  1. Thinking 完全不闪：`resolveSnap()` 在流式思考期间会 `synthesizeSnap()` 返回 `{tokens}`，使 `live = active && snap === null` 恒假。改为以活跃消息区间判定（`this.active && isLiveForMessage(owner.lastMessage)`，无 `lastMessage` 时退回自身 `active`），思考流式期间与 Working/Run/工具同步闪灯并计时；收到 `text_delta`/`toolcall_start`/`thinking_end` 冻结后即使 `owner.isStreaming` 仍为真也立即变静态 `dim ● Thought · Xs`。
  2. Run 出正文停表/收起与续计：工具之后出现非空正文且该 Run 无未完成工具时，冻结 Run 自身时长与闪灯并按既有保护（未手动操作、无失败工具）自动收起；固定 Working 继续计时至 `agent_settled`。之后若出现新的真实工具，Run 从冻结值续计、排除纯文本间隔、符合条件时重新展开，并把这段中间文本原位收入 Run 成为 Commentary。混合 text/toolCall 消息不触发暂停，也不被移入。
  - 新增回归 2 项：`tests/thinking.test.ts` 的“`synthesizeSnap` 非空时仍闪灯并在冻结后静止”；`tests/stage-b.test.ts` 的“出正文停表/停闪 → 推进 9s Run 不变而 Working 增长 → 新工具续计排除纯文本间隔且中间文本入组”。本机 typecheck 通过、全量 **275/275**、契约＋双入口 **43/43**。
- **真实 TUI 第一轮发现的 Thinking 修复**：`AssistantMessageComponent.isStreaming` 在正文流式期间保持 `true`，旧 `buildLine()` 用 `isStreaming || active` 判活，导致思考已冻结后仍闪烁并继续显示 `Thinking · 计时`。现改为以思考区间自身状态判活（`active && 无冻结快照`），冻结后立即变为静态 `dim ● Thought · 冻结时长`。新增回归覆盖 `owner.isStreaming === true` 下 `text_delta` 冻结后行不变、不推进时长、无 `warning` 灯；已确认该断言在旧逻辑下失败。本机 typecheck 通过、全量 **273/273**、契约＋双入口 **43/43**。
- 未执行真实 TUI 启动/切换/reload 或动态录屏；本轮未改 Native、API v1、settings、依赖、共享 Fixtures。H01-A/B 与 V5 仍未通过。

## H01 阶段 A（2026-11-17，历史交付记录）
- 新增 `src/turn-footer.ts`；修改分组层，公开 appendEntry 持久化最小版本化 custom UI 元数据，当前分支重建，不进入模型上下文、不修改正文、不产生额外卡片。
- 按用户边界＋目标种类＋目标 entry ID 去重；同目标冲突保留首条合法事实，不同最终回答不误伤。提交核对活动/session/完整 branch 路径/目标，切换取消旧提交资格。
- 同一轮多次 Commentary/工具/assistant 消息，只有真实 settled 才写一个最终归属；混合 text/toolCall、空/失败消息不误附到先前 Commentary。
- 无正文 terminal 锚定真实 assistant entry 或已确认的新 user entry，Visor custom entry 自身是持久化终态标记，不使用组件 ID。未知耗时省略。
- 每轮尾注永久保留，读取正文 outputPad，对齐顶层边距且始终 dim。旧历史无可靠元数据则不补写、不用时间戳差值伪造首响应耗时。
- 新增 footer 15、联合 3 项；真实合成 JSONL 含 Completed、无正文 Cancelled/Failed，销毁实例后 SDK 磁盘重开，恢复内容与冻结值完全一致；包含分支、并发防护、运行时验证、context/projection 隔离及关机前提交/落位后显示。
- 集中备份 `agent/extension-backups/20261117-185227-pi-visor-stage-a/`；所有旧成对备份保留，旧候选不代表本轮代码。初版阶段 B 成对候选 `agent/extension-backups/20261117-211927-paired-visor-native-stage-b/` 含当时的 B1/B2 代码与测试（17,341 entries / 15,824 files / 13 symlinks / 162,373,293 bytes，备份与当前双包 verify 均通过）；须另获授权才可用于真实启用或恢复，settings 默认不恢复。没有启动/切换/reload 真实 TUI、请求真实 provider 或写用户已有 sessions。
- B 仅纠正规范：Commentary 连续计入且不触发收起，不用 text/writing 或无活跃工具猜 final。A 提审后已提交只读 `B0_SIGNAL_REVIEW.md`：Responses 签名 phase 迟到、raw hook 为条件性候选，AGY 公开边界无该区别；5 个实际 adapter 合成探针＋实际 agent-loop stop/continue 探针通过，零联网。B0 报告与方案待审，真实 provider 未观察；B 的灯/收起/Run 时钟均未实现。

## 历史 P0 修复与中期复审补正（2026-11-17）

以下 V0–V4/P0 记录保留当时的测试口径；其中“下一请求清除、不写会话、旧历史时间差摘要”已经由阶段 A 永久尾注规则替代，不代表当前实现。
- 用户中期复审基线：typecheck、全量 233/233、契约＋联合 35/35（6＋29），不是最终验收。
- 首轮 P0：新增实例级 `request-lifecycle.ts`；真正提交立即 Waiting，首个有效内容/真实调用一次启动总时钟；长工具无事件照常刷新，权限/问卷保留真实原因且累计总时长。Thinking、工具和 Run 的原统计/展开规则独立保留。
- TurnBar 为固定 widget 唯一 writer。Native claim 表示展示权限，不代表当前活动请求；普通 Pi 不被 idle claim 阻挡，AGY 活动才用关联的公开 API v1 事实优先。禁止跨包生产导入、私有状态、phaseDetail 解析或可变全局单例。
- 当时 P0 为内存摘要、下轮清除和历史时间差口径；阶段 A 已替换为永久版本化尾注，删除旧历史推断路径。整轮 settled、Run 外、无正文不造空 Run、首响应前失败无伪造 0s 的规则继续保留。
- 复审补正 1：固定 Waiting/Working/等待原因文字 `muted → text`，末尾摘要继续 `dim` 灰色。新增状态文字及正文摘要颜色角色断言，未修改 P1 指示点节拍。
- 复审补正 2：拆分 provider outcome、消息 stopReason 与外层 boundary outcome；AGY provider 成功后外层 error/aborted 正确 Failed/Cancelled；Native failed/cancelled/interrupted 不被通用 Pi completed 覆盖。continue 清理旧候选并退役旧 provider，后续 assistant 开始清理早先观察的外层候选，整轮身份/首响应时钟不重置。
- 先补失败回归：本机实际复现两种错误 Completed、continue 后旧 provider 未退役、固定文字 muted 角色；修复后定点 **80/80**，最终全量 **246/246**。复审新增 **13** 项：生命周期 4、TurnBar 接线/颜色 3、摘要颜色 1、真实双入口接线 5。Native interrupted 对通用 completed 的接线为 TurnBar＋标准公开快照输入测试，不冒充真实 Native 中断或 TUI 验收。
- 规范同步：架构 §7.1、总实施计划 §3.1、Visor 实施计划。API v1 规范及字段/所有权规则不变；不做 P1、正文起始自动收起或 Native session/new 超时修复。
- 备份：首轮 P0 前 `agent/extension-backups/20261117-132610-pi-visor-p0-status/`；中期复审前 `agent/extension-backups/20261117-140642-pi-visor-p0-review/`（含 SHA256 与受保护路径修改前清单）。本次交付成对候选 `agent/extension-backups/20261117-141647-paired-visor-native-p0-review/`，含只读校验与需授权的回滚说明。原 `20261117-120826-paired-visor-native-v1/` 保留并复核通过，不覆盖、不自动恢复 settings。
- 日志：`/var/tmp/pi-visor-p0-review-{before,target,full,contract-joint}.log`；只读边界结果 `/var/tmp/pi-visor-p0-review-boundary.json`。它们是测试/核验日志，不是生产日志。

## Stage V0 记录
### 备份
- 路径：`~/.pi/agent/extension-backups/20261116-223928-pi-visor/`（含 `BACKUP_MANIFEST.txt`、56 个文件 sha256、恢复命令）。
- 原依赖：`node_modules -> ../pi-direct-image/node_modules`（共享软链，已于 V0 拆除，仅删除链接本身）。

### 本地 `tsx` 依赖（方案 A：独立依赖树）
- 命令：`rm node_modules`（软链）→ 修改 `package.json` devDependencies → `npm install --no-audit --no-fund`（在 `pi-visor/` 内，非全局）。
- devDependencies：`@earendil-works/pi-ai|pi-coding-agent|pi-tui ~1.5.2`、`typescript 5.9.3`、`@types/node ^22.10.0`、`tsx ^4.22.4`（实际 4.23.15）。
- 结果：127 packages；`@earendil-works/*` 均为 1.5.2，且与 `pi-direct-image/node_modules/.package-lock.json` 的 integrity 完全一致（0 项差异）。
- 隔离核验：`pi-direct-image/node_modules/.package-lock.json` sha256 不变、顶层条目数 80 不变；`pi-agy-native` 与 `pi-direct-image` 的 24 个非 node_modules 文件 sha256 不变；`pi-agy-native/node_modules` 软链不变。
- install-scripts 警告（@google/genai、protobufjs、esbuild）未批准执行，`tsx` 运行正常，无需批准。
- 回滚：按 BACKUP_MANIFEST 还原源文件；`rm -rf node_modules package-lock.json && ln -s ../pi-direct-image/node_modules node_modules`。

### 基线结果
| 命令 | 结果 |
|---|---|
| `npm run typecheck` | 通过 |
| `npm test`（`tsx --test tests/*.test.ts`） | 131 tests：130 pass / 1 fail |

既有失败：`tests/native-mouse.test.ts:83`（`normalized native thought handler ignores bounds, …`）。
原因：`src/thinking.ts` 的 `handleMouse` 只判断 `type/button`，未校验 `x/y` 是否在 `width×height` 内、未拒绝 `NaN`，越界点击返回 `{handled,render}` 而非 `undefined`。计划在 Stage V2 修复。

### 已知违规待清理（计划阶段）
- `index.ts`：`globalThis.__visorThinkingManager`（V1 移除）。
- `src/pi-modules.ts`：无条件写 `/tmp/pi-visor-debug.log`（V1 移除）。
- `src/run-group.ts` / `run-integration.ts`：`tentativeCollapse`（V2 移除）。

## Stage V1 记录
### 完成项
- `src/pi-host.ts`：唯一宿主装配点，`install()` 顺序为 thinking → turn-bar → tool-display → run-grouping，失败时逆序回滚；`dispose()` 幂等逆序释放。
- `index.ts` 重写：去掉 `globalThis.__visorThinkingManager`；`/visor` 命令与 `session_start` 重试保留。
- 去掉无条件 `/tmp/pi-visor-debug.log` 写入与 `debugLog`（`src/pi-modules.ts`、`thinking.ts`、`tool-display.ts`）。
- `thinking.ts`：原型补丁可撤销（`uninstallPatch`），重载时解开旧包装后再补丁，不叠加；移除无用 `globalThis.AssistantMessageComponent` 探测。
- `tool-display.ts`：`patchToolExecutionComponent` 可撤销（`unpatchToolExecutionComponent`），重载时先解开旧补丁。
- `run-integration.ts`：Stage V2 的临时 AGY 挂载由旧事件形状驱动；Stage V3 已改为由 API v1 claim 后的支持条目挂载/抑制，未 claim 或旧协议历史保留 Native 基础 renderer。

### 测试
- 新增 `tests/prototype-v1.test.ts`（6 例）：普通工具与 AGY 工具同 Run 原位更新、错误计数、Ctrl+O 级联且新工具继承、父层收起保留子状态、同 requestId 去重且不同 requestId 不误伤、宿主释放恢复扁平 transcript、PiHost 幂等。
- 全量：`npx tsc -p tsconfig.json` 通过；`npm test` 137 项中 136 通过，唯一失败为既有 `native-mouse.test.ts:83`（V2 修复）。

### 已知偏差（需在 V2/V3 修正）
- `requestId` 目前从 persisted 条目 `ui.request` 读取，`mountedRequests` 在 `begin()`/`boundary()` 中尚未清理，V3 需按 API v1 `agy-adapter` 完整实现。
- 当前 AGY 挂载仍通过旧 `pi-visor:external-tool` 形状的入口，尚未接入 `NativeUiApi`，V3 替换。

## Stage V2 记录

### 完成项
- `src/run-model.ts`（新）：纯事实层。成员按首次出现排序；assistant usage 按消息身份去重累计（`cacheRead`/`cacheWrite` 分离、未知省略）；`tasks` 板；`statusWord` 由请求结果派生。
- `src/run-view.ts`（新）：展开语义的纯状态机（父层 `layer`、Ctrl+O `cascade`、`touched`、`settled`）。`settleRun` 是唯一自动收起。
- `src/run-status.ts`：Gate 1 第 2 行。整段舍弃，丢弃顺序 cache → in → out → tasks → 时长，tools 与 errors 永不丢。
- `src/run-group.ts`：接入 run-view；状态词只来自请求结果；纯缩进；Collapse 行初版为 `  ▴ Collapse · Run N`，后按 UI Gate 2 用户修订去掉缩进，与顶部箭头对齐。
- `src/tool-display.ts`、`src/run-child.ts`：单工具摘要去掉 `↳`；失败行 `✗ exit N`；取消 `Cancelled`；运行中 `running · 12s`。
- `src/format.ts`：新增 `formatEndSummary`（无工具轻量结束摘要的纯格式化）。
- `src/run-integration.ts`：`mountedRequests` 完整生命周期（挂载添加 → 单次抑制消费 → reset/dispose 清空）；`tasks` 从 Run 自己的 Task 工具结果写入；无工具回合的结束摘要（下一请求清除）。
- `src/thinking.ts`：`handleMouse` 增加边界与 `NaN` 校验，修复 `native-mouse.test.ts:83`。

### 旧语义 → 新语义（逐条，架构 v3）
| # | 旧（v2） | 新（v3 / Gate 1） | 依据 |
|---|---|---|---|
| 1 | 流式正文 `tentativeCollapse` 临时收起 Run，工具再 `reopenIfTentative` | **删除**。流式正文不改变 Run 层 | 架构 §3 |
| 2 | `settle()` 无论失败与否，未 touched 即收起 | 仅"无失败工具 且 未 touched 且非 interrupted/cancelled"时收起一次（`settleRun`） | 架构 §3；implementation-plan §3.1 "失败保持展开" |
| 3 | 工具失败使 Run 状态变 `Worked · recovered` | Run 状态只来自请求结果：Completed / Failed / Cancelled / Interrupted / Working；工具失败只显示 `N errors` | 架构 §5（工具失败≠请求失败） |
| 4 | `Worked`、`Stopped`、`recovered` 标签 | `Completed`、`Cancelled`（用户停止）、`Interrupted`（进程/会话中断）；`recovered` 删除 | 架构 §2、§3.1 |
| 5 | 左竖线 `│`/`└` 树线，摘要前缀 `↳` | 纯缩进，单箭头，无树线；摘要无前缀；失败 `✗` | Gate 1 A |
| 6 | 第 2 行 `N/M tools`、`N notes`、`(N running)` | 第 2 行 `时长 · N tools · N errors · tasks · tokens`；running 由标题 Working 表达 | Gate 1 |
| 7 | 第 2 行多行换行（竖线续行） | 整段舍弃，不换行、不截断数字 | Gate 1（窄屏取舍） |
| 8 | 任务进度拼在底部 Working 行（进度条） | 移入 Run 第 2 行 `tasks X/Y`；Working 行不含进度 | §3.4；Gate 1 |
| 9 | 标题右对齐墙钟时刻 `10:04:12` | 标题与摘要不显示墙钟时刻，只显示时长 | 架构 §2 时间格式（见待确认 A） |
| 10 | 无工具回合右对齐 HH:MM:SS | 无工具回合末尾一行 dim 结束摘要，下一请求清除，不入会话 | Gate 1 第 4 项 |
| 11 | `pi-visor:external-tool`/persisted 条目：有任意 live AGY 工具即吞掉 | 按 `requestId` 去重，单次消费；无 `ui` 的旧条目保留旧规则 | agy-visor-api-v1 §5/§6 |
| 12 | `stopPending` 记为 `interrupted` | 用户停止记为 `cancelled`；`aborted`→cancelled，`error`→failed | Pi StopReason 枚举；架构 §3.1 |
| 13 | 错误徽标点击热区偏移 2 列（双重缩进） | 坐标统一为行内相对，调用方加一次缩进 | 缺陷修复（测试暴露） |
| 14 | 渲染中途失败时子行缓存已发布（半成品） | 缓存只在整帧成功后提交（`pendingFrames`） | 缺陷修复（测试暴露） |

### 测试对齐说明（旧断言的处理）
- 旧的"失败 Run 收起"断言（`per-frame settlement`、`errors settle collapsed`、`D12`、`/visor controlGroups`）按 v3 改为"失败保持展开"。
- 旧的左竖线、`↳`、`Worked/Stopped`、墙钟时刻断言按 Gate 1 改写，每处注释标明 OLD → NEW。
- `child-paint` 颜色断言：原先锁第 0 列的 borderMuted 竖线；竖线删除后改为"第 0 列是无样式缩进、无 Box 背景"，保留"无 Box 背景、detach 字节一致"的核心意图。
- `failed framing` 注入点：竖线删除后改为 Collapse 页脚（最后渲染步骤），保留"失败不发布半成品缓存"的不变量。
- `tests/fixtures/baseline-run-group.ts` 是 v2 冻结参照，仅为通过类型检查做最小改动（去掉已删除的 `stoppedAfter`），不改变其行为。

### 最终决定（审核官拍板，2026-11-16）
- **A 墙钟时刻：保留（旧 Gate 1 记录）**。最终规则为「发出即显示，固定在用户消息，每轮一次」，详见总计划 §3.3.1；以下仅为当时的门禁记录。旧规则仅在 Run 第 1 行右对齐显示 `dim`（`muted`）`HH:MM:SS`，**不出现在单工具行和底部 `Collapse` 行**。绘制条件 `visibleWidth(left) + 2 + time.length <= w`，放不下或缺失有效时间戳则省略，第 1 行绝不折行。无工具轻量结束摘要不带时刻（保持极简）。
- **B 第 2 行不显示 `notes` 段**：同意。
- **C token 格式：小写 `k`**。`<1000` 原样；`<10k` 保留 1 位小数（`1.2k`、`2.0k`）；`>=10k` 取整（`12k`）；百万用小写 `m`。落在 `src/format.ts` 的 `formatTokensShort`。
- **D 无工具摘要时长**：user→assistant 时间戳差值估算；无效或缺失直接省略，不显示 `0s`。由 `pi-adapter.requestDuration` 唯一实现。
- **E 时长格式**：`formatDurShort` 带空格，`1m 12s`、`1h 5m`（与架构 §2 一致）。

### 测试接缝（非决定项，记录备查）
- `RunGroup.tasksForTest()`：只读测试接缝，返回 `model.tasks`，不影响渲染。

### A2 最终决定（用户审核放行 Stage V3）
- Run 第 1 行 `displayTime` **优先取用户请求边界**（Pi `userStartedAt` / AGY `RequestSnapshot.startedAt`）；缺失时回退到首个被观察成员时刻。
- 只改变 `displayTime` 展示，不改 `observeTime` 的成员时刻与 `durationMs` 计算。已在 `run-integration.test.ts` 覆盖请求边界优先，在 `run-group.test.ts` 覆盖缺失边界回退及 duration 独立性。

### Stage V2 收口记录（审核打回后的小步执行）
执行方式：单文件单步，每步跑 `npm run typecheck && npm test`，不使用批量脚本。

| 步骤 | 内容 | 结果 |
|---|---|---|
| 1 | `run-group.ts` `modelTokens()`：`cacheWrite` 为 0 时不再返回全 0 用量 | 144/144 |
| 2 | `run-status.ts` `first()`：决定 A，第 1 行右对齐 dim `HH:MM:SS`，仅在 `visibleWidth(left)+2+time.length <= w` 时绘制 | 144/144 |
| 3a | 新建 `src/tool-view.ts`：单工具摘要行（`groupFooter`、`describeGroupOutcome`、`runningFooter`）、`settledDuration`、`GroupToolPresentation`；`tool-display.ts` 改为导入并重导出类型，调用方路径不变 | 144/144 |
| 3b | `pi-adapter.ts`：`run-integration.ts` 改用 `taskBoardOf`、`hasToolCall`、`requestDuration`；`valid` 与 `validTime` 合一；删除本地 `TASK_TOOLS` | 144/144 |

**结构状态（实测）**：
- `src/tool-view.ts`（113 行）：单工具摘要与展示类型。仅导入 `format.ts` 与 `run-style.ts`，不导入 Pi 原生组件或补丁模块。
- `src/tool-display.ts`：只保留原生 renderer 委托、客户级局部挂载和补丁。
- `src/pi-adapter.ts`：纯函数的 Pi 消息→事实转换（时间、用量身份、任务板、工具调用判定、无工具时长）。
- `src/run-model.ts`：`RunGroup` 持有 `model: RunModel`，标题状态、第 2 行统计、时刻、时长、用量、任务板均从 `RunModel` 派生；`run-group.ts` 已无 `this.metadata` 读取。
- `RunModel` 默认值与历史 Run 的语义：非 live 的 Run 构造时显式 `settle`，否则会被读为 `Working`（此前的真实缺陷，已修正）。

**实测命令与结果**：`npm run typecheck`（退出码 0）；`npm test`（退出码 0，144 tests / 144 pass / 0 fail / 0 skipped）。

### Stage V3 收口（用户已正式验收）
- 已新建 `src/agy-adapter.ts`：本地结构类型、同步 ready/discover、connect/claim/close、历史 decode 委托、requestId + revision 合并、sequence/generation/scope 校验、失败回滚、旧版 legacy 事件仅在无 v1 服务时启用。
- 已从 Visor 删除 ACP 工具名映射表；v1 规范化名称与参数直接来自 API / `decodeHistory`。API 未接管时，`pi-agy-native-tools` 历史条目交回 Native 基础 renderer。
- 已新建 `src/status.ts` 并由 `PiHost` 共享给 `TurnBar` 与 AGY 接管路径；AGY status 仅在 claim 成功后启用，release 不再写回旧 AGY 状态；500ms 节流及重复文案抑制已有单测。
- `src/thinking.ts` 已按 `contentIndex` 追踪并冻结思考区间；正文、工具执行和 UI 等待边界冻结；历史/未测量区间不伪造 `0s`。TurnBar 接入 Pi 事件边界。
- V3 收口内存 Mock/生产接线测试实测：`npm run typecheck` 退出码 0；`npm test` 退出码 0，172 tests / 172 pass / 0 fail / 0 skipped。审核官复核后用户正式放行 Stage V3；此结果不是跨包联调或真实宿主验收。

### Stage V3 审核打回修复记录
- 原失败根因是生产代码把 `mode.ui` 当成聊天容器；现已改为从 `mode.chatContainer` 摘除已渲染基础条目。预先渲染后摘除的记录（`removedV1Entries`）与接管期间跳过渲染的记录（`suppressedV1Entries`）分开追踪。释放时使用保存的原始 custom renderer 和扁平聊天挂载点恢复，不经过 Run tail 拦截。
- rollback 不再以 `ownsV1` 为清理前提：claim 被拒也撤销 prepare mounts；只有实际取得所有权时才清掉 Visor widget 并恢复原生 Working。`mode.ui.setWorkingVisible` 直接兼容；TurnBar 启动先关闭原生 Working。
- `AgyAdapter` 按 requestId 保存终态事实，拒绝更高 revision 的 running 迟到事件，仍允许终态输出/时间补齐。实时 running→终态触发一次 `RunGroup.settle()`；历史初始加载和终态补齐不触发重复结算。
- `StatusController.flush()` 保留显式 `state.now`，否则每次刷新取注入时钟；相同文字不调用 sink，运行计时器续期独立于去重分支。
- 新增 9 项回归（163→172）：四种终态防复活、AGY 实时结算、宿主成功接管/扁平恢复、claim 拒绝撤销预挂载、Pi 启动原生 Working 开关、status 显式时钟/重复写入/续期/释放。
- 保留既有 `prototype-v1` 接管断言，未增加虚假的 `mode.ui.children` 来迁就生产代码。测试间通过真实 shutdown handler 清理 retained captures，避免合成会话相互污染。

### Stage V4 清扫与保护（已正式验收，UI Gate 2 已通过）
- `run-integration.ts`：commit 在摘除任何基础条目前统一记录原始 index（防止前一条摘除导致后续 index 左移）；rollback 先按原 index 升序恢复，再追加接管期间被抑制的新条目。新增反向 history 交付、三条基础 entry 与中间未消费行的恢复顺序回归。
- `setLegacyEvents` 启用兼容回退时立即 `mode.ui?.setWorkingVisible?.(true)`，不依赖第一条工具事件。原 claim/rollback 回归先断言此 enable，再分别核验所有权阶段的写入，未伪造 UI 容器接口。
- `run-status.ts`：窄屏先省略时钟，再单行裁剪标题，绝不让标题折行；未知 outcome 不留下空状态分隔符。第 2 行原有整段取舍规则保持。
- `thinking.ts`：字符推导的 token（含历史）明确加 `~`；未知思考时长仍省略。
- `run-group.ts` / `tool-view.ts`：Cancelled 改用 warning 而非 error；请求 Failed/Interrupted 保留 error。Run 内已知秒级工具时长统一为 `8s` / `1m 12s`，亚秒 `ms` 及非分组的原生展示保持兼容。
- 审查生产显示路径未发现 `recovered` / `restored` / notes / Ctrl 提示等内部标签残留；原生 diff、错误正文与图片 renderer 保留，不为清扫篡改真实输出。
- 已按 Gate 1 的明确 D 结论修订 `agent/designs/pi-visor-architecture.md` §2：所有展开且可见的 Run 都有底部 Collapse，不设长组阈值。
- 快照：`tests/fixtures/ui-gate2/{80,120}.{txt,ansi}`，12 个实际生产渲染场景；来源与限制详见同目录 `README.md`。生成命令 `./node_modules/.bin/tsx tools/generate-ui-gate2.ts`。图片快照为原生非图形终端回退，不冒充真实终端图像验收。
- 新增 7 项回归（172→179）：基础 entry 顺序、dark/light × 80/120 快照四项、窄标题/未知状态、颜色语义。两处保护中的回退 enable 还补进既有宿主回归。
- UI Gate 2 用户修订：底部 `▴ Collapse` 去掉缩进，与顶部 `▾ / ▸` 箭头对齐；同步架构文字与 80/120 列 TXT/ANSI 快照，dark/light 四组快照回归新增列零对齐断言，父层点击行为保持。
- UI Gate 2 用户后续选择“连续左侧竖线”：展开态顶部 `▾` 与底部 `▴` 之间，首列连续绘制 `borderMuted` 色 `│`，包含统计、工具、图片回退和空白行；折叠态不画线。只替换既有 gutter 首个空格，不改变内容列、工具缓存或鼠标坐标。已同步架构、80/120 列快照以及连续性/原生颜色/正文对齐回归。
- 最终实测（含 Collapse 对齐及连续竖线修订）：`npm run typecheck` 退出码 0；`npm test` 退出码 0，**179 tests / 179 pass / 0 fail / 0 skipped**。所有检查全绿后更新本状态文件。

### Stage V5 初轮自动化协议联调（历史基线，原阻塞已解除）
- 用户已确认 Stage V4 与 UI Gate 2 通过并放行 V5。仅在 `tests/joint-integration.test.ts` 动态加载两包真实入口；生产 `index.ts` / `src/**` 无跨包导入，未修改 Native 源码或夹具。
- 新增 `tests/agy-contract.test.ts`：只读加载 6 份共享 JSON，验证 initial → events 消费、重复/乱序幂等、merge、历史 decoder 委托和恢复。此层 expectedHistory 为夹具 oracle；真实 API 的历史解码另在联合测试核验，未复制生产者归一化逻辑。
- `tests/joint-integration.test.ts`：真实双入口、真实 API/claim/EventBus 服务与 Pi 自定义 entry 组件，模拟宿主 API 和 ACP 传输；修复后本机复跑 **18/18**。覆盖双加载顺序、双包独立协议重载、真实 API 夹具解码、live→history 零重复、Working 与 A/B 竞争、connect/claim/mount 三种失败、新建/恢复/tree/compaction 作用域、插话旧工具迟到更新、双向 legacy 兼容与 malformed 历史基础 renderer 回退。
- 矩阵 §5.2 的 8 类自动化协议场景现全部通过；“版本兼容与降级”的 malformed Native renderer 回退断言保留原样且通过。这不代表 §5.3 真实 TUI 项通过。
- 联调发现并修复 3 处 Visor 消费者缺口（均保留联合回归）：工具工厂/初始化先于 Run 创建，避免抛错留下未登记空框；Native transcript rebuild 前 suspend/release，完成后 refresh，避免 rebuilding 中误判挂载失败及基础条目重复；user boundary 保留外部工具身份，迟到更新使用原有工具 frame，避免旧组件永远 running 或把旧工具移到新 Run。
- 前轮曾因加强 malformed 回退断言得到 203 tests / 202 pass / 1 fail，并按要求暂停转交 Native；该失败是历史记录，已被本轮真实复跑取代。用户/审核官已确认 Native 修复通过，本轮没有改动 Native 源码或任何测试断言。
- 最新本机命令与结果：Native `npm run check && npm test` 退出码 0，**82/82**；Visor `npm run typecheck` 退出码 0，`./node_modules/.bin/tsx --test tests/agy-contract.test.ts tests/joint-integration.test.ts` 退出码 0、**24/24（6 + 18）**，`npm test` 退出码 0、**203/203**，均 0 fail / 0 skipped。
- 最初联合联调前后的 Native 29 文件只读校验结论属于修复前记录；后续 Native 改动由其 Session 独立完成并审核。本轮只读运行其检查，未安装依赖、未生成/改写 Fixtures；六份 JSON 对比最初 V5 基线 SHA-256 全部一致。

### 本机 Pi 1.5.2 真实宿主交互验收（历史：旧验收前记录）
- 以下是原备份时点的历史做法；当时各真实宿主项目尚未执行，之后曾报告 H01 故障。现行通过、已知问题与未验证项以文件顶部和 `V5_HOST_ACCEPTANCE.md` 为准。
- 已提交 `V5_HOST_ACCEPTANCE.md`：H01–H12 逐项操作、预期结果、20 行待验收记录表、真实终端前后成对证据方案。环境只做非交互 `pi --version = 1.5.2` 核验，不将其当作实际 TUI 验收。
- 主题方案避免通过 `/settings` 写配置，使用 `--use-theme`；实时外观通知不受终端支持时该子项仍待验收。没有图片/MCP 能力或相应真实场景时逐项记录受阻，不以模拟回退充当通过。
- `agent/settings.json` 已只读解析，两包各有一个原定相对加载项且无条目级选择过滤，文件未修改。只检查加载项并记录字节 SHA-256，不公开其他配置；未授权不得写入，回滚默认也不恢复 settings。
- 已在真实启动/切换/重载前落实成对候选备份：`agent/extension-backups/20261117-120826-paired-visor-native-v1/`，完整复制两包（含隐藏文件、Visor 独立依赖树，保留 Native 原始软链）和私有 settings 副本。源清单拷贝前后一致，payload 逐项一致；独立执行 `verify.py` 通过：**17,331 entries / 15,814 files / 13 symlinks，162,210,867 bytes**。备份目录 0700、settings 副本 0600；源 settings 未改动。
- 备份内含 `BACKUP_MANIFEST.json`、`BACKUP_MANIFEST.txt`、只读 `verify.py` 和 `RESTORE.md`；回滚须用户授权、先停所有相关 Pi、staging 验证后成对恢复，保留当前现场；默认不恢复/改写 settings。没有实际执行回滚。该快照是自动化全绿、真实验收前的候选态；本状态文件及验收文档稍后补记备份位置，快照内保留生成时点版本。该早期备份不代表本次收口版本。

## UI 确认记录
- UI Gate 1：**已确认**（Stage V1，写正式视图前）。结论：
  1. **Run 头部（A 两行固定）**：第 1 行 `箭头 ● Run N · 状态`；第 2 行（缩进 2 列）`时长 · N tools · N errors · tasks X/Y · in · cache r/w · out`。窄屏不换行，按整段舍弃，优先级低→高：cache → in → out → tasks → 时长；状态、工具数、错误数始终保留。数量用小写 `k`（`12k`、`3.1k`），估算加 `~`。无工具请求：一行 dim 轻量摘要 `Completed · 8s · in 1.2k · out 320`，下一请求开始时清除，不写入会话。
  2. **层级装饰（A）**：纯缩进，仅 Run 标题一个箭头（`▸` 折叠 / `▾` 展开），无树线；工具只用状态点。底部行为 `▴ Collapse · Run N`。
  3. **单工具（A）**：第 1 行 `● 工具名(主参数，按宽度裁剪)`；第 2 行缩进摘要，无前缀符号；失败行前缀 `✗` 且 error 色，多行错误最多 3 行并提示 `(还有 N 行)`；`edit` 仅在有可靠 diff 统计时显示 `+n -m`，AGY 无 diff 时显示实际输出首行；运行中显示 `running · 12s`；未知历史时长省略。
  4. **Collapse 阈值（D）**：只要 Run 处于展开态就显示底部 `Collapse` 行。Stage V4 已同步修订 `pi-visor-architecture.md` §2，删除“只在长组展开时提供”的旧文字。
- UI Gate 2：**用户终审确认通过**。审核官本地复核 179/179、80/120 列明暗主题及 12 个场景、颜色与架构 §2；用户明确无需调整，Stage V4 正式验收并放行 V5。

## 需要 Native 配合
### NATIVE-MALFORMED-RENDER（已解除，保留历史追踪）
- Native Session 已完成渲染边界修复并通过审核：使用前复用 `normalizeRequestSnapshot()` 验证；malformed/未知版本回退可用 legacy 内容，无可用内容时安全返回。Native 新增 22 项定点回归，本轮本机复跑 82/82 通过。
- 原 Visor 联合回归断言未放宽，本轮 18/18 与全量 203/203 通过；六份共享 Fixtures 不变。现无待转交的生产者阻塞，可准备真实宿主验收，但不可据此签收真实 TUI。
- 以下为修复前问题描述与原转交记录：
- 复现输入：只读取 `legacy-history.json` 中的合法旧版 `data.toolCalls`，附加 `ui: { apiVersion: 1, request: {} }`。不修改共享 fixture 文件。
- 真实服务 `decodeHistory` 正确返回 `{ kind: "unsupported", reason: "malformed" }`；Visor 不抑制基础 renderer。可是 `src/render.ts:236–238` 只检查 apiVersion 就使用该 request，随后 `toolRecordsFromRequest`（约 207–210 行）直接 `request.tools.map(...)`，抛出 `Cannot read properties of undefined (reading 'map')`。
- 真实 Pi `CustomEntryComponent` 捕获异常后显示 `[pi-agy-native-tools] renderer failed...`；合法的旧版工具正文因此没有得到正常回退显示。未知版本 2 的同构输入则可回退旧版数据，问题集中在 malformed v1。
- 失败回归：`tests/joint-integration.test.ts` 中 `joint §5.2 unknown-version/malformed history stays Native-rendered with one actionable version warning`；已断言保留 base、未知版本只提示一次，并要求 Native 回退不是 renderer error box，未删除/放宽失败断言。
- 建议 Native 修复 renderer 的 v1 request 验证/回退：损坏 ui 不应盖过可用 legacy toolCalls；不得因请求形状错误抛出渲染异常。具体生产修改由 Native Session 完成，Visor 不越界修改。
- 复验命令（在 pi-visor 中）：`./node_modules/.bin/tsx --test tests/agy-contract.test.ts tests/joint-integration.test.ts`，随后 `npm run typecheck && npm test`。此前修复前 V5 暂停；现阻塞解除，恢复自动化全绿后按独立真实宿主门禁推进。
