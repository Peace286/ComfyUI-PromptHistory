"""
Prompt, seed, runtime-text, and node-parameter extractor for ComfyUI workflows.
Pure stdlib so it can run in any ComfyUI environment (Windows/Linux/Colab).
"""

from __future__ import annotations

import os
import re
from typing import Any

# Input keys that commonly hold prompt text
PROMPT_KEY_HINTS = (
    "text",
    "prompt",
    "positive",
    "negative",
    "text_g",
    "text_l",
    "text_positive",
    "text_negative",
    "clip_l",
    "clip_g",
    "t5xxl",
    "caption",
    "positive_prompt",
    "negative_prompt",
    "user_prompt",
    "system_prompt",
    "scene_prompt",
    "motion_prompt",
)

POSITIVE_KEY_HINTS = ("positive", "positive_prompt", "text_positive")
NEGATIVE_KEY_HINTS = ("negative", "negative_prompt", "text_negative")

# Node class_types that almost always represent prompt encoders
PROMPT_CLASS_HINTS = (
    "cliptextencode",
    "textencode",
    "prompt",
    "wildcard",
    "showtext",
    "textbox",
    "primitivestring",
    "stringmultiline",
    "stringconstant",
    "textmultiline",
    "cr text",
    "easy string",
    "easy positive",
    "easy negative",
    "easy prompt",
    "displaytext",
    "previewany",
    "displayany",
)

PROMPT_TITLE_HINTS = (
    "提示词",
    "正面",
    "正向",
    "负面",
    "反向",
    "prompt",
    "caption",
)

NON_PROMPT_KEYS = (
    "aspect_ratio",
    "edge_limit",
    "preset",
    "device",
    "weight_dtype",
    "ckpt_name",
    "unet_name",
    "clip_name",
    "vae_name",
    "lora_name",
    "model_name",
    "sampler_name",
    "scheduler",
    "filename_prefix",
    "subfolder",
    "control_after_generate",
    "mode",
    "method",
    "format",
    "extension",
    "key",
    "type",
    "resolution",
    "image",
    "images",
    "mask",
)

RUNTIME_TEXT_KEYS = (
    "text",
    "string",
    "strings",
    "prompts",
    "prompt",
    "caption",
    "result",
    "output_text",
    "enhanced_prompt",
    "final_prompt",
)

_INVALID_FILENAME_CHARS = re.compile(r'[<>:"/\\|?*\x00-\x1f]+')
_WHITESPACE_RE = re.compile(r"\s+")


NOTE_CLASS_HINTS = (
    "note",
    "markdownnote",
    "readme",
    "comment",
    "tutorial",
    "help",
    "doc",
    "info",
    "tip",
    "instruction",
)

NOTE_TITLE_HINTS = (
    "说明",
    "备注",
    "注意",
    "教程",
    "用法",
    "使用方法",
    "介绍",
    "文档",
    "注释",
    "作者",
    "免责",
    "更新日志",
    "常见问题",
    "note",
    "readme",
    "tip",
    "tips",
    "help",
    "info",
    "guide",
    "tutorial",
    "warning",
    "usage",
    "changelog",
    "faq",
)

NOTE_CONTENT_HINTS = (
    "http://",
    "https://",
    "pan.quark",
    "pan.baidu",
    "bilibili",
    "huggingface.co",
    "github.com",
    "civitai.com",
    "使用说明",
    "注意事项",
    "推荐参数",
    "显存要求",
    "爆显存",
    "下载模型",
    "模型下载",
    "工作流说明",
    "解压",
    "网盘",
    "作者",
    "联系",
    "qq群",
    "vx",
    "微信",
    "教程",
    "如果报错",
    "常见问题",
    "免责声明",
    "步骤",
    "需要开启",
    "请先",
    "readme",
    "disclaimer",
    "recommended settings",
    "how to use",
    "download model",
)


def is_note_text(class_type: str, title: str, text: str, role: str = "other") -> bool:
    """Detect explanatory / documentation / note text so it can be placed after random seeds."""
    if role in ("positive", "negative"):
        return False
    cls_l = (class_type or "").lower()
    title_l = (title or "").lower()
    text_l = (text or "").lower()

    if any(h in cls_l for h in NOTE_CLASS_HINTS):
        return True
    if any(h in title_l for h in NOTE_TITLE_HINTS):
        return True
    if any(h in text_l for h in NOTE_CONTENT_HINTS):
        return True

    # Multi-line markdown headings or numbered guides inside non-pos/neg text
    lines = [ln.strip() for ln in (text or "").splitlines() if ln.strip()]
    if len(lines) >= 3:
        md_hits = sum(1 for ln in lines if ln.startswith(("# ", "## ", "### ", "- ", "* ", "1.", "2.", "3.")))
        if md_hits >= 2:
            return True
    return False


