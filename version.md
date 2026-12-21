# ComfyUI-PromptHistory v1.18.5

自动记录每次 ComfyUI 工作流运行时的**工作流名称、提示词、所有节点参数、运行状态、耗时、输出结果以及完整工作流 JSON**。

同时采用 **SQLite（WAL 模式）+ 单条 JSON 快照文件** 双重持久化，重启 ComfyUI 后依旧可查看、搜索、导出和一键恢复工作流。

## 文件命名规则

每次运行会在数据库同级的 `records/` 目录下自动生成一条独立的 JSON 历史文件，命名前缀包含**工作流名称**和**主节点名称**：

```text
<工作流名>_<主节点名>_<YYYYMMDD_HHMMSS>_<前8位prompt_id>.json
```

示例：
```text
qwen21_ImageEdit_TextEncodeQwenImageEdit_20261220_102831_a1b2c3d4.json
低配2采_正向提示词节点_20261220_103012_f9e8d7c6.json
```

- 在面板中点击 **「导出此条 JSON」** 时，下载文件名也会保持完全一致的前缀。
- 删除单条记录或清空历史时，会自动同步清理对应的 `records/*.json` 文件。
- 已有旧版 `prompt_history.db` 的用户升级后会自动无损迁移表结构，无需删库。

## 安装方法

1. 将 `ComfyUI-PromptHistory` 文件夹解压覆盖到 `ComfyUI/custom_nodes/` 目录。
2. 重启 ComfyUI。
3. 浏览器界面右下角点击 **「🕒 历史记录」**（或按 `Alt + H`）即可打开面板。

## 数据存储与 Colab / Google Drive 持久化

默认数据库路径优先级：
1. 环境变量 `COMFYUI_PROMPT_HISTORY_DB`（指定完整 `.db` 文件路径）
2. 环境变量 `COMFYUI_PROMPT_HISTORY_DIR`（指定目录，自动生成 `prompt_history.db` 和 `records/` 子目录）
3. ComfyUI 的 `user/default/prompt_history/prompt_history.db`
4. 插件目录下 `data/prompt_history.db`

Colab + Google Drive 推荐在单元格 4 顶部加上：

```python
import os
os.environ["COMFYUI_PROMPT_HISTORY_DIR"] = "/content/drive/MyDrive/ComfyUI_Colab/prompt_history"
```

## 后端 API 接口

- `GET /prompt_history/list?q=&status=all&limit=50&offset=0`
- `GET /prompt_history/detail/{id_or_prompt_id}`
- `GET /prompt_history/export_workflow/{id_or_prompt_id}`（导出纯 ComfyUI 工作流 JSON，可直接拖入画布）
- `GET /prompt_history/export_one/{id_or_prompt_id}`
- `GET /prompt_history/export?limit=1000`
- `DELETE /prompt_history/delete/{id_or_prompt_id}`
- `POST /prompt_history/clear`
- `GET /prompt_history/workflows`（获取工作流列表及计数）
- `GET/POST /prompt_history/settings`（读取/修改数据存放目录，支持迁移现有记录与热切换）

### v1.17.5 更新
- 新增后端缩略图缓存（`thumbnails/<prompt_id>_<hash>.webp`）：左侧列表默认加载 256px WebP 缩略图，右侧详情卡片默认加载 640px 预览图，点击灯箱加载原始分辨率；GIF 保持原图直出以保留动画。
- 缩略图与历史记录全生命周期同步：单条删除、按时间/失败清理、清空历史、切换存储目录迁移（`copy_to`）均同步处理 `thumbnails/` 目录。

### v1.17.5 更新
- 新增工作流名称同步：按 ComfyUI 工作流唯一 `id`（`workflow_id`）绑定历史记录，在 ComfyUI 中保存/重命名后自动同步更新历史记录的 `workflow_name`、`search_text` 与 JSON 快照。
- 详情页新增「✎ 重命名」入口，支持仅改当前条或批量同步所有同名记录（适合整理旧记录或外部改名文件）。

### v1.17.5 更新
- 在 `⚙ 设置` 中新增 **「缩略图尺寸」** 设置：支持自定义左侧列表缓存宽度（64–1024px）、右侧详情预览缓存宽度（128–1600px）以及左侧显示框宽高（48–240px / 48–200px），并提供「省流 / 默认 / 清晰」三档一键预设，保存后即时刷新并持久化至 `config.json`。

### v1.17.5 更新
- **视频缩略图按需播放**：数据库与缓存目录仅保存轻量 `.webp` 视频首帧缩略图（若系统无 `ffmpeg` 则返回轻量 SVG 占位卡片，绝不预加载视频）；左侧列表与右侧详情均显示 `▶` 播放角标，**只有点击后才在灯箱内加载并播放源视频**。
- **Language 标签**：顶部语言下拉框旁新增 `Language` 文字提示。
- **自定义打开快捷键**：`⚙ 设置` → 通用选项中支持按键录制自定义快捷键（默认 `Alt+H`）。
- **一键恢复默认设置**：`⚙ 设置` 中新增按钮一键重置清理规则、缩略图尺寸、快捷键、语言和默认固定种子选项（保留存储路径与历史记录）。

