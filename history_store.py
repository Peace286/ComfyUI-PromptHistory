"""
Thread-safe SQLite + per-run JSON persistence layer for ComfyUI-PromptHistory.
JSON field order: prompt texts first -> seeds -> outputs/nodes/metadata.
"""

from __future__ import annotations

import importlib.util as _ilu
import json
import os
import re
import shutil
import sqlite3
import threading
import time
from datetime import datetime
from typing import Any

try:
    from .parser import extract_seeds, is_note_text, sanitize_filename_part
except Exception:
    _p_spec = _ilu.spec_from_file_location(
        "_ph_parser_local",
        os.path.join(os.path.dirname(os.path.abspath(__file__)), "parser.py"),
    )
    _p_mod = _ilu.module_from_spec(_p_spec)
    _p_spec.loader.exec_module(_p_mod)
    extract_seeds = _p_mod.extract_seeds
    is_note_text = _p_mod.is_note_text
    sanitize_filename_part = _p_mod.sanitize_filename_part


class HistoryStore:
    def __init__(self, db_path: str) -> None:
        self.db_path = os.path.abspath(db_path)
        self.records_dir = os.path.join(os.path.dirname(self.db_path), "records")
        self.thumbs_dir = os.path.join(os.path.dirname(self.db_path), "thumbnails")
        os.makedirs(os.path.dirname(self.db_path), exist_ok=True)
        os.makedirs(self.records_dir, exist_ok=True)
        os.makedirs(self.thumbs_dir, exist_ok=True)
        self._lock = threading.RLock()
        self._init_db()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path, timeout=30.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        return conn

    def _init_db(self) -> None:
        with self._lock:
            with self._connect() as conn:
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS runs (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        prompt_id TEXT UNIQUE NOT NULL,
                        created_at REAL NOT NULL,
                        created_iso TEXT NOT NULL,
                        finished_at REAL,
                        duration_sec REAL,
                        status TEXT NOT NULL DEFAULT 'queued',
                        is_favorite INTEGER NOT NULL DEFAULT 0,
                        error_message TEXT,
                        summary_prompt TEXT NOT NULL DEFAULT '',
                        node_count INTEGER NOT NULL DEFAULT 0,
                        workflow_name TEXT NOT NULL DEFAULT 'workflow',
                        primary_node TEXT NOT NULL DEFAULT 'node',
                        record_file TEXT NOT NULL DEFAULT '',
                        runtime_texts_json TEXT NOT NULL DEFAULT '[]',
                        positive_json TEXT NOT NULL DEFAULT '[]',
                        negative_json TEXT NOT NULL DEFAULT '[]',
                        other_json TEXT NOT NULL DEFAULT '[]',
                        seeds_json TEXT NOT NULL DEFAULT '[]',
                        notes_json TEXT NOT NULL DEFAULT '[]',
                        nodes_json TEXT NOT NULL DEFAULT '[]',
                        prompt_json TEXT NOT NULL DEFAULT '{}',
                        workflow_json TEXT,
                        outputs_json TEXT NOT NULL DEFAULT '[]',
                        search_text TEXT NOT NULL DEFAULT ''
                    )
                    """
                )
                existing_cols = {
                    row["name"] for row in conn.execute("PRAGMA table_info(runs)").fetchall()
                }
                migrations = {
                    "workflow_id": "TEXT NOT NULL DEFAULT ''",
                    "workflow_name": "TEXT NOT NULL DEFAULT 'workflow'",
                    "primary_node": "TEXT NOT NULL DEFAULT 'node'",
                    "record_file": "TEXT NOT NULL DEFAULT ''",
                    "runtime_texts_json": "TEXT NOT NULL DEFAULT '[]'",
                    "seeds_json": "TEXT NOT NULL DEFAULT '[]'",
                    "notes_json": "TEXT NOT NULL DEFAULT '[]'",
                    "is_favorite": "INTEGER NOT NULL DEFAULT 0",
                }
                for col, col_def in migrations.items():
                    if col not in existing_cols:
                        conn.execute(f"ALTER TABLE runs ADD COLUMN {col} {col_def}")

                conn.execute("CREATE INDEX IF NOT EXISTS idx_runs_created_at ON runs(created_at DESC)")
                conn.execute("CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status)")
                conn.execute("CREATE INDEX IF NOT EXISTS idx_runs_workflow_id ON runs(workflow_id)")
                # Best-effort backfill of workflow_id from stored workflow_json
                empty_rows = conn.execute(
                    "SELECT id, workflow_json FROM runs WHERE (workflow_id IS NULL OR workflow_id = '') AND workflow_json IS NOT NULL"
                ).fetchall()
                for er in empty_rows:
                    try:
                        wf_obj = json.loads(er["workflow_json"])
                        wf_id = str(wf_obj.get("id") or "").strip() if isinstance(wf_obj, dict) else ""
                        if wf_id:
                            conn.execute("UPDATE runs SET workflow_id = ? WHERE id = ?", (wf_id, er["id"]))
                    except Exception:
                        pass
                conn.commit()

    @staticmethod
    def build_record_filename(
        workflow_name: str,
        primary_node: str,
        created_at: float,
        prompt_id: str,
    ) -> str:
        wf_part = sanitize_filename_part(workflow_name, fallback="workflow", max_len=40)
        node_part = sanitize_filename_part(primary_node, fallback="node", max_len=40)
        ts_part = datetime.fromtimestamp(created_at).strftime("%Y%m%d_%H%M%S")
        short_id = sanitize_filename_part(str(prompt_id)[:8], fallback="run", max_len=12)
        return f"{wf_part}_{node_part}_{ts_part}_{short_id}.json"

    def _write_record_file(self, filename: str, payload: dict[str, Any]) -> None:
        if not filename:
            return
        os.makedirs(self.records_dir, exist_ok=True)
        path = os.path.join(self.records_dir, filename)
        tmp_path = path + ".tmp"
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, indent=2)
        os.replace(tmp_path, path)

    @staticmethod
    def _build_search_text(
        parsed: dict[str, Any],
        prompt_id: str,
        workflow_name: str,
        primary_node: str,
        record_file: str,
        runtime_texts: list[dict[str, Any]] | None = None,
    ) -> str:
        parts = [prompt_id, workflow_name, primary_node, record_file]
        for rt in (runtime_texts or []):
            parts.append(str(rt.get("text", "")))
            parts.append(str(rt.get("title", "")))
        for group_key in ("positive_prompts", "negative_prompts", "other_prompts", "notes"):
            for item in parsed.get(group_key, []):
                parts.append(str(item.get("text", "")))
                parts.append(str(item.get("title", "")))
        for s in parsed.get("seeds", []):
            parts.append(str(s.get("value", "")))
        for node in parsed.get("nodes", []):
            parts.append(str(node.get("class_type", "")))
            parts.append(str(node.get("title", "")))
            for k, v in (node.get("params") or {}).items():
                parts.append(f"{k}:{v}")
        return " \n ".join(parts).lower()

    def record_queued(
        self,
        prompt_id: str,
        prompt_dict: dict[str, Any],
        workflow: dict[str, Any] | None,
        parsed: dict[str, Any],
        workflow_name: str = "workflow",
        workflow_id: str = "",
        created_at: float | None = None,
    ) -> str:
        ts = created_at if created_at is not None else time.time()
        iso = datetime.fromtimestamp(ts).strftime("%Y-%m-%d %H:%M:%S")
        primary_node = str(parsed.get("primary_node") or "node")
        wf_name = str(workflow_name or "workflow").strip() or "workflow"
        wf_id = str(workflow_id or "").strip()
        if not wf_id and isinstance(workflow, dict):
            wf_id = str(workflow.get("id") or "").strip()
        seeds = parsed.get("seeds")
        if not isinstance(seeds, list):
            seeds = extract_seeds(parsed.get("nodes", []))
        record_file = self.build_record_filename(wf_name, primary_node, ts, prompt_id)
        search_text = self._build_search_text(parsed, prompt_id, wf_name, primary_node, record_file)

        with self._lock:
            with self._connect() as conn:
                conn.execute(
                    """
                    INSERT INTO runs (
                        prompt_id, created_at, created_iso, status,
                        summary_prompt, node_count,
                        workflow_id, workflow_name, primary_node, record_file,
                        runtime_texts_json, positive_json, negative_json, other_json,
                        seeds_json, notes_json, nodes_json,
                        prompt_json, workflow_json, search_text
                    )
                    VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(prompt_id) DO UPDATE SET
                        summary_prompt = excluded.summary_prompt,
                        node_count = excluded.node_count,
                        workflow_id = excluded.workflow_id,
                        workflow_name = excluded.workflow_name,
                        primary_node = excluded.primary_node,
                        record_file = excluded.record_file,
                        positive_json = excluded.positive_json,
                        negative_json = excluded.negative_json,
                        other_json = excluded.other_json,
                        seeds_json = excluded.seeds_json,
                        notes_json = excluded.notes_json,
                        nodes_json = excluded.nodes_json,
                        prompt_json = excluded.prompt_json,
                        workflow_json = excluded.workflow_json,
                        search_text = excluded.search_text
                    """,
                    (
                        prompt_id,
                        ts,
                        iso,
                        parsed.get("summary_prompt", ""),
                        int(parsed.get("node_count", 0)),
                        wf_id,
                        wf_name,
                        primary_node,
                        record_file,
                        json.dumps(parsed.get("positive_prompts", []), ensure_ascii=False),
                        json.dumps(parsed.get("negative_prompts", []), ensure_ascii=False),
                        json.dumps(parsed.get("other_prompts", []), ensure_ascii=False),
                        json.dumps(seeds, ensure_ascii=False),
                        json.dumps(parsed.get("notes", []), ensure_ascii=False),
                        json.dumps(parsed.get("nodes", []), ensure_ascii=False),
                        json.dumps(prompt_dict, ensure_ascii=False),
                        json.dumps(workflow, ensure_ascii=False) if workflow is not None else None,
                        search_text,
                    ),
                )
                conn.commit()

            try:
                # Ordered JSON: prompts first -> seeds -> metadata/nodes
                self._write_record_file(
                    record_file,
                    {
                        "seeds": seeds,
                        "runtime_texts": [],
                        "positive_prompts": parsed.get("positive_prompts", []),
                        "negative_prompts": parsed.get("negative_prompts", []),
                        "other_prompts": parsed.get("other_prompts", []),
                        "notes": parsed.get("notes", []),
                        "prompt_id": prompt_id,
                        "workflow_id": wf_id,
                        "created_at": ts,
                        "created_iso": iso,
                        "status": "queued",
                        "workflow_name": wf_name,
                        "primary_node": primary_node,
                        "record_file": record_file,
                        "summary_prompt": parsed.get("summary_prompt", ""),
                        "node_count": int(parsed.get("node_count", 0)),
                        "outputs": [],
                        "nodes": parsed.get("nodes", []),
                        "prompt": prompt_dict,
                        "workflow": workflow,
                    },
                )
            except Exception:
                pass
        return record_file

    def mark_finished(
        self,
        prompt_id: str,
        status: str,
        outputs: list[dict[str, Any]] | None = None,
        runtime_texts: list[dict[str, Any]] | None = None,
        error_message: str | None = None,
        finished_at: float | None = None,
    ) -> None:
        end_ts = finished_at if finished_at is not None else time.time()
        rt_list = runtime_texts or []
        with self._lock:
            with self._connect() as conn:
                row = conn.execute(
                    "SELECT created_at, record_file, search_text FROM runs WHERE prompt_id = ?",
                    (prompt_id,),
                ).fetchone()
                if not row:
                    return
                duration = max(0.0, round(end_ts - float(row["created_at"]), 2))
                new_search = row["search_text"] or ""
                if rt_list:
                    extra_rt = " \n ".join(str(x.get("text", "")).lower() for x in rt_list)
                    new_search = f"{new_search} \n {extra_rt}"
                if outputs:
                    extra_out = " \n ".join(
                        f"{str(o.get('subfolder', ''))}/{str(o.get('filename', ''))}".strip("/").lower()
                        for o in outputs
                    )
                    new_search = f"{new_search} \n {extra_out}"
                conn.execute(
                    """
                    UPDATE runs
                    SET status = ?,
                        finished_at = ?,
                        duration_sec = ?,
                        outputs_json = ?,
                        runtime_texts_json = ?,
                        error_message = ?,
                        search_text = ?
                    WHERE prompt_id = ?
                    """,
                    (
                        status,
                        end_ts,
                        duration,
                        json.dumps(outputs or [], ensure_ascii=False),
                        json.dumps(rt_list, ensure_ascii=False),
                        error_message,
                        new_search,
                        prompt_id,
                    ),
                )
                conn.commit()
                record_file = row["record_file"]

            if record_file:
                full = self.get_run(prompt_id)
                if full is not None:
                    try:
                        self._write_record_file(record_file, full)
                    except Exception:
                        pass

    @staticmethod
    def _parse_datetime_bound(val: str, is_end: bool = False) -> float | None:
        s = (val or "").strip()
        if not s:
            return None
        s = s.replace("T", " ")
        formats = [
            ("%Y-%m-%d %H:%M:%S", False),
            ("%Y-%m-%d %H:%M", False),
            ("%Y-%m-%d", True),
        ]
        for fmt, date_only in formats:
            try:
                dt = datetime.strptime(s, fmt)
                if date_only and is_end:
                    dt = dt.replace(hour=23, minute=59, second=59, microsecond=999999)
                return dt.timestamp()
            except ValueError:
                continue
        return None

    @staticmethod
    def _is_generic_workflow_name(name: str) -> bool:
        low = str(name or "").strip().lower()
        if not low or low in ("workflow", "unsaved workflow", "comfyui"):
            return True
        if re.match(r"^unsaved workflow(\s*\(\d+\))?$", low):
            return True
        return False

    def _rewrite_snapshot_workflow_name(self, record_file: str, new_name: str) -> None:
        if not record_file:
            return
        full_path = os.path.join(self.records_dir, record_file)
        if not os.path.isfile(full_path):
            return
        try:
            with open(full_path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict):
                data["workflow_name"] = new_name
                tmp_path = full_path + ".tmp"
                with open(tmp_path, "w", encoding="utf-8") as f:
                    json.dump(data, f, ensure_ascii=False, indent=2)
                os.replace(tmp_path, full_path)
        except Exception:
            pass

    def rename_workflow(
        self,
        new_name: str,
        *,
        mode: str = "single",
        run_id: str | int | None = None,
        workflow_id: str | None = None,
        old_name: str | None = None,
        ignore_generic: bool = False,
    ) -> dict[str, Any]:
        clean_name = str(new_name or "").strip()
        if not clean_name:
            return {"updated": 0, "workflow_name": ""}
        if ignore_generic and self._is_generic_workflow_name(clean_name):
            return {"updated": 0, "workflow_name": clean_name, "skipped": True}

        clean_low = clean_name.lower()
        affected: list[tuple[int, str, str, str]] = []
        with self._lock:
            with self._connect() as conn:
                if mode == "by_id" and workflow_id:
                    wf_id = str(workflow_id).strip()
                    rows = conn.execute(
                        "SELECT id, workflow_name, record_file, search_text FROM runs WHERE workflow_id = ? AND workflow_name != ?",
                        (wf_id, clean_name),
                    ).fetchall()
                elif mode == "by_name" and old_name is not None:
                    rows = conn.execute(
                        "SELECT id, workflow_name, record_file, search_text FROM runs WHERE workflow_name = ?",
                        (str(old_name),),
                    ).fetchall()
                elif run_id is not None:
                    if str(run_id).isdigit():
                        rows = conn.execute(
                            "SELECT id, workflow_name, record_file, search_text FROM runs WHERE id = ? OR prompt_id = ?",
                            (int(run_id), str(run_id)),
                        ).fetchall()
                    else:
                        rows = conn.execute(
                            "SELECT id, workflow_name, record_file, search_text FROM runs WHERE prompt_id = ?",
                            (str(run_id),),
                        ).fetchall()
                else:
                    rows = []

                for r in rows:
                    st = str(r["search_text"] or "")
                    if clean_low not in st.lower():
                        st = f"{st} \n {clean_low}".strip()
                    conn.execute(
                        "UPDATE runs SET workflow_name = ?, search_text = ? WHERE id = ?",
                        (clean_name, st, int(r["id"])),
                    )
                    affected.append((int(r["id"]), str(r["workflow_name"] or ""), str(r["record_file"] or ""), clean_name))
                if affected:
                    conn.commit()

        for _rid, _old, rec_file, updated_name in affected:
            self._rewrite_snapshot_workflow_name(rec_file, updated_name)
        return {"updated": len(affected), "workflow_name": clean_name}

    def list_workflows(self) -> list[dict[str, Any]]:
        with self._lock:
            with self._connect() as conn:
                rows = conn.execute(
                    """
                    SELECT COALESCE(NULLIF(workflow_name, ''), 'workflow') AS wf_name, COUNT(*) AS cnt
                    FROM runs
                    GROUP BY wf_name
                    ORDER BY cnt DESC, wf_name ASC
                    """
                ).fetchall()
        return [{"name": str(r["wf_name"]), "count": int(r["cnt"])} for r in rows]

    def copy_to(self, target_store: "HistoryStore") -> int:
        if os.path.abspath(self.db_path) == os.path.abspath(target_store.db_path):
            return 0
        copied = 0
        with self._lock:
            with self._connect() as conn:
                rows = conn.execute("SELECT * FROM runs ORDER BY id ASC").fetchall()
                col_names = [d[0] for d in conn.execute("SELECT * FROM runs LIMIT 0").description]
        with target_store._lock:
            with target_store._connect() as dst:
                cols_no_id = [c for c in col_names if c != "id"]
                placeholders = ", ".join(["?"] * len(cols_no_id))
                col_sql = ", ".join(cols_no_id)
                for r in rows:
                    vals = [r[c] for c in cols_no_id]
                    cur = dst.execute(
                        f"INSERT OR IGNORE INTO runs ({col_sql}) VALUES ({placeholders})",
                        vals,
                    )
                    if cur.rowcount > 0:
                        copied += 1
                dst.commit()
        # Copy snapshot JSON files
        if os.path.isdir(self.records_dir):
            os.makedirs(target_store.records_dir, exist_ok=True)
            for fname in os.listdir(self.records_dir):
                src_f = os.path.join(self.records_dir, fname)
                dst_f = os.path.join(target_store.records_dir, fname)
                if os.path.isfile(src_f) and not os.path.exists(dst_f):
                    try:
                        shutil.copy2(src_f, dst_f)
                    except Exception:
                        pass
        # Copy cached thumbnail files
        if os.path.isdir(self.thumbs_dir):
            os.makedirs(target_store.thumbs_dir, exist_ok=True)
            for fname in os.listdir(self.thumbs_dir):
                src_f = os.path.join(self.thumbs_dir, fname)
                dst_f = os.path.join(target_store.thumbs_dir, fname)
                if os.path.isfile(src_f) and not os.path.exists(dst_f):
                    try:
                        shutil.copy2(src_f, dst_f)
                    except Exception:
                        pass
        return copied

    @staticmethod
    def _safe_thumb_prefix(prompt_id: str) -> str:
        return re.sub(r"[^a-zA-Z0-9_-]", "_", str(prompt_id or "").strip())[:64]

    def _delete_thumbs_for_prompt_ids(self, prompt_ids: list[str]) -> int:
        if not prompt_ids or not os.path.isdir(self.thumbs_dir):
            return 0
        patterns = [
            re.compile(r"^" + re.escape(p) + r"_[0-9a-f]{12}\.webp$")
            for p in {self._safe_thumb_prefix(pid) for pid in prompt_ids if pid}
            if p
        ]
        if not patterns:
            return 0
        removed = 0
        for fname in os.listdir(self.thumbs_dir):
            if any(pat.match(fname) for pat in patterns):
                full_path = os.path.join(self.thumbs_dir, fname)
                if os.path.isfile(full_path):
                    try:
                        os.remove(full_path)
                        removed += 1
                    except Exception:
                        pass
        return removed

    def set_favorite(self, run_id_or_prompt_id: str | int, is_favorite: bool) -> bool:
        val = 1 if is_favorite else 0
        with self._lock:
            with self._connect() as conn:
                if str(run_id_or_prompt_id).isdigit():
                    cur = conn.execute(
                        "UPDATE runs SET is_favorite = ? WHERE id = ? OR prompt_id = ?",
                        (val, int(run_id_or_prompt_id), str(run_id_or_prompt_id)),
                    )
                else:
                    cur = conn.execute(
                        "UPDATE runs SET is_favorite = ? WHERE prompt_id = ?",
                        (val, str(run_id_or_prompt_id)),
                    )
                conn.commit()
                return cur.rowcount > 0

    def _delete_rows_and_files(self, rows: list[sqlite3.Row]) -> int:
        if not rows:
            return 0
        ids = [int(r["id"]) for r in rows]
        prompt_ids = [str(r["prompt_id"] or "") for r in rows if "prompt_id" in r.keys()]
        rec_files = [str(r["record_file"] or "") for r in rows]
        placeholders = ", ".join(["?"] * len(ids))
        with self._lock:
            with self._connect() as conn:
                cur = conn.execute(f"DELETE FROM runs WHERE id IN ({placeholders})", ids)
                conn.commit()
                removed = cur.rowcount
        for rf in rec_files:
            if not rf:
                continue
            full_path = os.path.join(self.records_dir, rf)
            if os.path.isfile(full_path):
                try:
                    os.remove(full_path)
                except Exception:
                    pass
        self._delete_thumbs_for_prompt_ids(prompt_ids)
        return removed

    def cleanup_records(
        self,
        older_than_days: int | None = None,
        failed_only: bool = False,
        failed_older_than_days: int | None = None,
        protect_favorites: bool = True,
    ) -> dict[str, int]:
        """Remove old or failed/interrupted records while optionally protecting favorites."""
        removed_old = 0
        removed_failed = 0
        now = time.time()
        fav_sql = " AND COALESCE(is_favorite, 0) = 0" if protect_favorites else ""

        if failed_only:
            where = "status IN ('error', 'interrupted')" + fav_sql
            params: list[Any] = []
            if failed_older_than_days is not None and int(failed_older_than_days) > 0:
                cutoff = now - int(failed_older_than_days) * 86400.0
                where += " AND created_at < ?"
                params.append(cutoff)
            with self._lock:
                with self._connect() as conn:
                    rows = conn.execute(f"SELECT id, prompt_id, record_file FROM runs WHERE {where}", params).fetchall()
            removed_failed = self._delete_rows_and_files(rows)

        if older_than_days is not None and int(older_than_days) > 0:
            cutoff = now - int(older_than_days) * 86400.0
            where = "created_at < ?" + fav_sql
            with self._lock:
                with self._connect() as conn:
                    rows = conn.execute(f"SELECT id, prompt_id, record_file FROM runs WHERE {where}", (cutoff,)).fetchall()
            removed_old = self._delete_rows_and_files(rows)

        return {
            "removed_old": removed_old,
            "removed_failed": removed_failed,
            "removed_total": removed_old + removed_failed,
        }

    def list_runs(
        self,
        query: str = "",
        status: str = "",
        workflow: str = "",
        date_from: str = "",
        date_to: str = "",
        favorite_only: bool = False,
        limit: int = 50,
        offset: int = 0,
    ) -> dict[str, Any]:
        limit = max(1, min(int(limit), 200))
        offset = max(0, int(offset))

        where_clauses: list[str] = []
        params: list[Any] = []

        if status and status != "all":
            where_clauses.append("status = ?")
            params.append(status)

        if favorite_only:
            where_clauses.append("COALESCE(is_favorite, 0) = 1")

        wf = (workflow or "").strip()
        if wf and wf != "all":
            where_clauses.append("workflow_name = ?")
            params.append(wf)

        ts_from = self._parse_datetime_bound(date_from, is_end=False)
        if ts_from is not None:
            where_clauses.append("created_at >= ?")
            params.append(ts_from)

        ts_to = self._parse_datetime_bound(date_to, is_end=True)
        if ts_to is not None:
            where_clauses.append("created_at <= ?")
            params.append(ts_to)

        q = query.strip().lower()
        if q:
            for token in q.split():
                where_clauses.append("search_text LIKE ?")
                params.append(f"%{token}%")

        where_sql = f"WHERE {' AND '.join(where_clauses)}" if where_clauses else ""

        with self._lock:
            with self._connect() as conn:
                total_row = conn.execute(
                    f"SELECT COUNT(*) AS cnt FROM runs {where_sql}",
                    params,
                ).fetchone()
                total = int(total_row["cnt"]) if total_row else 0

                rows = conn.execute(
                    f"""
                    SELECT
                        id, prompt_id, created_at, created_iso, finished_at,
                        duration_sec, status, COALESCE(is_favorite, 0) AS is_favorite, error_message, summary_prompt,
                        node_count, COALESCE(workflow_id, '') AS workflow_id, workflow_name, primary_node, record_file, outputs_json
                    FROM runs
                    {where_sql}
                    ORDER BY created_at DESC, id DESC
                    LIMIT ? OFFSET ?
                    """,
                    [*params, limit, offset],
                ).fetchall()

        items: list[dict[str, Any]] = []
        for r in rows:
            try:
                outputs = json.loads(r["outputs_json"] or "[]")
            except Exception:
                outputs = []
            items.append(
                {
                    "id": r["id"],
                    "prompt_id": r["prompt_id"],
                    "created_at": r["created_at"],
                    "created_iso": r["created_iso"],
                    "finished_at": r["finished_at"],
                    "duration_sec": r["duration_sec"],
                    "status": r["status"],
                    "is_favorite": bool(r["is_favorite"]),
                    "error_message": r["error_message"],
                    "summary_prompt": r["summary_prompt"],
                    "node_count": r["node_count"],
                    "workflow_id": str(r["workflow_id"] if "workflow_id" in r.keys() else "") or "",
                    "workflow_name": r["workflow_name"] or "workflow",
                    "primary_node": r["primary_node"] or "node",
                    "record_file": r["record_file"] or "",
                    "outputs": outputs,
                }
            )
        return {
            "items": items,
            "total": total,
            "limit": limit,
            "offset": offset,
            "db_path": self.db_path,
            "records_dir": self.records_dir,
            "thumbs_dir": self.thumbs_dir,
        }

    def get_run(self, run_id_or_prompt_id: str | int) -> dict[str, Any] | None:
        with self._lock:
            with self._connect() as conn:
                if str(run_id_or_prompt_id).isdigit():
                    row = conn.execute(
                        "SELECT * FROM runs WHERE id = ? OR prompt_id = ?",
                        (int(run_id_or_prompt_id), str(run_id_or_prompt_id)),
                    ).fetchone()
                else:
                    row = conn.execute(
                        "SELECT * FROM runs WHERE prompt_id = ?",
                        (str(run_id_or_prompt_id),),
                    ).fetchone()
        if not row:
            return None

        def _loads(val: str | None, fallback: Any) -> Any:
            if not val:
                return fallback
            try:
                return json.loads(val)
            except Exception:
                return fallback

        nodes = _loads(row["nodes_json"], [])
        seeds = _loads(row["seeds_json"] if "seeds_json" in row.keys() else "[]", [])
        if not seeds and nodes:
            seeds = extract_seeds(nodes)
        runtime_texts = _loads(row["runtime_texts_json"] if "runtime_texts_json" in row.keys() else "[]", [])

        # Ordered dict: prompts first -> seeds -> metadata/outputs/nodes/workflow
        raw_other = _loads(row["other_json"], [])
        saved_notes = _loads(row["notes_json"] if "notes_json" in row.keys() else "[]", [])
        # Auto-separate note-like items from older records on read
        other_prompts = []
        notes = list(saved_notes)
        seen_notes = {(str(x.get("node_id", "")), str(x.get("text", ""))) for x in notes}
        for item in raw_other:
            if is_note_text(item.get("class_type", ""), item.get("title", ""), item.get("text", ""), role="other"):
                sig = (str(item.get("node_id", "")), str(item.get("text", "")))
                if sig not in seen_notes:
                    notes.append(item)
                    seen_notes.add(sig)
            else:
                other_prompts.append(item)

        return {
            "seeds": seeds,
            "runtime_texts": runtime_texts,
            "positive_prompts": _loads(row["positive_json"], []),
            "negative_prompts": _loads(row["negative_json"], []),
            "other_prompts": other_prompts,
            "notes": notes,
            "id": row["id"],
            "prompt_id": row["prompt_id"],
            "created_at": row["created_at"],
            "created_iso": row["created_iso"],
            "finished_at": row["finished_at"],
            "duration_sec": row["duration_sec"],
            "status": row["status"],
            "is_favorite": bool(row["is_favorite"] if "is_favorite" in row.keys() else 0),
            "error_message": row["error_message"],
            "summary_prompt": row["summary_prompt"],
            "node_count": row["node_count"],
            "workflow_id": str(row["workflow_id"] if "workflow_id" in row.keys() else "") or "",
            "workflow_name": row["workflow_name"] or "workflow",
            "primary_node": row["primary_node"] or "node",
            "record_file": row["record_file"] or "",
            "outputs": _loads(row["outputs_json"], []),
            "nodes": nodes,
            "prompt": _loads(row["prompt_json"], {}),
            "workflow": _loads(row["workflow_json"], None),
        }

    def delete_run(self, run_id_or_prompt_id: str | int) -> bool:
        with self._lock:
            with self._connect() as conn:
                if str(run_id_or_prompt_id).isdigit():
                    row = conn.execute(
                        "SELECT id, prompt_id, record_file FROM runs WHERE id = ? OR prompt_id = ?",
                        (int(run_id_or_prompt_id), str(run_id_or_prompt_id)),
                    ).fetchone()
                else:
                    row = conn.execute(
                        "SELECT id, prompt_id, record_file FROM runs WHERE prompt_id = ?",
                        (str(run_id_or_prompt_id),),
                    ).fetchone()
                if not row:
                    return False
                rec_file = row["record_file"]
                prompt_id = str(row["prompt_id"] or "")
                cur = conn.execute("DELETE FROM runs WHERE id = ?", (row["id"],))
                conn.commit()

            if rec_file:
                full_path = os.path.join(self.records_dir, rec_file)
                if os.path.isfile(full_path):
                    try:
                        os.remove(full_path)
                    except Exception:
                        pass
            self._delete_thumbs_for_prompt_ids([prompt_id])
            return cur.rowcount > 0

    def clear_all(self) -> int:
        with self._lock:
            with self._connect() as conn:
                rows = conn.execute("SELECT record_file FROM runs").fetchall()
                cur = conn.execute("DELETE FROM runs")
                conn.commit()
            for r in rows:
                rf = r["record_file"]
                if rf:
                    full_path = os.path.join(self.records_dir, rf)
                    if os.path.isfile(full_path):
                        try:
                            os.remove(full_path)
                        except Exception:
                            pass
            if os.path.isdir(self.thumbs_dir):
                for fname in os.listdir(self.thumbs_dir):
                    full_path = os.path.join(self.thumbs_dir, fname)
                    if os.path.isfile(full_path):
                        try:
                            os.remove(full_path)
                        except Exception:
                            pass
            return cur.rowcount

    def export_all(self, limit: int = 1000) -> list[dict[str, Any]]:
        limit = max(1, min(int(limit), 10000))
        with self._lock:
            with self._connect() as conn:
                rows = conn.execute(
                    "SELECT id FROM runs ORDER BY created_at DESC, id DESC LIMIT ?",
                    (limit,),
                ).fetchall()
        out = []
        for r in rows:
            item = self.get_run(r["id"])
            if item is not None:
                out.append(item)
        return out
