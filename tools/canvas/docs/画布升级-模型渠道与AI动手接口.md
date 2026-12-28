# 画布升级：模型渠道 + AI 直接动手（2026-12-18）

这次只动后端，前端文件（`public/`）一行没改，免得和正在改前端的窗口撞车。下面三个东西都已经在 9190 上生效，前端照着接就行。

## 1. 模型清单接口 `GET /api/models`

要带 `x-canvas-token` 请求头（和别的接口一样）。返回：

```json
{
  "ok": true,
  "models": [
    {
      "id": "seedream_5.5", "model": "seedream_5.5",
      "provider": "doubao", "providerLabel": "豆包",
      "kind": "image", "label": "Seedream 5.5", "note": "新一代档位；质感与细节更强",
      "default": false, "qualities": ["1K", "2K", "4K"], "counts": [1, 2, 4],
      "ratios": ["1:1", "4:3", "3:4", "16:9", "9:16", "21:9"],
      "duration": null, "external": false, "available": true
    },
    {
      "id": "mock:test-image", "model": "test-image",
      "provider": "mock", "providerLabel": "模拟渠道",
      "kind": "image", "label": "模拟出图",
      "qualities": ["1K", "2K"], "external": true, "available": true
    }
  ],
  "providers": [{ "id": "mock", "label": "模拟渠道", "type": "openai", "baseUrl": "http://...", "hasKey": true, "modelCount": 1 }]
}
```

前端怎么接（替换 `public/app.js` 里那两份写死的常量）：

- 页面启动拿到配置后请求一次 `/api/models`，按 `kind` 筛出 `image` / `video` 两组，直接渲染 `label`。
- 节点 `params.model` 存 `m.id` 原值（豆包模型不带前缀，外部模型带 `渠道id:` 前缀，别拆）。
- 视频节点按 `duration.min / duration.max` 当滑块上下限，清晰度用 `qualities`。
- 外部模型不会估豆包点数（后端固定返回 0），前端显示点数的地方跳过或显示「—」。

内置的 9 个豆包档位和原来 `app.js` 里完全一致：`seedream_5.0_flash`(默认)、`seedream_5.5`、`seedream_5.0_pro`、`seedream_4.5`、`seedream_4.0`；`seedance_2.5`(默认)、`seedance_2.0`、`seedance_2.0_fast`、`seedance_2.0_mini`。

## 2. 外部模型渠道（config.json 的 `providers`）

`data/config.json` 加一段（也可以 `PATCH /api/config`，body 里带 `providers` 数组整份覆盖）：

```json
"providers": [
  {
    "id": "jimeng",
    "label": "即梦",
    "type": "openai",
    "baseUrl": "https://你的渠道地址",
    "apiKey": "sk-...",
    "imagePath": "/v1/images/generations",
    "videoPath": "/v1/video/generations",
    "models": [
      { "id": "seedream_4.0", "label": "即梦 Seedream 4.0", "kind": "image", "qualities": ["1K", "2K"], "note": "" },
      { "id": "视频模型名", "label": "即梦视频", "kind": "video", "qualities": ["720P"], "duration": { "min": 4, "max": 15 } }
    ]
  }
]
```

- `id` 只能小写字母开头、字母数字下划线横杠，2~20 位，`doubao` 是保留字，填了会被丢掉；`baseUrl` 必须是 `http(s)://` 开头；不合规的渠道直接忽略。
- 图片请求：`POST <imagePath>`，body `{ model, prompt, n, response_format: "url", size, image? }`；`size` 按比例和清晰度换算（1K 基准 1024，2K ×2，4K ×4，最长边封顶 4096），有参考图时 `image` 是 base64 data URL 数组。
- 视频请求：`POST <videoPath>`，body `{ model, prompt, duration, ratio, quality?, image? }`。只支持同步返回成品链接的渠道（返回体里 `data[].url`、`videos[].url` 或顶层 `url` 都认）；只回任务号的异步渠道接不了，会报错说明。
- 返回里 `url` / `b64_json` 都认。出完自动保存到本地素材库、回写节点，和豆包出的图走同一套。
- 选外部模型不需要前端另传 `engine`：`params.model` 带 `渠道id:` 前缀，后端自己路由到外部渠道；豆包模型还是原来的 CLI 那条路。外部渠道不占豆包会话，也不计豆包点数，账单里模型名记为 `渠道id:模型名`。
- `apiKey` 只存在本机 config.json，`/api/models` 和 `/api/config` 都不回传明文。

## 3. AI 直接动手 `POST /api/agent/act`

和 `/api/agent/plan` 的区别：plan 只出计划给前端执行；act 是后端真去改磁盘上的画布，最多来回 4 轮（模型出操作 → 服务端执行 → 结果喂回去）。

请求：