### v1.17.5 更新
- **二次采样缩略图优先级**：左侧列表缩略图优先选择正式输出（`output`）且取最后一项（通常为二采最终结果）；右侧详情依旧保留全部一采与二采输出。
- **复制图片按钮**：左侧列表和右侧详情图片卡片均新增 **「复制图片」** 按钮（自动转 PNG 写入系统剪贴板），可直接选中工作流中的图像节点按 `Ctrl+V` 粘贴。
- **源分辨率显示**：新增 `GET /prompt_history/media_meta`（图片仅读文件头，视频用 `ffprobe`/`ffmpeg` 读取），在缩略图下方显示 `15.86 MP · 5632 × 2816` 格式的源分辨率。

### v1.17.5 更新
- **缩略图预设微调**：「省流」显示框放宽至 `88×66`（缓存仍为 `160/480`），避免分辨率文字挤成两行；「清晰」详情缓存由 `960` 调整为 `768`，减少冗余像素。
- **全局列表选图规则**：在「缩略图尺寸」旁新增 `选图规则` 下拉选项（`最后输出` / `第一个输出` / `优先视频，其次最后图片`），保存后即时对所有历史记录生效。

### v1.17.5 更新
- 默认选图规则调整为 **`优先最后视频`**（有视频时优先展示最后一条正式视频，无视频时展示最后一张图片/GIF）。
- 即使手动切换到 `最后输出` / `第一个输出` 导致左侧封面显示为图片，只要该条记录包含视频输出，缩略图下方也会自动出现 **`▶ 播视频`** 快捷按钮，点击即可直接播放源视频。

### v1.17.5 更新
- 精简列表缩略图选图策略：移除 `缩略图：最后输出`，仅保留 **`缩略图：优先最后视频`**（默认）与 **`缩略图：第一个输出`**；旧配置中的 `last` 会自动回落到 `优先最后视频`。

### v1.17.5 更新
- 恢复并标注三档列表缩略图选图策略：`优先最后视频（默认）`、`最后输出（获取视频尾帧常用）`、`第一个输出（按需使用）`。
- 补齐全部 6 种语言（简体中文 / 繁體中文 / English / 日本語 / 한국어 / Español）的选图策略及设置抽屉核心标签，切换语言实时更新。

### v1.17.5 更新
- 修复视频缩略图仅显示黑白占位图的问题：改为精确截取**视频第 1 帧**，并升级为 **`ffmpeg / imageio-ffmpeg`（输出 PNG 再由 Pillow 转 WebP，避免缺 `libwebp` 编码器失败）→ `PyAV (av)` → `OpenCV (cv2)`** 三重回退链路。
- 去掉 SVG 兜底卡片里重复的播放圆圈（统一由前端叠加单个 `▶` 图标）。

### v1.18.0 更新
- 新增跨平台可视化文件夹选择器：在 `⚙ 设置 → 存储路径` 输入框旁新增 **`📁 浏览…`** 按钮，支持浏览子目录、`↑ 上一级`、`⊞ 根目录/盘符`（Windows 自动列出盘符，Linux/macOS/Colab/AutoDL 提供快捷跳转）、直接 **`+ 新建`** 文件夹并回填路径。
- 后端新增 `GET /prompt_history/list_dirs` 与 `POST /prompt_history/mkdir` 接口（零外部依赖，不依赖 `tkinter`，兼容无图形界面的云主机与 Colab）。
- 同步补齐全部 6 种语言翻译键（共 141 个键），移除存储目录输入框的个人示例路径占位符。

### v1.18.1 更新
- 修复文件夹选择器在后端未重启（缺少新接口 `GET /prompt_history/list_dirs`）或返回空响应时仅显示 `Unexpected end of JSON input` 的问题：前端改为安全解析响应文本并在 HTTP 404/405/空响应时明确提示重启 ComfyUI。
- 加固后端 `GET /prompt_history/list_dirs`：统一使用 `request.rel_url.query`，补全外层 `try/except` 兜底保证始终返回有效 JSON，并对 Windows 盘符探测和路径检查增加 `OSError` 防护。
- 修复目录加载出错时下方仍重复显示“此目录为空”的 UI 提示问题；`_setup()` 异常改为打印堆栈日志以便排查路由注册失败。

### v1.18.2 更新
- 升级可视化文件夹选择器为**多级可展开树形目录浏览器**：按缩进层级展示盘符与多级子目录，点击 `▸`/`▾`（或双击行）懒加载展开/收起下级目录，单击选中高亮并同步顶部路径栏。
- 打开弹窗、点击快捷路径或按回车跳转时，自动展开目标路径的完整祖先目录链并滚动定位到当前选中项。
- 新建文件夹后自动刷新并展开父目录、选中新建目录。

### v1.18.3 更新
- 迁移成功后新增弹窗提醒：显示原历史记录所在目录与所占磁盘空间，提示原记录依旧保留在电脑中、建议确认新路径使用正常后再手动清理，并提供一键复制原路径按钮。
- 后端 `POST /prompt_history/settings` 同步返回 `old_data_dir`、`old_dir_size_bytes` 和 `old_dir_size_human` 字段，补齐全部 6 种语言对应翻译键。

### v1.18.4 更新
- 修复在 A/B 文件夹之间切换迁移且目标目录已包含重复记录（`migrated_count === 0`）时不弹出原目录提醒框的问题：只要勾选了「迁移现有记录」、切换了不同目录且原目录存在文件，就会弹出原目录路径与占用空间提醒（并在无新增条数时显示“已跳过重复条目”说明）。

### v1.18.5 更新
- 迁移完成提醒弹窗中补充“并关闭 ComfyUI 后再手动删除”的安全提示（全部 6 种语言同步更新）。
