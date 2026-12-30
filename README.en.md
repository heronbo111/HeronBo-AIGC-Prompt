<div align="center">

![HeronBo · AI Video Prompt Studio](./assets/banner.png)

# HeronBo · AI Video Prompt Studio

**Turn scripts and raw assets into paste-ready storyboard prompts, then wire image, voice reference and video cards on a local canvas to generate the clip.**

<p>
  <a href="https://github.com/heronbo111/HeronBo-AIGC-Prompt/releases/latest"><img src="https://img.shields.io/badge/Version-v0.8.4-2563eb?style=flat-square" alt="Version v0.8.4"></a>
  <img src="https://img.shields.io/badge/Platform-Windows%2010%2F11%20%7C%20macOS-111827?style=flat-square" alt="Platform Windows 10/11 | macOS">
  <img src="https://img.shields.io/badge/Arch-x64%20%7C%20arm64-4f46e5?style=flat-square" alt="Arch x64 | arm64">
  <a href="./SKILL.md"><img src="https://img.shields.io/badge/Agent%20Skill-heronbo--aigc--prompt-7c5cff?style=flat-square" alt="Agent Skill"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-16a34a?style=flat-square" alt="License MIT"></a>
</p>

[简体中文](./README.md) | **English**

Write prompts · Deconstruct viral clips · Six-dimension review · Canvas reference-to-video · Windows & macOS

</div>

---

**HeronBo** is a local **AI video prompt workflow + desktop studio** you run on your own machine. Give it your script and image / video / audio assets: it picks a production direction first, then a material route and prompt template, and outputs a structured prompt you can paste directly into Jimeng, Seedance and similar platforms. After you get a clip back, you can deconstruct it and score it across six dimensions — scores are folded back into the rule base so the next round is sharper.

Alongside the Agent Skill, it ships a **local desktop workbench** and an **embedded infinite canvas (v2)** so you can manage projects, recognize and file assets, write prompts, generate clips with a reference voice, and score results without leaving one window.

## Download

