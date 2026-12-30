<div align="center">

![HeronBo · AI 视频提示词创作台](./assets/banner.png)

# HeronBo · AI 视频提示词创作台

**把文案和素材变成可以直接粘贴的分镜提示词，再把图片、参考音色和视频在画布里连线出片。**

<p>
  <a href="https://github.com/heronbo111/HeronBo-AIGC-Prompt/releases/latest"><img src="https://img.shields.io/badge/%E6%9C%80%E6%96%B0%E7%89%88%E6%9C%AC-v0.8.4-2563eb?style=flat-square" alt="最新版本 v0.8.4"></a>
  <img src="https://img.shields.io/badge/%E5%B9%B3%E5%8F%B0-Windows%2010%2F11%20%7C%20macOS-111827?style=flat-square" alt="平台 Windows 10/11 | macOS">
  <img src="https://img.shields.io/badge/%E6%9E%B6%E6%9E%84-x64%20%7C%20arm64-4f46e5?style=flat-square" alt="架构 x64 | arm64">
  <a href="./SKILL.md"><img src="https://img.shields.io/badge/Agent%20Skill-heronbo--aigc--prompt-7c5cff?style=flat-square" alt="Agent Skill"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-16a34a?style=flat-square" alt="License MIT"></a>
</p>

**简体中文** | [English](./README.en.md)

写视频提示词 · 拆解二创爆款 · 六维评分复盘 · 画布连线出片 · Windows / macOS 双平台

</div>

---

**HeronBo** 是一套跑在你自己电脑上的 **AI 视频提示词工作流 + 本地桌面创作台**。给它文案、台词和图片/视频/音频素材，它先按制作方向定写法、按素材路线取模板，产出结构统一、可直接粘进即梦、Seedance 等平台的提示词；出片后还可以把成片丢回来拆解、打六维分，评分会沉淀成规则，下一轮写得更准。

除了给 Agent 用的 Skill，它还带一个**妙搭白瓷风格的本地桌面工作台**和**内嵌画布 v2**：在项目里走完「选项目 → 素材识别 → 出提示词 → 视频生成 → 成片审阅 → 打分反馈」整条流程，也能在画布上把图片卡、音频卡、视频卡连线，挂参考音色直接出片。

## 立即下载

