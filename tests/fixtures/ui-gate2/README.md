# UI Gate 2 — 待用户终审

这些是合成数据经过**实际生产组件**的渲染输出，不是手写效果图。

- `80.txt` / `120.txt`：去 ANSI、去行尾填充后的完整快照（标题右对齐空格保留）。
- `80.ansi` / `120.ansi`：dark 主题原始 ANSI 输出，保留真实颜色与行尾填充。可在支持 ANSI 的终端用 `less -R` 查看。
- 12 个场景：Working、Waiting for permission、Waiting for answer、Completed、Failed、Cancelled、原生 edit diff、原生图片文本回退、裁剪说明、`/visor errors`、无工具轻量摘要、未知思考时长与估算 token。

## 来源与限制

- `tests/fixtures/ui-gate2.ts` 调用生产 `RunGroup`、`ThinkingManager`、`formatEndSummary` 及 Pi 1.5.2 `ToolExecutionComponent`。
- diff 通过真实 `createEditToolDefinition().execute()` 编辑一次性临时文件产生；结束后清理临时目录。
- 图片使用有效合成 1×1 PNG，交给原生 read renderer；显式设定无图片协议的终端能力，展示其真实 `[Image: [image/png] 1x1]` 回退，避免把 Kitty 控制序列剥离后误报为空白图片。这里**不代表已验收真实终端图像绘制**，后者属于 V5 宿主验收。
- 裁剪场景为合成的生产者文本 `(output truncated)`，验证展示保真；API 的 `outputTruncated` 到说明文字转换另由现有 integration 测试覆盖。
- `/visor errors` 场景调用生产 `RunGroup.openErrors()`，保留全组计数但只展示错误工具；工具失败不直接推断整个请求 Failed。
- 暂停场景的 Run 标题表示真实请求 phase，工具仍未返回结果，故工具摘要为 `running`，不是虚构已结束的工具。
- 原生 diff 的成功结果文本与错误正文均未删除；Visor 自己只生成一份稳定摘要，不篡改原始工具输出。
- 颜色语义：普通数据 dim/muted；成功 success；失败 error（另有 `✗`）；等待与取消 warning；状态始终有文字。
- dark/light 两种主题、80/120 两种列宽均做实际渲染回归；纯文本快照应一致。原始 ANSI 文件为 dark 主题。

## 复现

在 `pi-visor/` 中使用已有独立依赖树：

```sh
./node_modules/.bin/tsx tools/generate-ui-gate2.ts
npm run typecheck && npm test
```

生成器不会自动接受 UI Gate 2；快照更新必须逐项审查。当前等待用户明确确认，未进入 V5。
