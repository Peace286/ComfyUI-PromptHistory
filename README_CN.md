[English](README.md) | **简体中文**
# ComfyUI-PromptHistory 使用与部署说明（v1.18.0）

**ComfyUI-PromptHistory** 会自动记录每次 ComfyUI 运行的随机种子、提示词（含运行时拼接/增强文本）、说明备注、节点参数、输出结果（图片 / GIF / 视频 / 音频）和完整工作流 JSON。重启 ComfyUI 后依然完整保留、可检索、可对比、可一键恢复。

---

## 第一部分：快速上手（普通用户看这里就够了）

### 1. 三步安装 / 更新
**不需要手动安装任何外部软件**，常规图片、GIF、历史查询与工作流恢复功能开箱即用。

1. **安装或解压到 `custom_nodes` 目录**：
   - **通过 ComfyUI-Manager 安装**：会自动读取插件自带的 `requirements.txt` 安装 `imageio-ffmpeg`（内含静态 FFmpeg，无需手动配置系统 `PATH`）。
   - **手动解压安装**（确保只有**一层** `ComfyUI-PromptHistory/` 文件夹，不要套双层）：
     - **用解压软件（7-Zip / Bandizip / WinRAR）**：把 zip 放在 `custom_nodes/` 内，右键选 **「解压到当前文件夹（Extract Here）」**，提示同名文件时选 **「全部替换 / 覆盖」**。
     - **直接拖拽**：双击打开 zip，把里面的 `ComfyUI-PromptHistory` 文件夹拖进 `custom_nodes/` 空白处，选 **「替换目标中的文件」**。
   - **没有安装 ComfyUI-Manager 也能正常使用**：ComfyUI 加载插件时不会强制检查 `requirements.txt`。只要本地已有系统 `ffmpeg`、`imageio-ffmpeg`、`PyAV (av)` 或 `OpenCV (cv2)` 中的任意一个，视频首帧缩略图就会自动生效；即使全部没有，插件依然能正常启动，图片、GIF 和点击播放源视频均不受影响。
2. **重启 ComfyUI**（控制台看到 `[ComfyUI-PromptHistory v1.18.0] Enabled.` 即加载成功）。
3. **打开浏览器按 `Ctrl + F5` 强制刷新页面**（升级用户必做，避免缓存旧脚本或占位图）。

### 2. 日常使用指南
- **打开面板**：点击右下角蓝色按钮 **「🕒 历史记录」**，或按快捷键（默认 **`Alt + H`**）。
- **切换语言**：右上角 **`Language`** 下拉框支持 **简体中文 / 繁體中文 / English / 日本語 / 한국어 / Español**，切换后全部按钮与提示实时生效。
- **搜索与筛选**：
  - 搜索框支持搜工作流名、节点名、提示词、参数值或输出文件名，匹配词会高亮。
  - 支持按 **状态**、**工作流**、**时间范围**（内置深色 6 语言日历弹窗，告别浏览器中英混杂的 `yyyy/mm/日`）和 **`☆ 仅看收藏`** 筛选。
- **列表缩略图选图策略（筛选栏中间，切换即生效）**：
  - **`缩略图：优先最后视频（默认）`**：有视频时显示最后一条正式视频首帧（二采成片）；无视频时显示最后一张图片/GIF。
  - **`缩略图：最后输出（获取视频尾帧常用）`**：严格取最后一个输出；若选到图片但记录里还有视频，下方会自动出现 **`▶ 播视频`** 按钮。
  - **`缩略图：第一个输出（按需使用）`**：严格取第一个输出；若选到图片但记录里还有视频，同样附带 **`▶ 播视频`** 按钮。
  - 右侧详情的 **「输出结果」** 始终展示该条记录的**全部**输出。
- **看原图 / 播视频 / 复制原图**：
  - **看原图**：点左侧列表缩略图或右侧详情预览图，灯箱直接加载原分辨率大图。
  - **播视频**：平时只显示轻量首帧缩略图（不预加载视频）；**点击后**才在灯箱内加载并播放源视频。
  - **分辨率显示**：每张图片 / GIF / 视频缩略图下方均显示源文件真实分辨率（如 `15.86 MP · 5632 × 2816`）。
  - **复制图片**：点 **「复制图片」** 复制的是 **`/view` 原图**（非缩略图），然后选中画布上的图像节点按 **`Ctrl + V`** 即可粘贴。