def is_seed_key(name: str | None) -> bool:
    if not name:
        return False
    n = str(name).lower()
    return n in ("seed", "noise_seed", "rand_seed", "random_seed") or n.endswith("_seed")


def is_prompt_key(name: str | None) -> bool:
    if not name:
        return False
    n = str(name).lower()
    return n in PROMPT_KEY_HINTS or any(h in n for h in ("prompt", "caption", "positive", "negative"))


def sanitize_filename_part(name: str | None, fallback: str = "unknown", max_len: int = 48) -> str:
    """Convert arbitrary workflow/node names into safe filename prefixes."""
    if not name:
        return fallback
    s = str(name).strip()
    if s.lower().endswith(".json"):
        s = s[:-5]
    s = s.replace("\\", "/").split("/")[-1]
    s = _INVALID_FILENAME_CHARS.sub("_", s)
    s = _WHITESPACE_RE.sub("_", s)
    s = s.strip("._- ")
    if not s:
        return fallback
    if len(s) > max_len:
        s = s[:max_len].rstrip("._- ")
    return s or fallback


def extract_workflow_name(extra_data: dict[str, Any] | None, workflow: dict[str, Any] | None = None) -> str:
    """Best-effort extraction of the active ComfyUI workflow name."""
    candidates: list[Any] = []
    if isinstance(extra_data, dict):
        candidates.append(extra_data.get("prompt_history_workflow_name"))
        candidates.append(extra_data.get("workflow_name"))
        ep = extra_data.get("extra_pnginfo")
        if isinstance(ep, dict):
            candidates.append(ep.get("workflow_name"))
            wf = ep.get("workflow")
            if isinstance(wf, dict):
                candidates.append(wf.get("name"))
                wf_extra = wf.get("extra")
                if isinstance(wf_extra, dict):
                    candidates.append(wf_extra.get("workflow_name"))
                    candidates.append(wf_extra.get("name"))
    if isinstance(workflow, dict):
        candidates.append(workflow.get("name"))
        wf_extra = workflow.get("extra")
        if isinstance(wf_extra, dict):
            candidates.append(wf_extra.get("workflow_name"))
            candidates.append(wf_extra.get("name"))

    for c in candidates:
        if isinstance(c, str) and c.strip():
            raw = c.strip().replace("\\", "/").split("/")[-1]
            if raw.lower().endswith(".json"):
                raw = raw[:-5]
            if raw:
                return raw
    return "workflow"


def extract_primary_node_name(parsed: dict[str, Any]) -> str:
    """Pick a descriptive primary node name for filename prefixing and display."""
    for group in ("positive_prompts", "other_prompts", "negative_prompts"):
        items = parsed.get(group) or []
        if items:
            first = items[0]
            name = str(first.get("title") or first.get("class_type") or "").strip()
            if name:
                return name
    nodes = parsed.get("nodes") or []
    for kw in ("sampler", "saveimage", "saves", "video", "encode"):
        for n in nodes:
            cls_l = str(n.get("class_type", "")).lower()
            if kw in cls_l:
                name = str(n.get("title") or n.get("class_type") or "").strip()
                if name:
                    return name
    if nodes:
        first = nodes[0]
        return str(first.get("title") or first.get("class_type") or "node").strip()
    return "node"


def extract_seeds(nodes: list[dict[str, Any]] | None) -> list[dict[str, Any]]:
    """Collect all executed numeric seed parameters from parsed nodes."""
    seeds: list[dict[str, Any]] = []
    if not isinstance(nodes, list):
        return seeds
    for n in nodes:
        params = n.get("params") or {}
        if not isinstance(params, dict):
            continue
        for k, v in params.items():
            if is_seed_key(k) and isinstance(v, (int, float)) and not isinstance(v, bool):
                seeds.append(
                    {
                        "node_id": str(n.get("node_id", "")),
                        "title": str(n.get("title", "")),
                        "class_type": str(n.get("class_type", "")),
                        "key": str(k),
                        "value": v,
                    }
                )
    return seeds


def _unwrap_outputs_dict(outputs_dict: dict[str, Any] | None) -> dict[str, Any] | None:
    """Unwrap ComfyUI history_result wrapper {"outputs": {...}, "meta": {...}}."""
    if not isinstance(outputs_dict, dict):
        return None
    inner = outputs_dict.get("outputs")
    if isinstance(inner, dict) and ("meta" in outputs_dict or set(outputs_dict.keys()) <= {"outputs", "meta", "status"}):
        return inner
    return outputs_dict