👉 **[Go to Releases Latest](https://github.com/heronbo111/HeronBo-AIGC-Prompt/releases/latest)**

| Your machine / purpose | File (click to download) | Notes |
| --- | --- | --- |
| Windows 10 / 11 (64-bit) | [`HeronBo-Workbench-Setup-v0.8.4.exe`](https://github.com/heronbo111/HeronBo-AIGC-Prompt/releases/download/v0.8.4/HeronBo-Workbench-Setup-v0.8.4.exe) | Standard installer — use this for fresh install or manual reinstall |
| Mac with Apple silicon (M1 / M2 / M3 / M4 etc.) | [`HeronBo-Workbench-0.8.4-arm64.dmg`](https://github.com/heronbo111/HeronBo-AIGC-Prompt/releases/download/v0.8.4/HeronBo-Workbench-0.8.4-arm64.dmg) | Open and drag the app into **Applications** |
| Mac with Intel chip | [`HeronBo-Workbench-0.8.4-x64.dmg`](https://github.com/heronbo111/HeronBo-AIGC-Prompt/releases/download/v0.8.4/HeronBo-Workbench-0.8.4-x64.dmg) | Same: drag into **Applications** |
| Windows in-app update package | [`HeronBo-Workbench-Update-v0.8.4.zip`](https://github.com/heronbo111/HeronBo-AIGC-Prompt/releases/download/v0.8.4/HeronBo-Workbench-Update-v0.8.4.zip) | **Used by the in-app updater on Windows** — for manual install download `Setup.exe` instead |
| Checksums | [`SHA256SUMS.txt`](https://github.com/heronbo111/HeronBo-AIGC-Prompt/releases/download/v0.8.4/SHA256SUMS.txt) | Verify download integrity |

> **Check your Mac chip**: Apple menu (top-left) → **About This Mac**. "Chip Apple M…" means `arm64`; "Processor Intel" means `x64`.
>
> Desktop packages bundle Python, Node, ffmpeg and the prompt toolchain. If you only want your AI agent to write prompts without a desktop window, install just the [Agent Skill](#skill-only-install).

## Highlights

- 🧭 **Six production directions**: talking-head commerce / video replication / story narrative / image-to-video / remix / custom, crossed with four material routes (image-to-video, text-to-video, reference-video-to-video, reference replacement). Fixed 11-section prompt skeleton plus an automated prompt linter.
- 🎬 **Clip deconstruction & reproduction**: machine evidence (frame extraction, transcription) plus three reading questions to produce a deconstruction report first; L1–L4 difficulty grading for subject / prop / costume replacement while preserving original motion and framing.
- ⭐ **Six-dimension feedback loop**: lip sync, dialogue, motion following, character consistency, speech pacing, beat sync — plus forbidden-item checks (subtitles, camera drift, AI artifacts), star rating and verdict. Scores are written back to the local project folder and distilled into rules.
- 🖥️ **Local four-column workbench**: project library, asset filing, prompt versions, confirmation prompts and scoring in one native window. Everything lives in plain local folders you can open in File Explorer / Finder.
- 🕸️ **Embedded canvas v2 — wire reference cards to generate**: connect an audio card to a video card with your lines in the prompt, and the output speaks in that reference voice. Uses Doubao usage-package points and produces **official watermark-free** clips. Supports multiple reference thumbnails, version history and non-destructive re-generation.
- 🧾 **Transparent real charge & clear failure reasons (v0.8.4)**: after generation the card footer shows the actual points charged by Doubao (`实扣 xx 点`), with package details in the inspector. Copyright blocks and moderation failures display the concrete reason on the card instead of a vague "generation failed". Invalid wires shake and explain why, reversed wires auto-orient, and selected wires can be deleted.

## Screenshots

### Local four-column workbench: projects, assets, prompt body and six-dimension review in one view

![Local four-column workbench](./assets/studio-workbench.png)

### Canvas v2: image + reference-audio wired to video, with actual charged points shown on the card footer

![Canvas reference-audio generation](./assets/canvas-wire.png)

### Node inspector: prompt text, upstream reference thumbnails, model tier and billing mode

![Canvas node inspector](./assets/canvas-detail.png)

### Concrete failure reasons on the card (copyright / moderation blocks)

![Concrete failure reasons on card](./assets/canvas-fail-reason.png)

## Quick start

### Desktop studio (Windows / macOS)

1. **Install and launch**: run `Setup.exe` on Windows, or drag the app into **Applications** on Mac (see first-launch notes below if macOS blocks it).
2. **Pick a project library once**: choose a local folder to hold all projects (e.g. `D:\WorkbenchProjects` or `~/Documents/HeronBoProjects`). Prompts, materials, clips and review JSON files stay inside it.
3. **Create a project and drop assets**: click **新建项目** and drop scripts, reference images and audio into column 2. Assets are copied into the project's `素材/` folder.
4. **Pick a direction and generate prompts**: choose a production direction (e.g. 口播带货) and click **出提示词**. The result appears in column 3, ready to copy.
5. **Generate & review**: paste into Jimeng / Seedance, or use the built-in Doubao/Jimeng generation buttons or the **画布** (Canvas) tab. Drop the finished clip into column 4, score the six dimensions and click **保存评分** so feedback is folded back into the rules.

> Canvas generation talks to Doubao's generation channel: **Windows** needs a logged-in local Doubao client or configured generation channel. **Apple-silicon Mac packages bundle the official Doubao CLI** — on first canvas generation, follow the prompt to complete login authorization in Terminal. **Intel Macs do not have this official CLI** (official vendor build is unavailable), so AI canvas generation is temporarily unavailable on Intel Mac, while prompt writing, clip deconstruction and scoring work normally.

### Skill only (use inside your AI agent) {#skill-only-install}

Easiest — paste the repo link to your agent:

```text
Install this skill: https://github.com/heronbo111/HeronBo-AIGC-Prompt
```

Or via npm:

```bash
npm i -g heronbo-aigc-prompt

# npm 11+ does not run postinstall by default; allow it once:
npm i -g --allow-scripts=heronbo-aigc-prompt heronbo-aigc-prompt

# Custom skill directory:
HERONBO_SKILL_DIRS="D:/somewhere/skills" npm i -g heronbo-aigc-prompt
```

Or manual install:

```bash
git clone https://github.com/heronbo111/HeronBo-AIGC-Prompt.git
cd HeronBo-AIGC-Prompt
mkdir -p ~/.zcode/skills/heronbo-aigc-prompt
cp -r SKILL.md references samples tools ~/.zcode/skills/heronbo-aigc-prompt/
```

For users in mainland China, a Gitee mirror is available: `https://gitee.com/HeronBo/HeronBo-AIGC-Prompt`.

| Agent | Skill directory (`~` = your home directory) |
| --- | --- |
| ZCode | `~/.zcode/skills/heronbo-aigc-prompt/` |
| Claude Code | `~/.claude/skills/heronbo-aigc-prompt/` |
| Codex CLI | `~/.codex/skills/heronbo-aigc-prompt/` |
| DeepSeek Harness (DSH) | `~/.dsh/skills/heronbo-aigc-prompt/` |
| WorkBuddy / generic agents | `~/.agents/skills/heronbo-aigc-prompt/` |
| Doubao Work (Windows) | `%LOCALAPPDATA%\DoubaoWork\User Data\<profile>\.doubaowork\agent_mode\workspace\.user_skills\heronbo-aigc-prompt\` |

> Doubao Work may have multiple profiles (the active one is not always `Default`); installing into the wrong profile means the skill is not found. Verify runtime dependencies with `python tools/环境检查.py` (use `/` path separators on macOS).

## Installation & first-launch notes

- **Windows**: run `HeronBo-Workbench-Setup-v0.8.4.exe`. If SmartScreen shows a blue warning, click **More info → Run anyway**. Builds are unsigned, so some antivirus tools may flag them; restore from Windows Security → Protection history if needed.
- **macOS (unsigned build — honest note)**: open the `.dmg` and drag the app into **Applications**. **The Mac build is not signed or notarized with a paid Apple Developer certificate.** On first launch, if macOS says the developer cannot be verified:
  - Go to **System Settings → Privacy & Security**, scroll down to the app notice and click **Open Anyway** (仍要打开); or
  - Right-click the app in **Applications** → **Open**, then confirm **Open** in the dialog.
- **Honest note on Mac canvas generation by chip**: Apple-silicon Mac packages (`arm64.dmg`) bundle the **official Doubao CLI** — the first time you generate on canvas, just complete login authorization in Terminal when prompted. Intel Macs (`x64.dmg`) do not get this official CLI from the vendor, so **AI canvas generation is currently unavailable on Intel Mac**, whereas prompt generation, video deconstruction and six-dimension scoring all work normally.
- **Windows vs macOS feature parity**:

| Feature | Windows 10/11 | macOS Apple silicon (arm64) | macOS Intel (x64) |
| --- | :---: | :---: | :---: |
| Prompt writing, asset filing, storyboard preview, project library | ✅ | ✅ | ✅ |
| Canvas reference-wire generation, reference voice, real charged-points badge | ✅ | ✅ (bundled official Doubao CLI; first run requires Terminal login authorization) | ❌ Official CLI unavailable — canvas generation temporarily unavailable |
| Clip deconstruction & six-dimension scoring | ✅ | ✅ | ✅ |
| In-app one-click hot update ("Check for Updates") | ✅ | ❌ Not provided — download the new `.dmg` and overwrite | ❌ Not provided — download the new `.dmg` and overwrite |
| Windows desktop-only extras (always-on-top window, CLI session auto-hiding) | ✅ | ❌ Not provided on Mac | ❌ Not provided on Mac |

## Updates

- **Windows**: click **检查更新 (Check for Updates)** in the top-right corner. The app downloads and applies updates itself. `HeronBo-Workbench-Update-v0.8.4.zip` is for this updater — manual installs should use `Setup.exe` (which can also overwrite-install while keeping your local project library intact).
- **macOS**: there is no in-app hot update on Mac. For a new release, download the matching `.dmg` for your chip and drag the new app into **Applications → Replace**. Your project library, prompts and canvas data live in separate local data folders and are not touched by replacing the app.

## File integrity check (SHA-256)

Each release ships `SHA256SUMS.txt`:

- **Windows**: in the download folder run `certutil -hashfile HeronBo-Workbench-Setup-v0.8.4.exe SHA256` in PowerShell / Terminal, and compare with `SHA256SUMS.txt`.
- **macOS**: in Terminal run `cd ~/Downloads && shasum -a 256 HeronBo-Workbench-0.8.4-arm64.dmg` (or `x64` for Intel Macs) and compare against `SHA256SUMS.txt`.

## Changelog

Full history: [CHANGELOG.md](./CHANGELOG.md). Current skill version is in the `version` field of [SKILL.md](./SKILL.md).

### v0.8.4 highlights

- **Audio reference card → video card generation**: wire an audio card into a video card, write the lines in the prompt, and the video speaks in that reference voice — billed to usage-package points, watermark-free.
- **Real charged points on cards**: the card footer badge shows Doubao's actual deducted points (`实扣 xx 点`), with full package details in the inspector and progress views.
- **Jimeng-style wire validation feedback**: invalid connections (audio → image, cycles) shake and state the reason; reversed wires auto-orient to `image → video`.
- **Concrete failure reasons on cards**: copyright blocks and moderation rejections surface Doubao's actual explanation directly on the card.
- **Fixes**: audio dropped into canvas is now an audio card (no longer misread as an image), selected wires can be deleted normally, and image cards no longer treat connected videos as image references.

## Privacy & boundaries

- **Local files stay local**: your project library, scripts, assets, prompts, score JSON and canvas data are stored in ordinary folders on your own computer, never uploaded to a developer server.
- **Cloud generation when you click generate**: generating video on canvas sends the prompt and reference media to Doubao's generation service and spends your Doubao usage-package / channel quota. Writing prompts and scoring clips alone does not spend video-generation points.
- **No silent spending**: by default the skill only outputs prompt text, asset lists and analysis reports — it never submits generation on its own. If you explicitly ask it to submit, it must quote estimated cost → get your confirmation → run → report actual spend.

## License

Released under the [MIT License](./LICENSE).

Gitee mirror (mainland China): [gitee.com/HeronBo/HeronBo-AIGC-Prompt](https://gitee.com/HeronBo/HeronBo-AIGC-Prompt)
