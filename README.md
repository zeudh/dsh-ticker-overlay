# DSH Ticker Overlay

> 给 [DeepSeek Harness](https://github.com/deepseek-ai) 用的**顶部字幕条**：屏幕最上方一条半透明浮层，实时滚动当前会话的进展。锁定态鼠标穿透、不影响任何点击；解锁后可拖动、滚历史、直接打字发消息、一键打断正在跑的一轮。

运行中——状态点、耗时与 token 统计、可滚的历史：

![运行中](docs/ticker-live.png)

解锁后直接打字发消息，或一键打断当前这一轮：

![输入与停止](docs/ticker-input.png)

效果图：

![效果图](docs/preview.png)

## 它解决什么问题

DSH 在后台跑长任务时，你得不断切回窗口看它到哪一步了。字幕条把这件事摊在屏幕顶上：正在跑什么、上一步说了什么、有没有报错，抬头就看见，不用切窗口。

## 特性

| 功能 | 说明 |
| --- | --- |
| 实时跟随 | 每 600ms 尾随 DSH 会话日志，步级刷新，不占 CPU |
| 鼠标穿透 | 锁定态 `setIgnoreMouseEvents`，点击直接穿透到下面窗口 |
| 热区唤醒 | 鼠标移到右上角浮出 `⇕ ⇔ ⤢ ×` 四个小按钮，移开自动恢复穿透 |
| 历史回放 | 首屏回放最近 1500 条事件，滚轮可翻；收起态自动贴底显示最新 |
| 内联输入 | 解锁后底部有输入框，回车把一句话送进当前会话（中文输入法回车不误发） |
| 一键停止 | `■ 停止` 直接打断正在执行的一轮 |
| 会话锁定 | `🔒` 钉住某个会话，别的新会话写盘也抢不走 |
| 高度记忆 | 手动拖过的高度会记住；双击 `⇕` 恢复自动高度 |
| 零依赖 | 只用 Electron 内置模块，`node_modules` 为空 |

## 运行要求

- Windows 10/11（`setIgnoreMouseEvents` + `setAlwaysOnTop('screen-saver')` 的组合在 Win 上最稳）
- Electron 运行时。如果你装了 DSH 桌面版，可以直接复用它的：
  `%USERPROFILE%\.dsh\dsh-orb\electron-runtime\electron.exe`
- 不需要额外装 Node —— `main.js` 会用 `process.execPath` 以 `ELECTRON_RUN_AS_NODE=1` 的方式拉起 `reader.mjs`。

## 快速开始

```powershell
git clone https://github.com/zeudh/dsh-ticker-overlay.git
cd dsh-ticker-overlay

# 用 DSH 自带的 electron 跑
& "$env:USERPROFILE\.dsh\dsh-orb\electron-runtime\electron.exe" .

# 或者你已经全局装了 electron
npx electron .
```

启动后字幕条出现在屏幕顶部正中，宽度默认 640px。第一次运行还没数据时是空的 —— 去 DSH 里开一个会话，它就开始滚了。

### 启动脚本（Windows）

`启动字幕条.cmd`：

```bat
@echo off
set "ELECTRON_RUN_AS_NODE="
start "" "%USERPROFILE%\.dsh\dsh-orb\electron-runtime\electron.exe" "%~dp0."
```

`ELECTRON_RUN_AS_NODE` 必须清掉，否则 electron 会以 node 模式启动然后立刻退出。

## 配置

| 环境变量 | 作用 |
| --- | --- |
| `DSH_TICKER_NODE` | 指定跑 `reader.mjs` 的 node 二进制。不设则复用当前 Electron（推荐） |
| `DSH_HOME` | DSH 数据目录，默认 `~/.dsh` |

改窗口位置/宽度直接在界面里拖，`main.js` 会把几何信息写进 `window-state.json`。

## 数据从哪来

`reader.mjs` 尾随 `~/.dsh/sessions/<cwd>/session-<id>/session.v4.jsonl.zstd`：

- 这是**一帧一条记录**的 zstd 流，按 magic `28 B5 2F FD` 切帧、逐帧解压，不能整文件解。
- 没有 token 级增量，最细到"步"，所以是秒级刷新而不是逐字上屏。
- 只渲染两类内容：助手正文（`say`）和用户发言（`user`）；工具调用/返回压成一行状态。
- 默认盯 **mtime 最新** 的会话；点 `🔒` 后固定盯 `pin.txt` 里记下的会话 id（文件删掉即恢复自动跟随）。

## 双向桥接（可选）

字幕条默认只读。想用内联输入框发消息、想点 `■ 停止`，需要装一个**服务端插件**（跑在 DSH 进程里，网页侧拿不到 `agents`）：

```
index.html ──IPC──> main.js ──HTTP 127.0.0.1:7788──> plugin/host.js ──> ctx.agents
```

`main.js` 起一个只监听 127.0.0.1 的 HTTP 服务：

| 路由 | 用途 |
| --- | --- |
| `GET /next?after=N` | 插件拉取待执行命令 |
| `POST /result` | 插件回报执行结果 |
| `POST /hello` | 插件上线，带上 `sessions: [...]` |
| `POST /cmd` | 手工塞一条命令（调试用） |

插件侧的 `send` 走 `agent.followup(...)`，`stop` 走 `agent.cancel(...)`。

### 装插件的三个坑

1. **只写 `dependencies` 不生效。** DSH 只加载 `~/.dsh/profiles/desktop/package.json` 里 `dsh.profile.bundles` 名单内的包。
2. **必须带 `dsh.bundle.patch`。** `"dsh": {"bundle": {"patch": "./cordis.patch.yml"}}`，patch 里 `- insert:` 一个 `{id, name}` 条目。
3. **会话 id 前缀不一致。** DSH 内部是 `session-<uuid>`，目录名给的是 `<uuid>`，两侧都要做前缀翻译。

另外命令号必须单调递增（用时间戳），否则字幕条重启后插件会以为"这些都看过了"。

## 排错

- 日志：`ticker.log`（只记 error 级别，正常流程不写，超过 256KB 自动轮转一次）。
- 输入框提示"没人来取" → 桥接插件没挂上，检查上面三个坑后重启 DSH。
- 提示"会话还没在 DSH 里打开" → 那个会话是冷的，先在 DSH 里点开它。
- 日志里 `EADDRINUSE` → 7788 被占，关掉占用进程或改 `BRIDGE_PORT`。

## 目录

| 路径 | 作用 |
| --- | --- |
| `main.js` | Electron 主进程：窗口、穿透、桥接 HTTP、reader 生命周期 |
| `preload.js` | 安全暴露的 IPC 桥 |
| `index.html` | 渲染层：字幕流、热区按钮、输入框 |
| `reader.mjs` | 读会话日志的独立子进程 |
| `plugin/` | 桥接插件源码（可选安装） |

## License

MIT
