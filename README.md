**English** | [简体中文](README_CN.md)
# ComfyUI-PromptHistory User & Deployment Guide (v1.18.5)

**ComfyUI-PromptHistory** automatically records every ComfyUI run's random seeds, prompts (including runtime/merged text), explanatory notes, node parameters, outputs (images / GIFs / videos / audio), and full workflow JSON. Everything persists across ComfyUI restarts—searchable, comparable, and restorable with one click.

---

## Part 1: Quick Start

### 1. 3-Step Installation / Update
**No extra system software installation is required.** Images, GIFs, search, diffing, and workflow restoration work out of the box.

1. **Install or extract into `custom_nodes/`**:
   - **Via ComfyUI-Manager**: Automatically reads the bundled `requirements.txt` and installs `imageio-ffmpeg` (includes a static FFmpeg binary—no system `PATH` setup needed).
   - **Manual extraction** (ensure a **single-layer** `ComfyUI-PromptHistory/` folder, never double-nested):
     - **Archive tool (7-Zip / Bandizip / WinRAR)**: Place the zip inside `custom_nodes/`, choose **"Extract Here"**, and overwrite existing files if prompted.
     - **Drag & drop**: Open the zip, drag the inner `ComfyUI-PromptHistory` folder into `custom_nodes/`, and choose **"Replace files in destination"**.
   - **Without ComfyUI-Manager**: ComfyUI does **not** enforce or fail on `requirements.txt` when loading a plugin. If your environment already has system `ffmpeg`, `imageio-ffmpeg`, `PyAV (av)`, or `OpenCV (cv2)`, video first-frame thumbnails work automatically. Even if none are present, the plugin still loads normally—images, GIFs, search, restore, and click-to-play video all keep working.
2. **Restart ComfyUI** (confirm `[ComfyUI-PromptHistory v1.18.5] Enabled.` appears in the console).
3. **Hard-refresh your browser (`Ctrl + F5`)** (required after updating to avoid stale cached scripts or placeholders).

### 2. Everyday Usage
- **Open the panel**: Click the floating blue **`🕒 History`** button at the bottom-right, or press the hotkey (default **`Alt + H`**).
- **Switch language**: The **`Language`** dropdown in the top-right supports **简体中文 / 繁體中文 / English / 日本語 / 한국어 / Español**. All buttons and labels update immediately.
- **Search & filter**:
  - Search by workflow name, node name, prompt, parameter value, or output filename (with match highlighting).
  - Filter by **status**, **workflow**, **date/time range** (built-in dark-theme 6-language calendar popup with zero mixed-locale placeholders), and **`☆ Favorites`**.
- **List thumbnail selection rule (middle of the filter bar, takes effect immediately)**:
  - **`Thumbnail: Latest Video First (default)`**: Uses the first frame of the last formal video output when present; otherwise falls back to the last image/GIF.
  - **`Thumbnail: Last Output (for video end-frame)`**: Strictly uses the last output; if it lands on an image while the run also has a video, a **`▶ Play Video`** button appears below.
  - **`Thumbnail: First Output (as needed)`**: Strictly uses the first output; also shows **`▶ Play Video`** if the run contains video.
  - The right-hand **Outputs** section always displays **all** outputs from the run.
- **Original images, lazy video playback & copy**:
  - **View full-res**: Click any list thumbnail or detail preview image to open the full-resolution lightbox.
  - **Play video**: Videos render as lightweight first-frame thumbnails (no preloading) and are only mounted in a `<video>` player inside the lightbox **when clicked**.
  - **Resolution readout**: Every image, GIF, and video thumbnail displays the source file's real resolution below it (e.g., `15.86 MP · 5632 × 2816`).
  - **Copy Image**: Copies the full **`/view` original** (not the thumbnail) as PNG so you can press **`Ctrl + V`** directly onto an image node on the canvas.