- **改名、收藏、对比与恢复**：
  - **工作流改名**：在 ComfyUI 里保存/重命名工作流会自动按 `workflow_id` 同步历史记录；也可在详情页点 **「✎ 重命名」**（支持仅改当前条或批量改所有同名记录）。
  - **收藏**：点星标收藏，默认在自动/手动清理时受到保护。
  - **参数对比**：在两条记录上点 **「⚖ 加入对比」**，顶部点 **「⚖ 对比 (2/2)」** 可并排查看差异（支持「仅显示差异」）。
  - **恢复工作流**：勾选 **「恢复时固定种子 (Fixed)」** 后点 **「恢复工作流到画布」**，自动回填当时实际执行的种子并锁定为 `fixed`。
  - **导出**：支持单独导出可拖回画布的纯工作流 JSON、完整记录 JSON 或复制 API JSON。

### 3. 常见问题（FAQ）
1. **没有安装 ComfyUI-Manager，直接解压导入会报错吗？**
   不会。ComfyUI 加载插件时不会检查 `requirements.txt`；本地只要有系统 `ffmpeg`、`imageio-ffmpeg`、`PyAV (av)` 或 `OpenCV (cv2)` 任意一种即可正常生成视频首帧缩略图。如果全部都没有，也可以正常使用，只需在有需要时手动执行 `pip install -r requirements.txt`（或安装 FFmpeg）。
2. **提示 `FileNotFoundError: ...ComfyUI-PromptHistory\__init__.py` 或 `IMPORT FAILED`？**
   检查是否解压成了双层 `ComfyUI-PromptHistory\ComfyUI-PromptHistory\`；确保 `__init__.py` 直接位于 `custom_nodes\ComfyUI-PromptHistory\` 下。
3. **视频缩略图显示灰底文件名占位图，不是视频首帧？**
   先确认源视频仍在输出目录里，然后按 **`Ctrl + F5`** 强制刷新浏览器；如果仍为占位图，说明本地缺少视频解码器，按下方「视频解码依赖与 FFmpeg」处理即可。
4. **控制台出现 `404 (Not Found)` 且链接包含 `type=temp`？**
   那是 ComfyUI 的临时预览文件，重启或被新任务覆盖后系统会自动清掉，正式 `output` 文件不受影响。
5. **「复制图片」提示不支持或失败？**
   浏览器只允许在 `http://127.0.0.1:8188`、`localhost` 或 `https://` 下写入图片剪贴板；不要用非 HTTPS 的公网 IP 直接访问。
6. **每次打开历史记录会把所有图片都加载一遍吗？**
   不会。左侧按分页加载且开启 `loading="lazy"`；右侧每次只加载当前选中的那 1 条详情。看过的缩略图有磁盘与浏览器双缓存。
7. **分享给别人时要打包什么？**
   只需发送 **`ComfyUI-PromptHistory.zip`** 和本说明文档。压缩包内不含你的历史记录、`thumbnails/` 和 `config.json`，不会泄露个人数据。

---

## 第二部分：进阶设置与技术说明（按需查阅）

### 4. 「⚙ 设置」面板详解
点击顶部 **`⚙ 设置`** 可展开统一设置抽屉：

- **存储路径**：支持直接输入路径，或点击 **`📁 浏览…`** 打开跨平台内置文件夹选择器（支持浏览子目录、切换盘符/根目录、Colab/AutoDL 快捷跳转和 **`+ 新建`** 文件夹，不依赖 `tkinter`）；勾选 **「迁移现有记录」** 可热切换（自动同步数据库、`records/` 快照和 `thumbnails/` 缩略图）。
- **清理策略**：支持独立开关 **启动时自动清理超过 N 天的记录**、**启动时自动清理失败/中断记录**（均默认关闭，开启后每次启动 ComfyUI 自动执行一次），以及 **保护已收藏记录不被清理**（默认开启）。也支持随时手动触发。
- **缩略图尺寸（WebP 质量 82）**：
  | 档位 | 列表缓存宽 / 显示框 | 详情缓存宽（框固定 `320×220`） | 约计单张体积（列表 + 详情） | 1,000 张图约计缓存 |
  | --- | --- | --- | --- | --- |
  | **省流** | `160px` / `88×66` | `480px` | 15–38 KB | 15–38 MB |
  | **默认** | `256px` / `96×72` | `640px` | 26–65 KB | 26–65 MB |
  | **清晰** | `384px` / `128×96` | `768px` | 40–100 KB | 40–100 MB |
  - 支持自定义数值（列表宽 `64–1024`、详情宽 `128–1600`、显示框宽 `48–240`、高 `48–200`）。修改尺寸不影响历史记录数据，新尺寸按需自动生成。