def extract_runtime_texts(
    outputs_dict: dict[str, Any] | None,
    nodes: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """
    Extract final runtime output text strings (e.g. from ShowText, StringConcatenate,
    Wildcard, or LLM prompt-enhancer nodes) from ComfyUI execution outputs.
    """
    results: list[dict[str, Any]] = []
    outputs_dict = _unwrap_outputs_dict(outputs_dict)
    if not isinstance(outputs_dict, dict):
        return results

    node_lookup: dict[str, dict[str, Any]] = {}
    if isinstance(nodes, list):
        for n in nodes:
            node_lookup[str(n.get("node_id", ""))] = n

    seen: set[tuple[str, str]] = set()
    for node_id, node_out in outputs_dict.items():
        if not isinstance(node_out, dict):
            continue
        nid = str(node_id)
        meta = node_lookup.get(nid, {})
        title = str(meta.get("title") or nid)
        class_type = str(meta.get("class_type") or "")

        for key, val in node_out.items():
            key_l = str(key).lower()
            if key_l in ("images", "gifs", "videos", "audio"):
                continue
            if key_l not in RUNTIME_TEXT_KEYS and not any(h in key_l for h in ("text", "prompt", "caption")):
                continue

            texts: list[str] = []
            if isinstance(val, str):
                texts = [val]
            elif isinstance(val, list):
                for item in val:
                    if isinstance(item, str):
                        texts.append(item)

            for raw in texts:
                cleaned = raw.strip()
                if not cleaned:
                    continue
                sig = (nid, cleaned)
                if sig in seen:
                    continue
                seen.add(sig)
                results.append(
                    {
                        "node_id": nid,
                        "title": title,
                        "class_type": class_type,
                        "key": str(key),
                        "text": cleaned,
                    }
                )
    return results


def _is_link(value: Any) -> bool:
    return (
        isinstance(value, list)
        and len(value) == 2
        and isinstance(value[0], (str, int))
        and isinstance(value[1], int)
    )


def _build_node_title_map(workflow: dict[str, Any] | None) -> dict[str, str]:
    title_map: dict[str, str] = {}
    if not isinstance(workflow, dict):
        return title_map
    for node in workflow.get("nodes", []):
        if not isinstance(node, dict):
            continue
        nid = node.get("id")
        if nid is None:
            continue
        title = node.get("title") or node.get("type") or str(nid)
        title_map[str(nid)] = str(title)
    return title_map


def _classify_prompt_role(node_id: str, class_type: str, title: str, key: str, prompt_dict: dict[str, Any]) -> str:
    key_l = key.lower()
    title_l = title.lower()
    cls_l = class_type.lower()

    if any(h in key_l for h in NEGATIVE_KEY_HINTS):
        return "negative"
    if any(h in key_l for h in POSITIVE_KEY_HINTS):
        return "positive"

    if "negative" in title_l or "反向" in title or "负面" in title or title_l.strip() == "neg":
        return "negative"
    if "positive" in title_l or "正向" in title or "正面" in title or title_l.strip() == "pos" or "提示词" in title:
        return "positive"

    if "negative" in cls_l:
        return "negative"
    if "positive" in cls_l:
        return "positive"

    for other_id, other_node in prompt_dict.items():
        if other_id == node_id or not isinstance(other_node, dict):
            continue
        inputs = other_node.get("inputs", {})
        if not isinstance(inputs, dict):
            continue
        for in_name, in_val in inputs.items():
            if _is_link(in_val) and str(in_val[0]) == str(node_id):
                in_l = in_name.lower()
                if "negative" in in_l:
                    return "negative"
                if "positive" in in_l:
                    return "positive"

    return "other"


def extract_prompts_and_params(
    prompt_dict: dict[str, Any] | None,
    workflow: dict[str, Any] | None = None,
) -> dict[str, Any]:
    if not isinstance(prompt_dict, dict):
        return {
            "positive_prompts": [],
            "negative_prompts": [],
            "other_prompts": [],
            "notes": [],
            "seeds": [],
            "nodes": [],
            "summary_prompt": "",
            "node_count": 0,
            "primary_node": "node",
        }

    title_map = _build_node_title_map(workflow)
    positive_prompts: list[dict[str, Any]] = []
    negative_prompts: list[dict[str, Any]] = []
    other_prompts: list[dict[str, Any]] = []
    notes: list[dict[str, Any]] = []
    nodes_out: list[dict[str, Any]] = []

    def _sort_key(nid: str) -> tuple[int, Any]:
        return (0, int(nid)) if str(nid).isdigit() else (1, str(nid))

    for node_id in sorted(prompt_dict.keys(), key=_sort_key):
        node_data = prompt_dict.get(node_id)
        if not isinstance(node_data, dict):
            continue

        class_type = str(node_data.get("class_type", "Unknown"))
        meta_title = ""
        meta = node_data.get("_meta")
        if isinstance(meta, dict):
            meta_title = str(meta.get("title") or "").strip()

        title = title_map.get(str(node_id)) or meta_title or class_type
        raw_inputs = node_data.get("inputs", {})
        if not isinstance(raw_inputs, dict):
            raw_inputs = {}

        params: dict[str, Any] = {}
        links: dict[str, str] = {}

        cls_l = class_type.lower()
        title_l = title.lower()
        is_prompt_class = any(h in cls_l for h in PROMPT_CLASS_HINTS)
        is_prompt_title = any(h in title_l or h in title for h in PROMPT_TITLE_HINTS)

        # Sort node params: seeds first, prompts second, others after
        def _param_order(kv: tuple[str, Any]) -> tuple[int, str]:
            k = kv[0]
            if is_seed_key(k):
                return (0, k)
            if is_prompt_key(k):
                return (1, k)
            return (2, k)

        for key, val in sorted(raw_inputs.items(), key=_param_order):
            if _is_link(val):
                links[key] = f"#{val[0]}[{val[1]}]"
                continue

            params[key] = val

            if isinstance(val, str) and val.strip():
                key_l = key.lower()
                is_noise_key = key_l in NON_PROMPT_KEYS
                is_val_key = key_l in ("value", "string", "text", "str")
                if not is_noise_key and (
                    is_prompt_key(key)
                    or (is_prompt_class and (is_val_key or not is_noise_key))
                    or (is_prompt_title and is_val_key)
                ):
                    role = _classify_prompt_role(str(node_id), class_type, title, key, prompt_dict)
                    entry = {
                        "node_id": str(node_id),
                        "title": title,
                        "class_type": class_type,
                        "key": key,
                        "text": val.strip(),
                    }
                    if role == "positive":
                        positive_prompts.append(entry)
                    elif role == "negative":
                        negative_prompts.append(entry)
                    elif is_note_text(class_type, title, entry["text"], role=role):
                        notes.append(entry)
                    else:
                        other_prompts.append(entry)

        nodes_out.append(
            {
                "node_id": str(node_id),
                "title": title,
                "class_type": class_type,
                "params": params,
                "links": links,
            }
        )

    preview_parts: list[str] = []
    if positive_prompts:
        preview_parts = [p["text"] for p in positive_prompts[:2]]
    elif other_prompts:
        preview_parts = [p["text"] for p in other_prompts[:2]]
    summary_prompt = " | ".join(preview_parts).replace("\n", " ").strip()
    if len(summary_prompt) > 220:
        summary_prompt = summary_prompt[:220] + "…"

    result = {
        "positive_prompts": positive_prompts,
        "negative_prompts": negative_prompts,
        "other_prompts": other_prompts,
        "seeds": extract_seeds(nodes_out),
        "notes": notes,
        "nodes": nodes_out,
        "summary_prompt": summary_prompt,
        "node_count": len(nodes_out),
    }
    result["primary_node"] = extract_primary_node_name(result)
    return result


def _guess_media_kind(filename: str, raw_key: str) -> str:
    ext = os.path.splitext(filename.lower())[1] if "." in filename else ""
    if ext in (".mp4", ".webm", ".mov", ".mkv", ".avi"):
        return "videos"
    if ext == ".gif":
        return "gifs"
    if ext in (".mp3", ".wav", ".flac", ".ogg", ".m4a"):
        return "audio"
    return raw_key


def extract_outputs(outputs_dict: dict[str, Any] | None) -> list[dict[str, Any]]:
    results: list[dict[str, Any]] = []
    outputs_dict = _unwrap_outputs_dict(outputs_dict)
    if not isinstance(outputs_dict, dict):
        return results

    media_keys = ("images", "gifs", "videos", "audio")
    seen: set[tuple[str, str, str, str]] = set()
    for node_id, node_out in outputs_dict.items():
        if not isinstance(node_out, dict):
            continue
        # Some ComfyUI nodes wrap outputs under "ui"
        candidate_dicts = [node_out]
        ui_sub = node_out.get("ui")
        if isinstance(ui_sub, dict):
            candidate_dicts.append(ui_sub)

        for cdict in candidate_dicts:
            for mkey in media_keys:
                items = cdict.get(mkey)
                if not isinstance(items, list):
                    continue
                for item in items:
                    if not isinstance(item, dict):
                        continue
                    filename = item.get("filename")
                    if not filename:
                        continue
                    fn_str = str(filename)
                    sub_str = str(item.get("subfolder", ""))
                    type_str = str(item.get("type", "output"))
                    kind = _guess_media_kind(fn_str, mkey)
                    sig = (str(node_id), fn_str, sub_str, type_str)
                    if sig in seen:
                        continue
                    seen.add(sig)
                    results.append(
                        {
                            "node_id": str(node_id),
                            "kind": kind,
                            "filename": fn_str,
                            "subfolder": sub_str,
                            "type": type_str,
                        }
                    )
    return results