- **Rename, favorite, compare & restore**:
  - **Workflow rename**: Saving/renaming a workflow in ComfyUI automatically syncs history records by `workflow_id`. You can also click **`✎ Rename`** inside the detail pane (single run or batch update by name).
  - **Favorites**: Star runs to protect them from automatic or manual cleanup by default.
  - **Diff compare**: Click **`⚖ Add to Compare`** on two runs, then click **`⚖ Compare (2/2)`** at the top to view side-by-side differences (with a **"Diffs only"** toggle).
  - **Restore workflow**: Check **`Pin seeds (Fixed) on restore`** and click **`Restore Workflow to Canvas`** to refill the executed seeds and lock them to `fixed`.
  - **Export**: Export a pure workflow JSON (draggable onto the canvas), the full run record JSON, or copy the API JSON.

### 3. FAQ
1. **Does it fail to load if I don't use ComfyUI-Manager?**
   No. ComfyUI ignores `requirements.txt` during manual loading. If you already have system `ffmpeg`, `imageio-ffmpeg`, `PyAV (av)`, or `OpenCV (cv2)`, video thumbnails work automatically. If you have none of them, the plugin still works normally; optionally run `pip install -r requirements.txt` (or install FFmpeg) when you want video thumbnails.
2. **Getting `FileNotFoundError: ...ComfyUI-PromptHistory\__init__.py` or `IMPORT FAILED`?**
   Check for double-nested folders (`ComfyUI-PromptHistory/ComfyUI-PromptHistory/`). Make sure `__init__.py` sits directly inside `custom_nodes/ComfyUI-PromptHistory/`.
3. **Video thumbnail shows a gray filename placeholder instead of frame 1?**
   Verify the source video still exists in the output directory and press **`Ctrl + F5`**. If it still shows a placeholder, no video decoder was detected—see Section 5 below.
4. **Seeing `404 (Not Found)` in the browser console with `type=temp`?**
   Those are ComfyUI temporary previews cleared on restart or overwritten by new runs; formal `output` files are unaffected.
5. **`Copy Image` fails or says unsupported?**
   Browsers only allow image clipboard writes on `http://127.0.0.1:8188`, `localhost`, or `https://`—avoid plain HTTP via a public IP.
6. **Does opening the panel load every image at once?**
   No. The list is paginated with `loading="lazy"`, and only the single selected run loads in the detail pane. Previously generated thumbnails are cached both on disk and in the browser.
7. **What should I send when sharing this plugin?**
   Only share **`ComfyUI-PromptHistory.zip`** and this guide. The zip excludes your database, `thumbnails/`, and `config.json`.

---

## Part 2: Advanced Settings & Technical Notes

### 4. `⚙ Settings` Drawer
Click **`⚙ Settings`** at the top to expand the unified settings drawer:

- **Storage Path**: Type a path directly or click **`📁 Browse…`** to open the built-in cross-platform folder picker (supports browsing subfolders, jumping to drives/roots/Colab/AutoDL quick paths, and creating new folders without `tkinter`). Optionally check **`Migrate existing records`** to hot-switch (syncs SQLite DB, `records/`, and `thumbnails/`).
- **Cleanup**: Independent toggles for **auto-cleaning records older than N days on startup** and **auto-cleaning failed/interrupted records on startup** (both off by default), plus **Protect favorited records** (on by default). Manual cleanup buttons are also available.
- **Thumbnail Size (WebP quality 82)**:
  | Preset | List Cache W / Box | Detail Cache W (box fixed `320×220`) | Est. Size / Pair | Est. per 1,000 Images |
  | --- | --- | --- | --- | --- |
  | **Lite** | `160px` / `88×66` | `480px` | 15–38 KB | 15–38 MB |
  | **Default** | `256px` / `96×72` | `640px` | 26–65 KB | 26–65 MB |
  | **Sharp** | `384px` / `128×96` | `768px` | 40–100 KB | 40–100 MB |
  - Custom values supported (list width `64–1024`, detail width `128–1600`, display box `48–240` × `48–200`). Changing sizes never deletes history records; new thumbnails regenerate on demand.