- **通用选项**：
  - **恢复工作流时默认固定种子 (Fixed)**
  - **打开快捷键**：点击输入框后直接按下新组合键（如 `Alt+H`、`Ctrl+Shift+H`、`F9`）即可录制并实时生效。
  - **↺ 一键恢复默认设置**：重置清理策略、缩略图尺寸、快捷键、语言和默认固定种子选项；为防止误以为记录丢失，**不会修改存储路径，也不会删除历史记录**（如需重置路径请在「存储路径」栏单独点「恢复默认」）。

### 5. 视频解码依赖与可选 FFmpeg 安装
插件不强依赖 FFmpeg，会自动按以下顺序检测视频解码后端：
`系统 ffmpeg / ffprobe` → `imageio-ffmpeg` → `PyAV (av)` → `OpenCV (cv2)`。
若全部缺失，视频会平滑退回占位卡片，点击后仍可正常播放源视频。

插件根目录已内置 **`requirements.txt`**（仅包含 `imageio-ffmpeg>=0.4.9`，Pillow 由 ComfyUI 自带）：
- **ComfyUI-Manager 用户**：安装插件时会自动装好 `imageio-ffmpeg`，内含静态 FFmpeg，无需额外操作。
- **手动解压用户**：若本地已有上述 4 种解码后端之一，**无需运行任何命令**；若均没有且希望显示视频首帧，可二选一：
  - **推荐（免系统配置）**：在 ComfyUI 的 Python 环境中运行 `pip install -r requirements.txt`（即安装 `imageio-ffmpeg`）。
  - **安装系统 FFmpeg**（插件先导 PNG 再由 Pillow 转 WebP，不依赖 `libwebp`）：
    - **Windows**：`winget install Gyan.FFmpeg`（精简版或旧版 Win10 若无 `winget`，可先在 Microsoft Store 更新「应用安装程序 / App Installer」，或下载绿色版并将 `bin` 目录加入系统 `Path`）
    - **Linux**：`sudo apt-get update && sudo apt-get install -y ffmpeg`
    - **macOS**：`brew install ffmpeg`

新开终端运行 `ffmpeg -version` 与 `ffprobe -version`，能看到版本号即配置成功，重启 ComfyUI 生效。

### 6. Google Colab 与其他云主机部署
后端纯标准库实现，前端全部使用相对路径（`/prompt_history/...`、`/view?...`），兼容 Colab 代理、`cloudflared`、AutoDL、RunPod、仙宫云等环境。

云端实例销毁后本地盘会清空，请在启动 ComfyUI **之前**设置环境变量将历史数据指向持久化盘：
```python
# Google Colab 示例（放入启动 ComfyUI 的 Cell）
import os
os.environ["COMFYUI_PROMPT_HISTORY_DIR"] = "/content/drive/MyDrive/ComfyUI/prompt_history"
```
```bash
# AutoDL / Linux 云主机示例
export COMFYUI_PROMPT_HISTORY_DIR="/root/autodl-tmp/prompt_history"
```
*(也可在面板 **「⚙ 设置 → 存储路径」** 中直接修改。)*

**路径解析优先级**（从高到低）：
1. `COMFYUI_PROMPT_HISTORY_DB`（完整 `.db` 文件路径）
2. `COMFYUI_PROMPT_HISTORY_DIR`（目录路径）
3. 插件目录 `config.json` 中的 `data_dir`
4. ComfyUI 默认用户目录：`user/default/prompt_history/prompt_history.db`
5. 兜底路径：插件目录 `data/prompt_history.db`

### 7. 目录结构与同步机制
```text
ComfyUI/
├── custom_nodes/ComfyUI-PromptHistory/   # 插件代码目录（更新只覆盖这里）
│   ├── __init__.py / history_store.py / parser.py / requirements.txt
│   └── web/ (history_panel.js / history_panel.css / i18n.js)
└── user/default/prompt_history/          # 默认数据目录（删旧插件不会丢）
    ├── prompt_history.db                 # SQLite WAL 数据库
    ├── records/                          # 独立 JSON 快照（种子 → 提示词 → 说明 → 输出/节点）
    └── thumbnails/                       # 缩略图缓存（<prompt_id>_<12位哈希>.webp）
```
- 单条删除、按时间/失败清理、清空历史时，对应 JSON 快照与所有尺寸的缩略图缓存会**精确同步删除**（正则严格匹配防前缀误删）。
- 切换存储路径并勾选迁移时，`records/` 与 `thumbnails/` 会一并复制。
- 兼容范围：Python `3.10–3.13+`，Windows / Linux / macOS，ComfyUI 经典与现代 1.x 前端。
## License

Copyright (C) 2026 Peace286

This project is licensed under the GNU General Public License v3.0 — see the [LICENSE](LICENSE) file for details.