```json
{ "canvasId": "cxxxx", "goal": "帮我建一个首帧节点，参考主图，模型换成 seedream_5.5，再连一条线", "maxRounds": 2, "allowRun": false }
```

- `allowRun` 默认 `false`：模型可以调 `node.run`，但会被跳过（结果里标 `skipped: true`），必须用户明确要求并且传 `true` 才真提交生成任务。
- 画布有任务在跑时返回 409，和其它 Agent 接口一个规矩。
- 返回 `{ ok, say, results:[{op, ok, nodeId/..., error?}], rounds, canvas:{...最新画布快照} }`。前端拿到后直接刷新当前画布（或 poll `GET /api/canvases/<id>`）。

支持的操作（模型只能从这些里选，最多 12 个）：

| op | 参数 | 作用 |
|---|---|---|
| `node.add` | `kind`(image/video/text), `title`, `prompt`, `text`, `ratio`, `model`, `quality`, `count`, `duration`, `from:[节点id]`, `x`, `y` | 新建节点；`from` 里的节点各连一条线过来当上游参考 |
| `node.set` | `id`, 以及要改的字段（title/prompt/text/ratio/model/quality/count/duration/x/y） | 只改写出来的字段；模型写错会整条失败，不会改半截 |
| `node.remove` | `id` | 删节点并清掉连着它的线 |
| `edge.add` | `from`, `to` | 上游 → 下游连线 |
| `edge.remove` | `id` 或 `from`+`to` | 删线 |
| `asset.attach` | `id`, `assetId`(可只写前 12 位), `replace?` | 把素材库里的素材挂到节点上 |
| `asset.process` | `id`, `action`, `assetId?`, `start?`, `end?`, `time?`, `ratio?` | 直接处理节点素材（分离音频 / 静音 / 裁剪 / 裁画面 / 截帧），结果另存成右侧新节点，不花点数 |
| `node.run` | `id` | 仅 `allowRun:true` 时提交生成任务，返回 `taskId` |

模型的 system prompt 里会带当前可用模型清单，只能挑清单里的同类型模型；画布快照里的节点 id、素材 id 是真实存在的（素材 id 截了前 12 位）。

## 4. 自测

```
node test/upgrade-check.js
```

临时目录起 19190 临时实例 + mock 服务，当前 41 项检查：模型清单、providers 清洗、外部渠道出图并回写节点、两轮 act 建节点/连线/改模型、素材挂载、非法模型拦截、未授权 run 跳过，以及对话记忆、外部直调、冲突保护、命令行入口和 `--resume` 参数。

## 5. 别忘了：两份画布代码

`D:\ZCode工作区\doubao-canvas`（开发工程）和 `D:\HeronBo Workbench\skill\tools\canvas`（工作台随包副本）是两份独立文件，不是硬链接。工作台启动找画布时先看环境变量 `HERONBO_CANVAS_DIR`，没有就用随包副本。前端改的是哪份，另一份不会跟着变——要么启动工作台时把 `HERONBO_CANVAS_DIR` 指到开发工程，要么把随包副本同步过去。

## 6. 外部 Agent 反过来调画布（2026-12-22）

### 6.1 不经过模型的操作口 `POST /api/agent/ops`

外部 Agent（豆包 CLI、工作台 Agent、脚本）直接传 ops 数组改画布，不再套一层画布里的模型：

```json
{
  "canvasId": "c123456789",
  "allowRun": false,
  "ops": [
    { "op": "node.add", "kind": "image", "title": "首帧", "prompt": "雨夜街头", "ratio": "16:9" },
    { "op": "node.set", "id": "nxxxx", "prompt": "换个光" },
    { "op": "edge.add", "from": "nxxxx", "to": "nyyyy" }
  ]
}
```

- 支持单条对象或数组，最多 12 条，操作集和 `/api/agent/act` 完全一致。
- `allowRun` 默认 `false`，`node.run` 会被跳过；为 `true` 才提交生成任务。
- 返回 `{ ok, canvasId, results, changed, canvas, updatedAt }`；每条结果带 `ok`/`error`/`skipped`/`taskId`。

### 6.2 修改时间与写入冲突保护

- `GET /api/canvases/<id>/meta`：返回 `updatedAt`、节点数、连线数、`running`。
- 前端定时 2.2 秒查 `meta`，发现磁盘上的画布被别处改过就自动拉最新内容，保留当前视角和选中；正在拖拽、输入、保存、Agent 运行时先不打断。
- `PUT /api/canvases/<id>` 可带 `baseUpdatedAt`（前端全量保存已经带）；磁盘上的 `updatedAt` 更新时返回 409 `{ conflict: true }`，前端提示并刷新，避免旧页面覆盖外部 Agent 的改动。
- 只改视口（`PUT` 只传 `viewport`）不算内容变化，不更新 `updatedAt`，不会触发别的窗口误刷新。