- **General**:
  - **Pin seeds (Fixed) by default on restore**
  - **Open Hotkey**: Click the input and press any combo (e.g., `Alt+H`, `Ctrl+Shift+H`, `F9`) to record and apply immediately.
  - **`↺ Reset All Settings`**: Resets cleanup rules, thumbnail sizes, hotkey, language, and default seed-pinning. **Does not change the storage path or delete records** (use the separate Reset button in Storage Path if needed).

### 5. Video Decoder Backends & Optional FFmpeg Setup
The plugin detects video decoders in the following order:
`system ffmpeg / ffprobe` → `imageio-ffmpeg` → `PyAV (av)` → `OpenCV (cv2)`.
If all are missing, video thumbnails gracefully fall back to a placeholder card while click-to-play still works.

The plugin includes **`requirements.txt`** (`imageio-ffmpeg>=0.4.9` only; Pillow is already bundled with ComfyUI):
- **ComfyUI-Manager users**: `imageio-ffmpeg` is installed automatically with a static FFmpeg binary.
- **Manual-install users**: No command is needed if any of the 4 backends above is already available. Otherwise, choose one:
  - **Recommended (no system setup)**: Run `pip install -r requirements.txt` inside ComfyUI's Python environment.
  - **Install system FFmpeg** (the plugin exports PNG first and converts to WebP via Pillow, so `libwebp` in FFmpeg is not required):
    - **Windows**: `winget install Gyan.FFmpeg` (if `winget` is missing on older/LTSC Windows 10, update **App Installer** from the Microsoft Store or add a portable FFmpeg `bin` folder to `Path`)
    - **Linux**: `sudo apt-get update && sudo apt-get install -y ffmpeg`
    - **macOS**: `brew install ffmpeg`

Verify with `ffmpeg -version` and `ffprobe -version` in a new terminal, then restart ComfyUI.

### 6. Google Colab & Cloud GPU Deployment
The backend uses Python's standard library and the frontend uses relative paths (`/prompt_history/...`, `/view?...`), working seamlessly behind Colab proxies, `cloudflared`, AutoDL, RunPod, etc.

Because cloud instance disks are ephemeral, set the storage environment variable **before** starting ComfyUI:
```python
# Google Colab example (before launching ComfyUI)
import os
os.environ["COMFYUI_PROMPT_HISTORY_DIR"] = "/content/drive/MyDrive/ComfyUI/prompt_history"
```
```bash
# AutoDL / Linux cloud example
export COMFYUI_PROMPT_HISTORY_DIR="/root/autodl-tmp/prompt_history"
```
*(You can also change the directory directly in **`⚙ Settings → Storage Path`**.)*

**Path resolution precedence** (highest to lowest):
1. `COMFYUI_PROMPT_HISTORY_DB` (full `.db` file path)
2. `COMFYUI_PROMPT_HISTORY_DIR` (directory path)
3. `data_dir` in the plugin's `config.json`
4. Default ComfyUI user directory: `user/default/prompt_history/prompt_history.db`
5. Fallback: `<plugin_dir>/data/prompt_history.db`

### 7. Directory Layout & Sync Behavior
```text
ComfyUI/
├── custom_nodes/ComfyUI-PromptHistory/   # Plugin code (overwrite on update)
│   ├── __init__.py / history_store.py / parser.py / requirements.txt
│   └── web/ (history_panel.js / history_panel.css / i18n.js)
└── user/default/prompt_history/          # Default data directory (preserved across updates)
    ├── prompt_history.db                 # SQLite WAL database
    ├── records/                          # Per-run JSON snapshots (seeds → prompts → notes → outputs/nodes)
    └── thumbnails/                       # Thumbnail cache (<prompt_id>_<12-hex-hash>.webp)
```
- Deleting a run, running age/failed cleanup, or clearing all history precisely deletes the matching JSON snapshot and all cached thumbnail sizes (strict regex matching prevents prefix collisions).
- Switching storage paths with migration checked copies both `records/` and `thumbnails/`.
- Compatibility: Python `3.10–3.13+`, Windows / Linux / macOS, ComfyUI classic & modern 1.x frontends.
## License

Copyright (C) 2026 Peace286

This project is licensed under the GNU General Public License v3.0 — see the [LICENSE](LICENSE) file for details.
