"""
ComfyUI-PromptHistory
Automatic, restart-persistent recording of prompts, node parameters,
execution status, and workflow JSON for every ComfyUI run.
Saves both SQLite DB and prefixed per-run JSON files:
  records/<workflow_name>_<node_name>_<YYYYMMDD_HHMMSS>_<short_id>.json
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import traceback
from datetime import datetime
from typing import Any
from urllib.parse import quote

from aiohttp import web

import importlib.util as _ilu

def _load_local_module(mod_name: str, filename: str):
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), filename)
    spec = _ilu.spec_from_file_location(mod_name, path)
    if spec is None or spec.loader is None:
        raise ImportError(f"Cannot load {path}")
    mod = _ilu.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod

_ph_parser = _load_local_module("_comfyui_prompt_history_parser", "parser.py")
_ph_store = _load_local_module("_comfyui_prompt_history_store", "history_store.py")

HistoryStore = _ph_store.HistoryStore
extract_outputs = _ph_parser.extract_outputs
extract_runtime_texts = _ph_parser.extract_runtime_texts
extract_prompts_and_params = _ph_parser.extract_prompts_and_params
extract_workflow_name = _ph_parser.extract_workflow_name
sanitize_filename_part = _ph_parser.sanitize_filename_part

__version__ = "1.18.5"

NODE_CLASS_MAPPINGS: dict[str, Any] = {}
NODE_DISPLAY_NAME_MAPPINGS: dict[str, str] = {}
WEB_DIRECTORY = "./web"
_MEDIA_META_CACHE: dict[tuple[str, float], dict[str, Any]] = {}

__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS", "WEB_DIRECTORY"]


_CONFIG_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "config.json")


def _load_config() -> dict[str, Any]:
    if not os.path.isfile(_CONFIG_PATH):
        return {}
    try:
        with open(_CONFIG_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
            return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _save_config(cfg: dict[str, Any]) -> None:
    with open(_CONFIG_PATH, "w", encoding="utf-8") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)


def _get_default_db_path() -> str:
    try:
        import folder_paths  # type: ignore

        if hasattr(folder_paths, "get_user_directory"):
            user_dir = folder_paths.get_user_directory()
            if user_dir:
                return os.path.join(user_dir, "default", "prompt_history", "prompt_history.db")
    except Exception:
        pass
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), "data", "prompt_history.db")


def _resolve_db_path() -> str:
    """
    Priority for persistent DB location:
    1. COMFYUI_PROMPT_HISTORY_DB env var (full file path)
    2. COMFYUI_PROMPT_HISTORY_DIR env var (directory)
    3. config.json data_dir (configured via UI settings)
    4. ComfyUI user directory (if available via folder_paths)
    5. <plugin_dir>/data/prompt_history.db
    """
    env_db = os.environ.get("COMFYUI_PROMPT_HISTORY_DB", "").strip()
    if env_db:
        return env_db

    env_dir = os.environ.get("COMFYUI_PROMPT_HISTORY_DIR", "").strip()
    if env_dir:
        return os.path.join(env_dir, "prompt_history.db")

    cfg_dir = str(_load_config().get("data_dir") or "").strip()
    if cfg_dir:
        return os.path.join(cfg_dir, "prompt_history.db")

    return _get_default_db_path()


_store = HistoryStore(_resolve_db_path())

def _clamp_int(val: Any, default: int, lo: int, hi: int) -> int:
    try:
        n = int(val)
    except Exception:
        n = default
    return max(lo, min(n, hi))


def _norm_pick_rule(val: Any) -> str:
    s = str(val or "video_first").strip()
    return s if s in ("video_first", "last", "first") else "video_first"


def _get_thumb_config() -> dict[str, Any]:
    cfg = _load_config()
    raw = cfg.get("thumbnails") if isinstance(cfg.get("thumbnails"), dict) else {}
    return {
        "list_width": _clamp_int(raw.get("list_width", 256), 256, 64, 1024),
        "detail_width": _clamp_int(raw.get("detail_width", 640), 640, 128, 1600),
        "list_box_w": _clamp_int(raw.get("list_box_w", 96), 96, 48, 240),
        "list_box_h": _clamp_int(raw.get("list_box_h", 72), 72, 48, 200),
        "pick_rule": _norm_pick_rule(raw.get("pick_rule", "video_first")),
    }


def _get_cleanup_config() -> dict[str, Any]:
    cfg = _load_config()
    raw = cfg.get("cleanup") if isinstance(cfg.get("cleanup"), dict) else {}
    return {
        "auto_cleanup_days_enabled": bool(raw.get("auto_cleanup_days_enabled", False)),
        "auto_cleanup_days": max(1, int(raw.get("auto_cleanup_days", 30) or 30)),
        "auto_cleanup_failed_enabled": bool(raw.get("auto_cleanup_failed_enabled", False)),
        "auto_cleanup_failed_days": max(0, int(raw.get("auto_cleanup_failed_days", 7) or 0)),
        "protect_favorites": bool(raw.get("protect_favorites", True)),
    }


def _run_configured_cleanup(store_obj: Any, cfg: dict[str, Any] | None = None) -> dict[str, int]:
    c = cfg or _get_cleanup_config()
    older_days = c["auto_cleanup_days"] if c.get("auto_cleanup_days_enabled") else None
    failed_only = bool(c.get("auto_cleanup_failed_enabled"))
    failed_days = c["auto_cleanup_failed_days"] if failed_only else None
    if older_days is None and not failed_only:
        return {"removed_old": 0, "removed_failed": 0, "removed_total": 0}
    return store_obj.cleanup_records(
        older_than_days=older_days,
        failed_only=failed_only,
        failed_older_than_days=failed_days,
        protect_favorites=bool(c.get("protect_favorites", True)),
    )



def _extract_workflow_from_extra(extra_data: Any) -> dict[str, Any] | None:
    if not isinstance(extra_data, dict):
        return None
    extra_pnginfo = extra_data.get("extra_pnginfo")
    if isinstance(extra_pnginfo, dict):
        wf = extra_pnginfo.get("workflow")
        if isinstance(wf, dict):
            return wf
    wf_direct = extra_data.get("workflow")
    if isinstance(wf_direct, dict):
        return wf_direct
    return None


def _content_disposition_attachment(filename: str) -> str:
    ascii_fallback = sanitize_filename_part(
        filename[:-5] if filename.lower().endswith(".json") else filename,
        fallback="prompt_history",
        max_len=80,
    ).encode("ascii", "ignore").decode("ascii") or "prompt_history"
    return f"attachment; filename=\"{ascii_fallback}.json\"; filename*=UTF-8''{quote(filename)}"


def _install_queue_hooks(prompt_server: Any) -> None:
    """Hook PromptQueue.put and PromptQueue.task_done safely (idempotent)."""
    queue = getattr(prompt_server, "prompt_queue", None)
    if queue is None:
        return

    if getattr(queue, "_prompt_history_hooked", False):
        return

    orig_put = queue.put

    def _wrapped_put(item: Any, *args: Any, **kwargs: Any) -> Any:
        try:
            if isinstance(item, (tuple, list)) and len(item) >= 4:
                prompt_id = str(item[1])
                prompt_dict = item[2] if isinstance(item[2], dict) else {}
                extra_data = item[3] if isinstance(item[3], dict) else {}
                workflow = _extract_workflow_from_extra(extra_data)
                workflow_name = extract_workflow_name(extra_data, workflow)
                workflow_id = str(extra_data.get("prompt_history_workflow_id") or "").strip()
                if not workflow_id and isinstance(workflow, dict):
                    workflow_id = str(workflow.get("id") or "").strip()
                parsed = extract_prompts_and_params(prompt_dict, workflow)
                _store.record_queued(
                    prompt_id,
                    prompt_dict,
                    workflow,
                    parsed,
                    workflow_name=workflow_name,
                    workflow_id=workflow_id,
                )
        except Exception:
            print("[ComfyUI-PromptHistory] Failed to record queued prompt:")
            traceback.print_exc()
        return orig_put(item, *args, **kwargs)

    orig_task_done = queue.task_done

    def _wrapped_task_done(item_id: Any, history_result: Any, status: Any = None, *args: Any, **kwargs: Any) -> Any:
        try:
            prompt_id = None
            with queue.mutex:
                if item_id in queue.currently_running:
                    running_item = queue.currently_running[item_id]
                    if isinstance(running_item, (tuple, list)) and len(running_item) >= 2:
                        prompt_id = str(running_item[1])

            if prompt_id:
                final_status = "success"
                error_msg = None
                if status is not None:
                    st_str = getattr(status, "status_str", None)
                    completed = getattr(status, "completed", None)
                    if st_str == "error" or completed is False:
                        final_status = "error"
                    messages = getattr(status, "messages", None)
                    if isinstance(messages, list):
                        for msg in messages:
                            if isinstance(msg, (list, tuple)) and len(msg) >= 2:
                                if msg[0] == "execution_interrupted":
                                    final_status = "interrupted"
                                elif msg[0] == "execution_error" and isinstance(msg[1], dict):
                                    final_status = "error"
                                    exc_type = msg[1].get("exception_type", "Error")
                                    exc_msg = msg[1].get("exception_message", "")
                                    node_type = msg[1].get("node_type", "")
                                    error_msg = f"[{node_type}] {exc_type}: {exc_msg}".strip()

                res_dict = history_result if isinstance(history_result, dict) else None
                outputs_dict = (
                    res_dict["outputs"]
                    if isinstance(res_dict, dict) and isinstance(res_dict.get("outputs"), dict)
                    else res_dict
                )
                outputs = extract_outputs(outputs_dict)
                existing_run = _store.get_run(prompt_id)
                existing_nodes = existing_run.get("nodes", []) if existing_run else []
                runtime_texts = extract_runtime_texts(outputs_dict, nodes=existing_nodes)
                _store.mark_finished(
                    prompt_id,
                    final_status,
                    outputs=outputs,
                    runtime_texts=runtime_texts,
                    error_message=error_msg,
                )
        except Exception:
            print("[ComfyUI-PromptHistory] Failed to finalize history record:")
            traceback.print_exc()
        return orig_task_done(item_id, history_result, status, *args, **kwargs)

    queue.put = _wrapped_put
    queue.task_done = _wrapped_task_done
    queue._prompt_history_hooked = True


def _register_routes(prompt_server: Any) -> None:
    routes = prompt_server.routes

    @routes.get("/prompt_history/list")
    async def list_history(request: web.Request) -> web.Response:
        q = request.rel_url.query.get("q", "")
        status = request.rel_url.query.get("status", "all")
        workflow = request.rel_url.query.get("workflow", "all")
        date_from = request.rel_url.query.get("date_from", "")
        date_to = request.rel_url.query.get("date_to", "")
        fav_only = request.rel_url.query.get("favorite", "0").lower() in ("1", "true", "yes")
        try:
            limit = int(request.rel_url.query.get("limit", "50"))
            offset = int(request.rel_url.query.get("offset", "0"))
        except ValueError:
            limit, offset = 50, 0
        data = _store.list_runs(
            query=q,
            status=status,
            workflow=workflow,
            date_from=date_from,
            date_to=date_to,
            favorite_only=fav_only,
            limit=limit,
            offset=offset,
        )
        return web.json_response(data)

    @routes.post("/prompt_history/rename_workflow")
    async def rename_workflow_route(request: web.Request) -> web.Response:
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "Invalid JSON body"}, status=400)
        new_name = str(body.get("new_name") or "").strip()
        if not new_name:
            return web.json_response({"error": "新工作流名称不能为空"}, status=400)
        mode = str(body.get("mode") or "single").strip()
        if mode not in ("single", "by_name", "by_id"):
            mode = "single"
        res = _store.rename_workflow(
            new_name,
            mode=mode,
            run_id=body.get("run_id"),
            workflow_id=body.get("workflow_id"),
            old_name=body.get("old_name"),
        )
        return web.json_response({"ok": True, **res})

    @routes.post("/prompt_history/sync_workflow_name")
    async def sync_workflow_name_route(request: web.Request) -> web.Response:
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "Invalid JSON body"}, status=400)
        wf_id = str(body.get("workflow_id") or "").strip()
        wf_name = str(body.get("workflow_name") or "").strip()
        if not wf_id or not wf_name:
            return web.json_response({"ok": True, "updated": 0, "skipped": True})
        res = _store.rename_workflow(
            wf_name,
            mode="by_id",
            workflow_id=wf_id,
            ignore_generic=True,
        )
        return web.json_response({"ok": True, **res})

    @routes.get("/prompt_history/workflows")
    async def list_workflows(request: web.Request) -> web.Response:
        return web.json_response({"workflows": _store.list_workflows()})

    @routes.post("/prompt_history/favorite/{run_id}")
    async def toggle_favorite(request: web.Request) -> web.Response:
        run_id = request.match_info["run_id"]
        try:
            body = await request.json()
        except Exception:
            body = {}
        is_fav = bool(body.get("is_favorite", False))
        ok = _store.set_favorite(run_id, is_fav)
        return web.json_response({"ok": ok, "is_favorite": is_fav})

    @routes.post("/prompt_history/cleanup")
    async def cleanup_now(request: web.Request) -> web.Response:
        try:
            body = await request.json()
        except Exception:
            body = {}
        if body.get("use_saved", False):
            res = _run_configured_cleanup(_store)
        else:
            older_raw = body.get("older_than_days")
            older_days = int(older_raw) if older_raw not in (None, "", 0, "0") else None
            failed_only = bool(body.get("failed_only", False))
            failed_days_raw = body.get("failed_older_than_days")
            failed_days = int(failed_days_raw) if failed_days_raw not in (None, "") else None
            protect_fav = bool(body.get("protect_favorites", True))
            res = _store.cleanup_records(
                older_than_days=older_days,
                failed_only=failed_only,
                failed_older_than_days=failed_days,
                protect_favorites=protect_fav,
            )
        return web.json_response({"ok": True, **res})

    @routes.post("/prompt_history/settings/cleanup")
    async def save_cleanup_settings(request: web.Request) -> web.Response:
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "Invalid JSON body"}, status=400)
        cfg = _load_config()
        cleanup_cfg = {
            "auto_cleanup_days_enabled": bool(body.get("auto_cleanup_days_enabled", False)),
            "auto_cleanup_days": max(1, int(body.get("auto_cleanup_days", 30) or 30)),
            "auto_cleanup_failed_enabled": bool(body.get("auto_cleanup_failed_enabled", False)),
            "auto_cleanup_failed_days": max(0, int(body.get("auto_cleanup_failed_days", 7) or 0)),
            "protect_favorites": bool(body.get("protect_favorites", True)),
        }
        cfg["cleanup"] = cleanup_cfg
        _save_config(cfg)
        return web.json_response({"ok": True, "cleanup": cleanup_cfg})

    @routes.post("/prompt_history/settings/thumbnails")
    async def save_thumb_settings(request: web.Request) -> web.Response:
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "Invalid JSON body"}, status=400)
        cfg = _load_config()
        thumb_cfg = {
            "list_width": _clamp_int(body.get("list_width", 256), 256, 64, 1024),
            "detail_width": _clamp_int(body.get("detail_width", 640), 640, 128, 1600),
            "list_box_w": _clamp_int(body.get("list_box_w", 96), 96, 48, 240),
            "list_box_h": _clamp_int(body.get("list_box_h", 72), 72, 48, 200),
            "pick_rule": _norm_pick_rule(body.get("pick_rule", "video_first")),
        }
        cfg["thumbnails"] = thumb_cfg
        _save_config(cfg)
        return web.json_response({"ok": True, "thumbnails": thumb_cfg})

    @routes.post("/prompt_history/settings/reset")
    async def reset_all_settings(request: web.Request) -> web.Response:
        cfg = _load_config()
        cfg.pop("cleanup", None)
        cfg.pop("thumbnails", None)
        _save_config(cfg)
        return web.json_response(
            {
                "ok": True,
                "cleanup": _get_cleanup_config(),
                "thumbnails": _get_thumb_config(),
            }
        )


    @routes.get("/prompt_history/list_dirs")
    async def list_dirs(request: web.Request) -> web.Response:
        quick_paths = []
        try:
            raw_path = (request.rel_url.query.get("path") or "").strip()
            default_dir = os.path.dirname(_get_default_db_path())
            if default_dir:
                quick_paths.append({"label": "default", "path": default_dir})
            cur_data_dir = os.path.dirname(_store.db_path)
            if cur_data_dir and cur_data_dir != default_dir:
                quick_paths.append({"label": "current", "path": cur_data_dir})
            home_dir = os.path.expanduser("~")
            try:
                if home_dir and os.path.isdir(home_dir):
                    quick_paths.append({"label": "home", "path": home_dir})
            except OSError:
                pass
            for extra_label, extra_p in (
                ("Google Drive", "/content/drive/MyDrive"),
                ("AutoDL Tmp", "/root/autodl-tmp"),
            ):
                try:
                    if os.path.isdir(extra_p):
                        quick_paths.append({"label": extra_label, "path": extra_p})
                except OSError:
                    continue

            if raw_path == "__ROOTS__":
                roots = []
                if os.name == "nt":
                    import string
                    for letter in string.ascii_uppercase:
                        dp = f"{letter}:\\"
                        try:
                            if os.path.exists(dp):
                                roots.append({"name": dp, "path": dp})
                        except OSError:
                            continue
                else:
                    roots.append({"name": "/", "path": "/"})
                    for qp in quick_paths:
                        try:
                            if qp["path"] != "/" and os.path.isdir(qp["path"]):
                                roots.append({"name": qp["path"], "path": qp["path"]})
                        except OSError:
                            continue
                return web.json_response({"current": "", "parent": "", "dirs": roots, "quick_paths": quick_paths, "is_roots": True})

            target = raw_path or cur_data_dir or default_dir or home_dir
            target = os.path.abspath(os.path.expanduser(target))
            try:
                target_exists = os.path.isdir(target)
            except OSError:
                target_exists = False
            if not target_exists:
                probe = target
                while probe:
                    try:
                        if os.path.isdir(probe):
                            break
                    except OSError:
                        pass
                    nxt = os.path.dirname(probe)
                    if nxt == probe:
                        break
                    probe = nxt
                try:
                    target = probe if (probe and os.path.isdir(probe)) else home_dir
                except OSError:
                    target = home_dir

            parent = os.path.dirname(target)
            if parent == target:
                parent = "__ROOTS__"

            dirs = []
            try:
                with os.scandir(target) as it:
                    for entry in it:
                        try:
                            if entry.name.startswith("."):
                                continue
                            if entry.is_dir(follow_symlinks=True):
                                dirs.append({"name": entry.name, "path": entry.path})
                        except OSError:
                            continue
            except PermissionError:
                return web.json_response({"error": "Permission denied", "current": target, "parent": parent, "dirs": [], "quick_paths": quick_paths}, status=403)
            except Exception as e:
                return web.json_response({"error": str(e), "current": target, "parent": parent, "dirs": [], "quick_paths": quick_paths}, status=400)

            dirs.sort(key=lambda d: d["name"].lower())
            return web.json_response({"current": target, "parent": parent, "dirs": dirs, "quick_paths": quick_paths, "is_roots": False})
        except Exception as e:
            return web.json_response({"error": str(e), "current": "", "parent": "__ROOTS__", "dirs": [], "quick_paths": quick_paths, "is_roots": False}, status=500)

    @routes.post("/prompt_history/mkdir")
    async def make_dir(request: web.Request) -> web.Response:
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "Invalid JSON body"}, status=400)
        parent = str(body.get("parent") or "").strip()
        name = str(body.get("name") or "").strip()
        if not parent or parent == "__ROOTS__" or not os.path.isdir(parent):
            return web.json_response({"error": "Invalid parent directory"}, status=400)
        if not name or name in (".", "..") or "/" in name or "\\" in name or ":" in name:
            return web.json_response({"error": "Invalid folder name"}, status=400)
        new_path = os.path.abspath(os.path.join(parent, name))
        try:
            os.makedirs(new_path, exist_ok=True)
        except Exception as e:
            return web.json_response({"error": str(e)}, status=400)
        return web.json_response({"ok": True, "path": new_path})

    @routes.get("/prompt_history/settings")
    async def get_settings(request: web.Request) -> web.Response:
        env_override = bool(
            os.environ.get("COMFYUI_PROMPT_HISTORY_DB", "").strip()
            or os.environ.get("COMFYUI_PROMPT_HISTORY_DIR", "").strip()
        )
        return web.json_response(
            {
                "data_dir": os.path.dirname(_store.db_path),
                "db_path": _store.db_path,
                "records_dir": _store.records_dir,
                "thumbs_dir": _store.thumbs_dir,
                "default_dir": os.path.dirname(_get_default_db_path()),
                "env_override": env_override,
                "config_dir": str(_load_config().get("data_dir") or "").strip(),
                "cleanup": _get_cleanup_config(),
                "thumbnails": _get_thumb_config(),
            }
        )

    @routes.post("/prompt_history/settings")
    async def update_settings(request: web.Request) -> web.Response:
        global _store
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"error": "Invalid JSON body"}, status=400)

        reset_default = bool(body.get("reset_default", False))
        migrate = bool(body.get("migrate", False))
        raw_dir = str(body.get("data_dir") or "").strip()

        if reset_default:
            target_db = _get_default_db_path()
            cfg = _load_config()
            cfg.pop("data_dir", None)
            _save_config(cfg)
        else:
            if not raw_dir:
                return web.json_response({"error": "数据目录路径不能为空"}, status=400)
            target_dir = os.path.abspath(os.path.expanduser(raw_dir))
            try:
                os.makedirs(target_dir, exist_ok=True)
            except Exception as exc:
                return web.json_response({"error": f"无法创建目录: {exc}"}, status=400)
            target_db = os.path.join(target_dir, "prompt_history.db")
            cfg = _load_config()
            cfg["data_dir"] = target_dir
            _save_config(cfg)

        old_store = _store
        old_data_dir = os.path.dirname(old_store.db_path)
        new_data_dir = os.path.dirname(target_db)
        try:
            new_store = HistoryStore(target_db)
            copied = old_store.copy_to(new_store) if migrate else 0
            _store = new_store
        except Exception as exc:
            return web.json_response({"error": f"切换数据库失败: {exc}"}, status=500)

        same_dir = os.path.normcase(os.path.abspath(old_data_dir)) == os.path.normcase(os.path.abspath(new_data_dir))
        old_dir_size_bytes = 0
        if migrate and not same_dir and os.path.isdir(old_data_dir):
            for dirpath, _dirnames, filenames in os.walk(old_data_dir):
                for fn in filenames:
                    fp = os.path.join(dirpath, fn)
                    try:
                        if not os.path.islink(fp):
                            old_dir_size_bytes += os.path.getsize(fp)
                    except OSError:
                        continue

        def _fmt_bytes(n: int) -> str:
            val = float(max(0, int(n)))
            for unit in ("B", "KB", "MB", "GB", "TB"):
                if val < 1024.0 or unit == "TB":
                    return f"{int(val)} {unit}" if unit == "B" else f"{val:.2f} {unit}"
                val /= 1024.0
            return f"{int(n)} B"

        return web.json_response(
            {
                "ok": True,
                "migrated_count": copied,
                "data_dir": os.path.dirname(_store.db_path),
                "db_path": _store.db_path,
                "records_dir": _store.records_dir,
                "thumbs_dir": _store.thumbs_dir,
                "old_data_dir": "" if same_dir else old_data_dir,
                "old_dir_size_bytes": old_dir_size_bytes,
                "old_dir_size_human": _fmt_bytes(old_dir_size_bytes),
            }
        )

    @routes.get("/prompt_history/media_meta")
    async def get_media_meta(request: web.Request) -> web.Response:
        filename = str(request.query.get("filename") or "").strip()
        subfolder = str(request.query.get("subfolder") or "").strip()
        out_type = str(request.query.get("type") or "output").strip().lower()
        if out_type not in ("output", "temp", "input"):
            out_type = "output"
        if not filename:
            return web.json_response({"width": 0, "height": 0, "label": ""}, status=400)
        try:
            import folder_paths  # type: ignore
            base_dir = folder_paths.get_directory_by_type(out_type)
            if not base_dir:
                return web.json_response({"width": 0, "height": 0, "label": ""})
            base_abs = os.path.abspath(base_dir)
            rel_dir = os.path.normpath(subfolder) if subfolder else ""
            src_path = os.path.abspath(os.path.join(base_abs, rel_dir, filename))
            if os.path.commonpath([base_abs, src_path]) != base_abs:
                return web.json_response({"error": "Forbidden path"}, status=403)
        except Exception:
            return web.json_response({"width": 0, "height": 0, "label": ""})
        if not os.path.isfile(src_path):
            return web.json_response({"width": 0, "height": 0, "label": ""}, status=404)

        mtime = os.path.getmtime(src_path)
        cache_key = (src_path, mtime)
        cached = _MEDIA_META_CACHE.get(cache_key)
        if cached is not None:
            return web.json_response(cached)

        w, h = 0, 0
        ext = os.path.splitext(filename)[1].lower()
        is_video = ext in (".mp4", ".webm", ".mov", ".mkv", ".avi")
        if is_video:
            ffprobe = shutil.which("ffprobe")
            if ffprobe:
                try:
                    proc = subprocess.run(
                        [
                            ffprobe, "-v", "error", "-select_streams", "v:0",
                            "-show_entries", "stream=width,height",
                            "-of", "csv=s=x:p=0", src_path,
                        ],
                        capture_output=True, text=True, timeout=6,
                    )
                    m = re.search(r"(\d+)x(\d+)", proc.stdout or "")
                    if m:
                        w, h = int(m.group(1)), int(m.group(2))
                except Exception:
                    pass
            if (w <= 0 or h <= 0):
                ffmpeg_bin = shutil.which("ffmpeg")
                if not ffmpeg_bin:
                    try:
                        import imageio_ffmpeg  # type: ignore
                        ffmpeg_bin = imageio_ffmpeg.get_ffmpeg_exe()
                    except Exception:
                        ffmpeg_bin = None
                if ffmpeg_bin:
                    try:
                        proc = subprocess.run(
                            [ffmpeg_bin, "-i", src_path],
                            capture_output=True, text=True, timeout=6,
                        )
                        m = re.search(r"Stream.*Video:.*?\b(\d{2,5})x(\d{2,5})\b", proc.stderr or "")
                        if m:
                            w, h = int(m.group(1)), int(m.group(2))
                    except Exception:
                        pass
        else:
            try:
                from PIL import Image  # type: ignore
                with Image.open(src_path) as im:
                    w, h = int(im.width), int(im.height)
            except Exception:
                pass

        mp = round((w * h) / 1_000_000.0, 2) if (w > 0 and h > 0) else 0.0
        label = f"{mp:.2f} MP · {w} × {h}" if (w > 0 and h > 0) else ""
        meta = {"width": w, "height": h, "mp": mp, "label": label}
        if len(_MEDIA_META_CACHE) > 2000:
            _MEDIA_META_CACHE.clear()
        _MEDIA_META_CACHE[cache_key] = meta
        return web.json_response(meta)

    @routes.get("/prompt_history/thumb")
    async def get_thumbnail(request: web.Request) -> web.StreamResponse:
        prompt_id = str(request.query.get("prompt_id") or "").strip()
        filename = str(request.query.get("filename") or "").strip()
        subfolder = str(request.query.get("subfolder") or "").strip()
        out_type = str(request.query.get("type") or "output").strip().lower()
        if out_type not in ("output", "temp", "input"):
            out_type = "output"
        try:
            width = int(request.query.get("w") or 256)
        except Exception:
            width = 256
        width = max(64, min(width, 1600))

        if not filename:
            return web.json_response({"error": "Missing filename"}, status=400)

        view_qs = (
            f"/view?filename={quote(filename)}"
            f"&subfolder={quote(subfolder)}"
            f"&type={quote(out_type)}"
        )

        # Resolve source file safely via ComfyUI folder_paths
        src_path = ""
        try:
            import folder_paths  # type: ignore

            base_dir = folder_paths.get_directory_by_type(out_type)
            if not base_dir:
                return web.json_response({"error": "Invalid type"}, status=400)
            base_abs = os.path.abspath(base_dir)
            rel_dir = os.path.normpath(subfolder) if subfolder else ""
            candidate = os.path.abspath(os.path.join(base_abs, rel_dir, filename))
            if os.path.commonpath([base_abs, candidate]) != base_abs:
                return web.json_response({"error": "Forbidden path"}, status=403)
            src_path = candidate
        except Exception:
            raise web.HTTPFound(view_qs)

        if not os.path.isfile(src_path):
            return web.json_response({"error": "Source file not found"}, status=404)

        ext = os.path.splitext(filename)[1].lower()
        # Animated GIFs keep full animation via /view
        if ext == ".gif":
            raise web.HTTPFound(view_qs)

        is_video = ext in (".mp4", ".webm", ".mov", ".mkv", ".avi")
        safe_pid = HistoryStore._safe_thumb_prefix(prompt_id) or "nopid"
        digest = hashlib.sha1(
            f"{width}|{out_type}|{subfolder}|{filename}".encode("utf-8")
        ).hexdigest()[:12]
        thumb_path = os.path.join(_store.thumbs_dir, f"{safe_pid}_{digest}.webp")

        def _video_svg_placeholder() -> web.Response:
            safe_label = (
                filename.replace("&", "&amp;")
                .replace("<", "&lt;")
                .replace(">", "&gt;")
            )
            if len(safe_label) > 28:
                safe_label = safe_label[:25] + "..."
            svg = (
                f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{max(72, int(width * 0.56))}" viewBox="0 0 320 180">' 
                '<rect width="320" height="180" fill="#161b22"/>'
                f'<text x="160" y="146" fill="#8b949e" font-family="sans-serif" font-size="12" text-anchor="middle">{safe_label}</text>'
                '</svg>'
            )
            return web.Response(
                text=svg,
                content_type="image/svg+xml",
                headers={"Cache-Control": "public, max-age=3600"},
            )

        try:
            os.makedirs(_store.thumbs_dir, exist_ok=True)
            need_build = not os.path.isfile(thumb_path)
            if not need_build:
                need_build = os.path.getmtime(src_path) > os.path.getmtime(thumb_path)
            if need_build:
                if is_video:
                    from PIL import Image  # type: ignore
                    tmp_png = f"{thumb_path}.tmp.{os.getpid()}.png"
                    tmp_webp = f"{thumb_path}.tmp.{os.getpid()}.webp"
                    built = False

                    def _save_pil_thumb(im_obj: Any) -> bool:
                        im2 = im_obj.convert("RGB") if im_obj.mode not in ("RGB", "RGBA") else im_obj
                        im2.thumbnail((width, width * 2), Image.Resampling.LANCZOS)
                        im2.save(tmp_webp, format="WEBP", quality=82, method=4)
                        os.replace(tmp_webp, thumb_path)
                        return True

                    # 1. ffmpeg (PATH or imageio_ffmpeg) -> raw PNG 1st frame -> Pillow WebP
                    ffmpeg_bin = shutil.which("ffmpeg")
                    if not ffmpeg_bin:
                        try:
                            import imageio_ffmpeg  # type: ignore
                            ffmpeg_bin = imageio_ffmpeg.get_ffmpeg_exe()
                        except Exception:
                            ffmpeg_bin = None
                    if ffmpeg_bin:
                        try:
                            proc = subprocess.run(
                                [
                                    ffmpeg_bin, "-y",
                                    "-i", src_path,
                                    "-frames:v", "1",
                                    tmp_png,
                                ],
                                stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL,
                                timeout=12,
                            )
                            if proc.returncode == 0 and os.path.isfile(tmp_png) and os.path.getsize(tmp_png) > 0:
                                with Image.open(tmp_png) as im:
                                    built = _save_pil_thumb(im)
                        except Exception:
                            pass
                        finally:
                            try:
                                if os.path.isfile(tmp_png):
                                    os.remove(tmp_png)
                            except Exception:
                                pass

                    # 2. PyAV (av) fallback
                    if not built:
                        try:
                            import av  # type: ignore
                            with av.open(src_path) as container:
                                for frame in container.decode(video=0):
                                    built = _save_pil_thumb(frame.to_image())
                                    break
                        except Exception:
                            pass

                    # 3. OpenCV (cv2) fallback
                    if not built:
                        try:
                            import cv2  # type: ignore
                            cap = cv2.VideoCapture(src_path)
                            try:
                                ok, bgr = cap.read()
                                if ok and bgr is not None:
                                    rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
                                    built = _save_pil_thumb(Image.fromarray(rgb))
                            finally:
                                cap.release()
                        except Exception:
                            pass

                    if not built:
                        try:
                            if os.path.isfile(tmp_webp):
                                os.remove(tmp_webp)
                        except Exception:
                            pass
                        return _video_svg_placeholder()
                else:
                    from PIL import Image, ImageOps  # type: ignore

                    with Image.open(src_path) as im:
                        im = ImageOps.exif_transpose(im)
                        if im.mode not in ("RGB", "RGBA"):
                            im = im.convert("RGBA" if "A" in im.mode else "RGB")
                        im.thumbnail((width, width * 2), Image.Resampling.LANCZOS)
                        tmp_path = f"{thumb_path}.tmp.{os.getpid()}"
                        im.save(tmp_path, format="WEBP", quality=82, method=4)
                        os.replace(tmp_path, thumb_path)
            return web.FileResponse(
                thumb_path,
                headers={"Cache-Control": "public, max-age=86400"},
            )
        except Exception:
            if is_video:
                return _video_svg_placeholder()
            raise web.HTTPFound(view_qs)

    @routes.get("/prompt_history/detail/{run_id}")
    async def detail_history(request: web.Request) -> web.Response:
        run_id = request.match_info["run_id"]
        item = _store.get_run(run_id)
        if item is None:
            return web.json_response({"error": "Not found"}, status=404)
        return web.json_response(item)

    @routes.delete("/prompt_history/delete/{run_id}")
    async def delete_history(request: web.Request) -> web.Response:
        run_id = request.match_info["run_id"]
        ok = _store.delete_run(run_id)
        return web.json_response({"deleted": ok})

    @routes.post("/prompt_history/clear")
    async def clear_history(request: web.Request) -> web.Response:
        removed = _store.clear_all()
        return web.json_response({"removed": removed})

    @routes.get("/prompt_history/export_one/{run_id}")
    async def export_one_history(request: web.Request) -> web.Response:
        run_id = request.match_info["run_id"]
        item = _store.get_run(run_id)
        if item is None:
            return web.json_response({"error": "Not found"}, status=404)
        filename = item.get("record_file") or _store.build_record_filename(
            item.get("workflow_name", "workflow"),
            item.get("primary_node", "node"),
            float(item.get("created_at") or 0),
            item.get("prompt_id", "run"),
        )
        payload = json.dumps(item, ensure_ascii=False, indent=2)
        return web.Response(
            text=payload,
            content_type="application/json",
            headers={"Content-Disposition": _content_disposition_attachment(filename)},
        )

    @routes.get("/prompt_history/export_workflow/{run_id}")
    async def export_workflow_history(request: web.Request) -> web.Response:
        run_id = request.match_info["run_id"]
        item = _store.get_run(run_id)
        if item is None:
            return web.json_response({"error": "Not found"}, status=404)
        workflow = item.get("workflow")
        if not isinstance(workflow, dict):
            return web.json_response({"error": "No UI workflow JSON stored for this run"}, status=404)
        base_file = item.get("record_file") or _store.build_record_filename(
            item.get("workflow_name", "workflow"),
            item.get("primary_node", "node"),
            float(item.get("created_at") or 0),
            item.get("prompt_id", "run"),
        )
        stem = base_file[:-5] if base_file.lower().endswith(".json") else base_file
        filename = f"{stem}_workflow.json"
        payload = json.dumps(workflow, ensure_ascii=False, indent=2)
        return web.Response(
            text=payload,
            content_type="application/json",
            headers={"Content-Disposition": _content_disposition_attachment(filename)},
        )

    @routes.get("/prompt_history/export")
    async def export_history(request: web.Request) -> web.Response:
        try:
            limit = int(request.rel_url.query.get("limit", "1000"))
        except ValueError:
            limit = 1000
        records = _store.export_all(limit=limit)
        ts = datetime.now().strftime("%Y%m%d_%H%M%S")
        if records:
            first = records[0]
            wf_part = sanitize_filename_part(first.get("workflow_name"), fallback="workflow", max_len=32)
            node_part = sanitize_filename_part(first.get("primary_node"), fallback="node", max_len=32)
            filename = f"{wf_part}_{node_part}_history_{ts}.json"
        else:
            filename = f"comfyui_prompt_history_{ts}.json"
        payload = json.dumps(records, ensure_ascii=False, indent=2)
        return web.Response(
            text=payload,
            content_type="application/json",
            headers={"Content-Disposition": _content_disposition_attachment(filename)},
        )


def _setup() -> None:
    try:
        from server import PromptServer  # type: ignore

        prompt_server = getattr(PromptServer, "instance", None)
        if prompt_server is None:
            return
        _install_queue_hooks(prompt_server)
        _register_routes(prompt_server)
        cleanup_res = _run_configured_cleanup(_store)
        cleanup_note = f" | Auto-cleanup removed {cleanup_res['removed_total']}" if cleanup_res.get("removed_total", 0) > 0 else ""
        print(f"[ComfyUI-PromptHistory v{__version__}] Enabled. DB: {_store.db_path} | Records: {_store.records_dir}{cleanup_note}")
    except Exception:
        print(f"[ComfyUI-PromptHistory v{__version__}] Failed to initialize:")
        traceback.print_exc()


_setup()