### 6.3 画布命令行 `canvas-cli.js`

```text
node canvas-cli.js list / show <id> / meta <id> / new <标题> / models
node canvas-cli.js ops <id> <JSON|@文件|-> [--allow-run]
node canvas-cli.js act <id> <目标> [--allow-run] [--rounds 2]
node canvas-cli.js wait <id> [--timeout 300] [--interval 1500]
node canvas-cli.js upload <文件>
node canvas-cli.js history <id> / clear-chat <id>
```

- 自动请求画布首页读 `__CANVAS_TOKEN__`，不用手动填；可用 `--url` / `--token` 或 `CANVAS_URL` / `CANVAS_TOKEN` 覆盖。
- 所有结果一行 JSON 输出（`--pretty` 可缩进），失败也输出 `{ ok:false, error }` 并以非零码退出。
- 仓库根目录有 `canvas-cli.cmd` 包装，Windows 下也可以 `canvas-cli ...` 调用。

### 6.4 画布 AI 对话记忆

- `data/agent-chats/<canvasId>.json` 按画布保存最近对话和 CLI 会话号；接口 `GET /api/agent/history?canvasId=`、`POST /api/agent/history/clear`。
- `/api/agent/plan` 和 `/api/agent/act` 都会把最近 8 条对话压进提示词，并透传 `sessionId` 给网关。
- 豆包 CLI 适配器（`lib/cli_bridge.js` / `lib/cli_gateway.js`）支持 `--resume <会话ID>`，续不上自动回退新会话一次；`resolveCliExe()` 会按当前 Windows 用户的 `LOCALAPPDATA` 找 CLI，不再写死 `C:\Users\pc`。
- 前端「与 AI 对话」打开时载入历史，右上角「↺」清空；刷新页面后继续聊，不再只剩欢迎语。

## 7. 画布上直接处理素材（2026-12-22）

### 7.1 能做什么

选中带视频 / 音频 / 图片素材的节点（本地素材节点或已经生成出结果的图片 / 视频节点），检查器里多一块「直接处理这份素材」：

| 按钮 | 适用素材 | 说明 |
|---|---|---|
| 分离音频 | 视频 | 去掉画面，导出纯音频 `.m4a` |
| 视频静音 | 视频 | 保留画面，去掉整条音轨，输出 H.264 画面并带封面 |
| 裁剪时长 | 视频 / 音频 | 填起止秒数，保留中间一段；视频会重编码保证切点准确，音频直接导出 `.m4a` |
| 裁画面 | 视频 / 图片 | 选 9:16 / 16:9 / 1:1 / 4:3 / 3:4，按比例裁中间画面，不拉伸 |
| 截一帧 | 视频 | 填秒数，导出这一帧 JPG 图片 |

- 每次处理都是**另存一份新素材**，生成源节点右侧的新节点并连一条线，原素材不动；新节点标题自动带「· 音频」「· 静音」「· 裁剪2-5秒」「· 9:16」这类后缀。
- 处理在后台用本机 `ffmpeg` / `ffprobe` 跑，窗口隐藏，不会弹黑框；处理中按钮区显示进度文字，结束后自动选中并定位到新节点。
- 视频节点有多个结果时，处理区顶部有「处理哪份」下拉框，可选具体哪一个结果。

### 7.2 接口 `POST /api/media/ops`

```json
{
  "canvasId": "c123456789",
  "nodeId": "nvideo001",
  "assetId": "素材完整id或前12位",
  "op": "extract_audio | mute_video | trim_video | trim_audio | crop_ratio | extract_frame",
  "start": 0.5,
  "end": 2,
  "time": 1.5,
  "ratio": "9:16"
}
```

- `trim_video` / `trim_audio` 用 `start` / `end`（秒）；`extract_frame` 用 `time`（秒）；`crop_ratio` 用 `ratio`（`9:16`、`16:9`、`1:1`、`4:3`、`3:4`、`21:9`、`3:2`、`2:3`）。
- 返回 `{ ok, node, asset, message }`；失败返回 4xx 和白话原因（例如视频本来没声音、结束时间超过总时长、画面本来就是目标比例）。
- 不经过模型也能被外部 Agent / 脚本调用；`asset.process` 操作走的是同一套逻辑，`canvas-cli.js ops` 里直接写即可。

### 7.3 自测

```
node test/media-ops-check.js
```

临时目录起 19193 临时实例，现场用 ffmpeg 合成 3 秒带声音的小视频和一张 PNG，覆盖上传、分离音频、静音、裁剪视频、裁剪音频、视频/图片按比例裁画面、截帧、错误输入、节点素材信息保留，以及 `agent/ops` 的 `asset.process`，当前 34 项全过。