👉 **[前往最新版本下载页（Releases Latest）](https://github.com/heronbo111/HeronBo-AIGC-Prompt/releases/latest)**

不知道自己电脑该下哪个包？对照下面这张表就行：

| 你的电脑 / 用途 | 下载哪个文件（点击直达） | 说明 |
| --- | --- | --- |
| Windows 10 / 11（64 位） | [`HeronBo-Workbench-Setup-v0.8.4.exe`](https://github.com/heronbo111/HeronBo-AIGC-Prompt/releases/download/v0.8.4/HeronBo-Workbench-Setup-v0.8.4.exe) | 双击安装即可；首次安装和手动覆盖安装都下这个 |
| Mac 苹果芯片（M1 / M2 / M3 / M4 等） | [`HeronBo-Workbench-0.8.4-arm64.dmg`](https://github.com/heronbo111/HeronBo-AIGC-Prompt/releases/download/v0.8.4/HeronBo-Workbench-0.8.4-arm64.dmg) | 打开后把 App 拖进「应用程序」文件夹 |
| Mac 老款 Intel 芯片 | [`HeronBo-Workbench-0.8.4-x64.dmg`](https://github.com/heronbo111/HeronBo-AIGC-Prompt/releases/download/v0.8.4/HeronBo-Workbench-0.8.4-x64.dmg) | 同上，拖进「应用程序」即可 |
| Windows 在线更新专用包 | [`HeronBo-Workbench-Update-v0.8.4.zip`](https://github.com/heronbo111/HeronBo-AIGC-Prompt/releases/download/v0.8.4/HeronBo-Workbench-Update-v0.8.4.zip) | **这是软件内在线更新用的包**，手动安装请下上面的 `Setup.exe` |
| 文件完整性校验 | [`SHA256SUMS.txt`](https://github.com/heronbo111/HeronBo-AIGC-Prompt/releases/download/v0.8.4/SHA256SUMS.txt) | 用来核对下载的安装包哈希是否一致 |

> **怎么查 Mac 芯片**：点 Mac 左上角苹果菜单 →「关于本机」，看到「芯片 Apple M…」就选 `arm64.dmg`；看到「处理器 Intel」就选 `x64.dmg`。
>
> 桌面安装包内置了 Python、Node、ffmpeg 和提示词工具链，**不用自己配开发环境**。如果只想让 AI Agent 帮忙写提示词、不需要桌面窗口，也可以只装下面的 [Agent Skill](#只装-agent-skill在-ai-助手里直接用)。

## 核心亮点

- 🧭 **六大制作方向，先定方向再定路线**：口播带货 / 视频复刻 / 剧情叙事 / 图生视频 / 二创混剪 / 自定义，再按图生、文生、参考视频生视频、参考替换四类素材路线取模板；统一骨架小节名与顺序固定，出稿自动跑提示词体检。
- 🎬 **AI 成片拆解与二创复现**：用户发来一条成片，先抽帧/转写拿机器证据，再过「读片三问」出拆解报告；换人、换物、换装、复刻动作按难度分级选方案，保留原片动作构图只换表现层。
- ⭐ **六维评分复盘闭环**：口型同步、台词、动作跟随、形象一致性、语速、节奏卡点逐项点分，外加字幕/运镜/AI 畸变违禁项与星级结论；评分写回本地项目库并沉淀进规则库，越用越准。
- 🖥️ **本地桌面四栏创作台**：项目库管理、素材归类、提示词版本切换、待确认弹窗、六维评分全在一个窗口里完成；项目文件都是普通文件夹和文本，随时能用资源管理器打开。
- 🕸️ **内嵌画布 v2，图片/音频/视频连线出片**：把音频卡连到视频卡、提示词里写好台词，生成的视频就用这段音频的音色说话；走豆包用量套餐扣点，成片**官方无水印**。支持多参考素材缩略图引用、历史版本保留与重抽不覆盖旧图。
- 🧾 **实扣点数透明，失败原因不靠猜（v0.8.4）**：出片后卡片右下角直接冒出「实扣 xx 点」小标签，右侧详情与进度里记录套餐明细；版权拦截、审核没过这类失败把豆包的具体原因直接贴在卡片上。连错线会像即梦那样抖一下并说清原因，方向连反自动理顺，选中连线可直接删掉。

## 界面预览

### 本地四栏创作台：选项目、素材归档、提示词正文与六维评分一屏完成

![本地四栏创作台](./assets/studio-workbench.png)

### 内嵌画布 v2：图片参考 + 参考音频连线出片，卡片右下角直接显示「实扣点数」

![画布参考音色连线出片](./assets/canvas-wire.png)

### 节点详情与生成参数：提示词、上游参考素材、模型档位与扣费方式一目了然

![画布节点详情与生成参数](./assets/canvas-detail.png)

### 生成失败直接说清原因：版权/审核拦截不再只弹一句「生成失败」

![画布失败原因直接显示](./assets/canvas-fail-reason.png)

## 快速上手

### 用桌面创作台（Windows / macOS）

1. **安装并打开**：Windows 运行 `Setup.exe` 安装；Mac 把 App 拖进「应用程序」后打开（首次被拦截看下面的[安装与首次打开提示](#安装与首次打开提示)）。
2. **选一次项目库**：在「工作台」里选一个用来存项目的文件夹（比如 `D:\工作台AI` 或文稿下的 `HeronBo项目库`）。以后所有项目、素材、成片和评分都放在这个目录里。
3. **建项目、丢素材**：点「新建项目」，把文案、参考图、产品图、参考音频拖进 ② 栏。素材会复制进项目的 `素材/` 文件夹，不引用外部临时路径。
4. **选方向、出提示词**：在 ② 栏选好「制作方向」（默认口播带货，可切换剧情叙事、视频复刻等），点「出提示词」，Agent 写好会直接出现在 ③ 栏，可复制正文或看改稿。
5. **去生成、拿回来打分**：复制提示词去即梦 / Seedance 等平台生成，或者点「豆包生成视频」「即梦一键生成」、到「画布」页连线出片。成片丢回 ④ 栏，逐项点完六维和星级后点「保存评分」，系统会自动把反馈回收进规则。

### 只装 Agent Skill，在 AI 助手里直接用

最省事的方式，是把仓库链接直接丢给你的 Agent：

```text
帮我安装这个 skill：https://github.com/heronbo111/HeronBo-AIGC-Prompt
```

或者用 npm：

```bash
npm i -g heronbo-aigc-prompt

# npm 11+ 默认不跑 postinstall，需要显式放行一次：
npm i -g --allow-scripts=heronbo-aigc-prompt heronbo-aigc-prompt

# 想指定安装目录：
HERONBO_SKILL_DIRS="D:/somewhere/skills" npm i -g heronbo-aigc-prompt
```

或者手动安装：

```bash
git clone https://github.com/heronbo111/HeronBo-AIGC-Prompt.git
cd HeronBo-AIGC-Prompt
mkdir -p ~/.zcode/skills/heronbo-aigc-prompt
cp -r SKILL.md references samples tools ~/.zcode/skills/heronbo-aigc-prompt/
```

国内访问 GitHub 慢，可以用 Gitee 镜像：`https://gitee.com/HeronBo/HeronBo-AIGC-Prompt`。没有 git 的话下载仓库 ZIP 解压后运行 `python 安装向导.py` 也可以。

| Agent | Skill 安装目录（`~` 在你的用户目录下） |
| --- | --- |
| ZCode | `~/.zcode/skills/heronbo-aigc-prompt/` |
| Claude Code | `~/.claude/skills/heronbo-aigc-prompt/` |
| Codex CLI | `~/.codex/skills/heronbo-aigc-prompt/` |
| DeepSeek Harness (DSH) | `~/.dsh/skills/heronbo-aigc-prompt/` |
| WorkBuddy 等通用 Agent | `~/.agents/skills/heronbo-aigc-prompt/` |
| 豆包工作台（Windows） | `%LOCALAPPDATA%\DoubaoWork\User Data\<你的profile>\.doubaowork\agent_mode\workspace\.user_skills\heronbo-aigc-prompt\` |

> 豆包工作台可能建了多个 profile（正在用的不一定叫 `Default`），装错 profile 会找不到技能。装完可以跑 `python tools/环境检查.py` 检查运行环境（Mac / Linux 把路径分隔符换成 `/`）。画布连线出片走的是豆包生成通道：Windows 需本机已登录豆包客户端或对应生成通道；Mac 苹果芯片版已内置官方豆包命令行程序（首次出片需按提示在终端完成登录授权），Intel Mac 因官方未提供该程序暂不支持画布出片。

### 平时怎么跟它说（不用背命令）

| 你说的话 | 它会做什么 |
| --- | --- |
| 「把这段口播文案写成 Seedance 提示词」 | 判定口播带货方向，按固定机位、逐拍切句、锁音色出统一骨架提示词并跑体检 |
| 「让这张图里的人动起来，别改长相和构图」 | 走图生视频路线，图当唯一首帧锚，只写 1–2 个微动作与幅度 |
| 「照这条参考视频的动作和运镜复刻一条」 | 抽帧读运镜/动作/节奏，只换你要求的主体，原片机位构图锁死 |
| 「把视频里的人换成另一个角色」 | 走替换类手册，按 L1–L4 难度评估选原片直投或深度片方案 |
| 「帮我拆一下这条爆款为什么能爆」 | 先出机器证据 + 读片三问的拆解报告，再和你确认复现路线 |
| 「用我这段录音的音色做口播视频」 | 在画布上把音频卡连到视频卡，按参考音色出片并显示实扣点数 |

## 安装与首次打开提示

- **Windows**：双击 `HeronBo-Workbench-Setup-v0.8.4.exe` 按提示安装。若出现 SmartScreen 蓝色提示，点「更多信息」→「仍要运行」。软件未购买代码签名证书，个别杀毒软件可能误报，可在 Windows 安全中心「保护历史记录」中恢复。
- **macOS（首次打开必看）**：dmg 打开后把 App 拖进「应用程序」即可使用。因为 **Mac 版未做 Apple 付费开发者签名与公证**，首次打开如果提示「无法验证开发者」或「未经验证的开发者」，请任选一种方式放行：
  - 去「**系统设置 → 隐私与安全性**」，往下找到对应提示，点「**仍要打开**」；或
  - 在「应用程序」文件夹里**右键点击 App → 打开**，在弹窗里再确认一次「打开」。
- **Mac 画布出片的芯片限制（实话实说）**：Mac 苹果芯片包（`arm64.dmg`）已内置官方豆包命令行程序，首次用画布出片按提示在终端完成登录授权即可；Intel Mac（`x64.dmg`）官方未提供该命令行程序，因此 **Intel Mac 上画布 AI 连线出片通道暂不可用**，但提示词生成、成片拆解、六维评分复盘等功能完全正常。
- **Windows 与 Mac 功能差异（实话实说）**：

| 功能 | Windows 10/11 | macOS 苹果芯片（arm64） | macOS Intel（x64） |
| --- | :---: | :---: | :---: |
| 提示词生成、素材归类、分镜预览、项目库管理 | ✅ | ✅ | ✅ |
| 画布参考连线出片、参考音色、实扣点数显示 | ✅ | ✅（已内置官方豆包命令行，首次按提示在终端登录授权） | ❌ 官方未提供该命令行，画布出片暂不可用 |
| 成片拆解与六维评分复盘 | ✅ | ✅ | ✅ |
| 软件内一键在线更新（检查更新自动升级） | ✅ | ❌ 不提供，出新版下载新 dmg 覆盖即可 | ❌ 不提供，出新版下载新 dmg 覆盖即可 |
| 窗口置顶、命令行会话自动收起等 Windows 桌面系统级功能 | ✅ | ❌ Mac 版不提供 | ❌ Mac 版不提供 |

## 在线更新说明

- **Windows**：点窗口右上角的「检查更新」，软件会自动下载更新包并完成升级。Release 里的 `HeronBo-Workbench-Update-v0.8.4.zip` 就是给这个更新功能准备的，**手动安装不用下 zip，直接下 `Setup.exe`**。也可以下载新版 `Setup.exe` 双击覆盖安装，本地项目库数据会完整保留。
- **macOS**：Mac 版不提供软件内一键热更新。以后出新版本时，重新下载对应芯片的新 `.dmg` 文件，打开后把 App 拖进「应用程序」选「替换」覆盖即可。项目库、提示词和画布数据存在本地独立目录，不受覆盖安装影响。

## 文件完整性校验（SHA-256）

每个正式版本的下载页都附带 `SHA256SUMS.txt`，下载后可核对安装包是否完整：

- **Windows**：在文件所在文件夹的地址栏输入 `powershell` 回车，执行 `certutil -hashfile HeronBo-Workbench-Setup-v0.8.4.exe SHA256`，对比输出的哈希值。
- **macOS**：在终端进入下载目录（默认 `cd ~/Downloads`），执行 `shasum -a 256 HeronBo-Workbench-0.8.4-arm64.dmg`（Intel 芯片换成 `x64` 文件名），对比 `SHA256SUMS.txt` 里的对应行。

## 更新日志

### v0.8.4 重点更新

- **画布挂音频参考直接出片**：音频卡连视频卡，提示词写好台词即按参考音频音色说话；走用量套餐扣点，成片不带水印。
- **卡片直接显示豆包真实扣点数**：出片后右下角显示「实扣 xx 点」，右侧详情与进度记录完整套餐明细，不再只拿预估数糊弄。
- **连错线会像即梦那样抖一下并说清原因**：音频连图片、绕成死循环等连法会被拦住提示；方向连反自动理顺成「图片 → 视频」。
- **生成失败直接说出具体原因**：版权拦截、审核没过等失败把豆包的真实说法直接显示在卡片上。
- **顺手修复**：画布音频不再被误识别成图片卡、选中连线可正常删除、图片卡不再拿连进来的视频冒充参考。

完整历史版本记录请查看 [CHANGELOG.md](./CHANGELOG.md)。

## 隐私说明与使用边界

- **本地数据不上传开发者**：项目库、文案、素材、提示词正文、评分 JSON 和画布数据都保存在你自己电脑的本地文件夹里，没有远端项目数据库。
- **AI 出片需要联网走生成通道**：在画布或工作台点「生成视频」时，提示词和参考素材会发给豆包生成服务，并按你的豆包用量套餐/对应额度扣点；卡片上的「实扣」来自豆包侧记录。免费提示词撰写本身不消耗视频生成点数。
- **默认只写词，不替你乱花钱**：Skill 默认只产出提示词文字、素材清单和分析报告，不自动提交生成。只有你明确要求代提交时，才会先报预估点数 → 等你确认 → 执行 → 如实回报实际消耗。

## 常见问题

<details>
<summary><b>画布提示连不上豆包 / 生成通道未就绪？</b></summary>
画布出片依赖本机的豆包生成通道。Windows 先确认本机豆包客户端已安装并登录；Mac 苹果芯片首次用画布出片时按提示在终端完成官方豆包命令行登录授权（Intel Mac 官方未提供该程序，画布出片暂不可用，提示词、拆解和评分功能不受影响）。也可以检查画布「详情与进度 / 模型」里选择的通道状态。
</details>

<details>
<summary><b>Windows 打开后白屏或窗口起不来？</b></summary>
通常是系统 WebView2 运行库异常。工作台会自动回退用 Edge 窗口打开；也可以用仓库里的 <code>python tools/部署.py check</code> 检查环境（桌面版自带环境一般无需手动跑）。
</details>

<details>
<summary><b>提示「项目库未配置」？</b></summary>
项目库就是存放所有项目文件夹的根目录。在界面左栏「项目库」处选一个本地目录即可，它只保存在你本机配置里，不会提交到仓库。
</details>

<details>
<summary><b>大视频文件会不会被提交进 Git？</b></summary>
不会。你的真实项目库放在自己选的本地目录，仓库的 <code>samples/</code> 只放公开演示样例；<code>references/*.local.md</code> 属于本机私有配置，已被 gitignore。
</details>

## 仓库结构

```text
SKILL.md              技能主文件（Agent 读这一份就能干活）
references/           规则库：六大方向写法、模板骨架、平台限额、拆解手册、替换手册
samples/              公开演示样例项目与评分记录
tools/                素材识别、成片拆解、提示词体检、评分与项目工具
npm/                  Skill 的 npm 分发包
docs/                 部署说明与 README 视觉素材
CHANGELOG.md          完整更新日志
```

## 许可

本项目基于 [MIT License](./LICENSE) 开源。

国内 Gitee 镜像：[gitee.com/HeronBo/HeronBo-AIGC-Prompt](https://gitee.com/HeronBo/HeronBo-AIGC-Prompt)
