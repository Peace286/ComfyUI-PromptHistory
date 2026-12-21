import { LANGUAGES, getSavedLang, setSavedLang, t } from "./i18n.js";
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const CSS_URL = new URL("./history_panel.css", import.meta.url).href;
if (!document.querySelector(`link[href="${CSS_URL}"]`)) {
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = CSS_URL;
  document.head.appendChild(link);
}

const PIN_SEED_STORAGE_KEY = "comfyui_prompt_history_pin_seed_fixed";

function getPinSeedSetting() {
  try {
    const val = localStorage.getItem(PIN_SEED_STORAGE_KEY);
    return val === null ? true : val === "true";
  } catch {
    return true;
  }
}

function setPinSeedSetting(checked) {
  try {
    localStorage.setItem(PIN_SEED_STORAGE_KEY, checked ? "true" : "false");
  } catch {}
}

function isSeedWidgetName(name) {
  if (!name) return false;
  const n = String(name).toLowerCase();
  return n === "seed" || n === "noise_seed" || n === "rand_seed" || n === "random_seed" || n.endsWith("_seed");
}

function applyExecutedSeedsAsFixed(promptDict) {
  if (!promptDict || typeof promptDict !== "object") return 0;
  const graphNodes = app.graph?._nodes || [];
  let updatedCount = 0;

  for (const node of graphNodes) {
    const execNode = promptDict[String(node.id)];
    const execInputs = execNode?.inputs;
    if (!execInputs || typeof execInputs !== "object" || !Array.isArray(node.widgets)) continue;

    for (let i = 0; i < node.widgets.length; i++) {
      const w = node.widgets[i];
      if (!w || !isSeedWidgetName(w.name)) continue;

      const execVal = execInputs[w.name];
      let seedChanged = false;
      if (typeof execVal === "number" && Number.isFinite(execVal)) {
        w.value = execVal;
        seedChanged = true;
        if (typeof w.callback === "function") {
          try { w.callback(w.value, app.canvas, node); } catch {}
        }
      }

      // Check control_after_generate widget immediately following the seed widget
      const nextW = node.widgets[i + 1];
      let modeChanged = false;
      if (nextW && nextW.name === "control_after_generate" && nextW.value !== "fixed") {
        nextW.value = "fixed";
        modeChanged = true;
        if (typeof nextW.callback === "function") {
          try { nextW.callback(nextW.value, app.canvas, node); } catch {}
        }
      }

      if (seedChanged || modeChanged) updatedCount++;
    }
  }

  if (updatedCount > 0 && app.graph?.setDirtyCanvas) {
    app.graph.setDirtyCanvas(true, true);
  }
  return updatedCount;
}

const STATUS_LABELS = {
  success: "成功",
  error: "失败",
  queued: "运行中/排队",
  interrupted: "已中断",
};

function cleanWorkflowName(raw) {
  if (!raw) return "";
  let s = String(raw).trim();
  s = s.replace(/\s*-\s*ComfyUI\s*$/i, "");
  s = s.replace(/\\/g, "/").split("/").pop();
  s = s.replace(/\.json$/i, "");
  s = s.replace(/^\*\s*/, "").trim();
  if (!s) return "";
  return s;
}

function getActiveWorkflowName() {
  // 1. ComfyUI extensionManager / workflow store
  try {
    const wfStore = app.extensionManager?.workflow;
    const wf = wfStore?.activeWorkflow;
    for (const cand of [wf?.filename, wf?.name, wf?.path, wf?.key]) {
      const cleaned = cleanWorkflowName(cand);
      if (cleaned) return cleaned;
    }
  } catch {}

  // 2. Active workflow tab in DOM (ComfyUI 1.x modern frontend)
  try {
    const selectors = [
      '.workflow-tabs .workflow-tab.active .workflow-label',
      '.workflow-tabs .p-togglebutton-checked',
      '.workflow-tabs [aria-pressed="true"]',
      '.workflow-tabs [aria-selected="true"]',
      '.comfyui-workflow-tab.active',
    ];
    for (const sel of selectors) {
      const node = document.querySelector(sel);
      const txt = cleanWorkflowName(node?.textContent || node?.getAttribute?.("title"));
      if (txt) return txt;
    }
  } catch {}

  // 3. Browser tab title ("<WorkflowName> - ComfyUI")
  try {
    const titleName = cleanWorkflowName(document.title);
    if (titleName && titleName.toLowerCase() !== "comfyui") return titleName;
  } catch {}

  return "";
}

function getActiveWorkflowId() {
  try {
    const wf = app.extensionManager?.workflow?.activeWorkflow;
    if (wf?.id && typeof wf.id === "string") return wf.id.trim();
  } catch {}
  try {
    const gid = app.graph?.id;
    if (gid && typeof gid === "string") return gid.trim();
  } catch {}
  try {
    const h = String(window.location.hash || "").replace(/^#/, "").trim();
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(h)) return h;
  } catch {}
  return "";
}

function isGenericWorkflowName(name) {
  const low = String(name || "").trim().toLowerCase();
  if (!low || low === "workflow" || low === "unsaved workflow" || low === "comfyui") return true;
  return /^unsaved workflow(\s*\(\d+\))?$/.test(low);
}

const _lastSyncedWorkflowNames = new Map();
let _syncWatcherStarted = false;
function startWorkflowRenameWatcher(onSynced) {
  if (_syncWatcherStarted) return;
  _syncWatcherStarted = true;
  const tick = async () => {
    try {
      const wfId = getActiveWorkflowId();
      const wfName = getActiveWorkflowName();
      if (!wfId || !wfName || isGenericWorkflowName(wfName)) return;
      const prev = _lastSyncedWorkflowNames.get(wfId);
      if (prev === wfName) return;
      _lastSyncedWorkflowNames.set(wfId, wfName);
      const resp = await fetch("/prompt_history/sync_workflow_name", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workflow_id: wfId, workflow_name: wfName }),
      });
      if (resp.ok) {
        const data = await resp.json();
        if (data && data.updated > 0 && typeof onSynced === "function") onSynced(data);
      }
    } catch {}
  };
  setInterval(tick, 3000);
}

function installPromptWorkflowHooks() {
  if (!api) return;

  // Hook api.queuePrompt (primary path)
  if (typeof api.queuePrompt === "function" && !api._promptHistoryQueueWrapped) {
    const origQueuePrompt = api.queuePrompt.bind(api);
    api.queuePrompt = async function (number, promptData, ...rest) {
      try {
        const wfName = getActiveWorkflowName();
        if (wfName && promptData && typeof promptData === "object") {
          promptData.extra_data = promptData.extra_data || {};
          promptData.extra_data.prompt_history_workflow_name = wfName;
          const wfId = getActiveWorkflowId();
          if (wfId) promptData.extra_data.prompt_history_workflow_id = wfId;
          if (promptData.extra_data.extra_pnginfo) {
            promptData.extra_data.extra_pnginfo.workflow_name = wfName;
          }
        }
      } catch {}
      return origQueuePrompt(number, promptData, ...rest);
    };
    api._promptHistoryQueueWrapped = true;
  }

  // Backup hook on api.fetchApi for POST /prompt (handles newer frontend versions)
  if (typeof api.fetchApi === "function" && !api._promptHistoryFetchWrapped) {
    const origFetchApi = api.fetchApi.bind(api);
    api.fetchApi = async function (route, options, ...rest) {
      try {
        if (
          typeof route === "string" &&
          (route === "/prompt" || route.startsWith("/prompt?")) &&
          options &&
          typeof options.body === "string" &&
          String(options.method || "GET").toUpperCase() === "POST"
        ) {
          const wfName = getActiveWorkflowName();
          if (wfName) {
            const payload = JSON.parse(options.body);
            if (payload && typeof payload === "object") {
              payload.extra_data = payload.extra_data || {};
              if (!payload.extra_data.prompt_history_workflow_name) {
                payload.extra_data.prompt_history_workflow_name = wfName;
              }
              const wfId = getActiveWorkflowId();
              if (wfId && !payload.extra_data.prompt_history_workflow_id) {
                payload.extra_data.prompt_history_workflow_id = wfId;
              }
              if (payload.extra_data.extra_pnginfo && !payload.extra_data.extra_pnginfo.workflow_name) {
                payload.extra_data.extra_pnginfo.workflow_name = wfName;
              }
              options = { ...options, body: JSON.stringify(payload) };
            }
          }
        }
      } catch {}
      return origFetchApi(route, options, ...rest);
    };
    api._promptHistoryFetchWrapped = true;
  }
}

installPromptWorkflowHooks();

function showToast(msg, isError = false) {
  const el = document.createElement("div");
  el.className = "ph-toast";
  el.textContent = msg;
  if (isError) el.style.background = "#b62324";
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 2200);
}

async function copyText(text, label = "已复制") {
  try {
    await navigator.clipboard.writeText(text);
    showToast(label);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
    showToast(label);
  }
}

function appendHighlightedText(container, text, query) {
  const s = String(text ?? "");
  const tokens = String(query || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length || !s) {
    container.textContent = s;
    return;
  }
  const escaped = tokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const re = new RegExp(`(${escaped.join("|")})`, "gi");
  const parts = s.split(re);
  container.textContent = "";
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    if (i % 2 === 1) {
      const mark = document.createElement("mark");
      mark.className = "ph-hl";
      mark.textContent = part;
      container.appendChild(mark);
    } else {
      container.appendChild(document.createTextNode(part));
    }
  }
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function buildMediaUrl(out) {
  return `/view?filename=${encodeURIComponent(out.filename)}&subfolder=${encodeURIComponent(out.subfolder || "")}&type=${encodeURIComponent(out.type || "output")}`;
}

const HOTKEY_KEY = "comfyui_prompt_history_hotkey_v1";
const DEFAULT_HOTKEY = "Alt+H";
function getHotkeySetting() {
  try {
    const v = localStorage.getItem(HOTKEY_KEY);
    if (v && v.trim()) return v.trim();
  } catch {}
  return DEFAULT_HOTKEY;
}
function setHotkeySetting(hk) {
  const clean = String(hk || "").trim() || DEFAULT_HOTKEY;
  try { localStorage.setItem(HOTKEY_KEY, clean); } catch {}
  const fab = document.getElementById("ph-fab-btn");
  if (fab) fab.title = `打开运行历史（${clean}）`;
  return clean;
}
function formatKeyEvent(e) {
  const key = e.key;
  if (!key || ["Control", "Alt", "Shift", "Meta"].includes(key)) return "";
  const parts = [];
  if (e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  if (e.metaKey) parts.push("Meta");
  const kName = key.length === 1 ? key.toUpperCase() : key;
  parts.push(kName);
  return parts.join("+");
}
function matchesHotkey(e, hkStr) {
  const tokens = String(hkStr || DEFAULT_HOTKEY).split("+").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!tokens.length) return false;
  const mainKey = tokens[tokens.length - 1];
  const needCtrl = tokens.includes("ctrl") || tokens.includes("control");
  const needAlt = tokens.includes("alt");
  const needShift = tokens.includes("shift");
  const needMeta = tokens.includes("meta") || tokens.includes("cmd");
  if (!!e.ctrlKey !== needCtrl) return false;
  if (!!e.altKey !== needAlt) return false;
  if (!!e.shiftKey !== needShift) return false;
  if (!!e.metaKey !== needMeta) return false;
  return String(e.key || "").toLowerCase() === mainKey;
}

const THUMB_CFG_KEY = "comfyui_prompt_history_thumb_cfg_v1";
const DEFAULT_THUMB_CFG = { list_width: 256, detail_width: 640, list_box_w: 96, list_box_h: 72, pick_rule: "video_first" };
function normPickRule(v) {
  return (v === "first" || v === "last" || v === "video_first") ? v : "video_first";
}
function getThumbCfg() {
  try {
    const raw = JSON.parse(localStorage.getItem(THUMB_CFG_KEY) || "null");
    if (raw && typeof raw === "object") {
      return {
        list_width: Math.max(64, Math.min(1024, Number(raw.list_width) || 256)),
        detail_width: Math.max(128, Math.min(1600, Number(raw.detail_width) || 640)),
        list_box_w: Math.max(48, Math.min(240, Number(raw.list_box_w) || 96)),
        list_box_h: Math.max(48, Math.min(200, Number(raw.list_box_h) || 72)),
        pick_rule: normPickRule(raw.pick_rule),
      };
    }
  } catch {}
  return { ...DEFAULT_THUMB_CFG };
}
function setThumbCfg(cfg) {
  try { localStorage.setItem(THUMB_CFG_KEY, JSON.stringify(cfg)); } catch {}
}

const _mediaMetaCache = new Map();
async function fetchMediaMeta(out) {
  if (!out || !out.filename) return "";
  const key = `${out.type || "output"}|${out.subfolder || ""}|${out.filename}`;
  if (_mediaMetaCache.has(key)) return _mediaMetaCache.get(key);
  try {
    const url = `/prompt_history/media_meta?filename=${encodeURIComponent(out.filename)}&subfolder=${encodeURIComponent(out.subfolder || "")}&type=${encodeURIComponent(out.type || "output")}`;
    const resp = await fetch(url);
    if (!resp.ok) return "";
    const data = await resp.json();
    const lbl = String(data?.label || "");
    if (lbl) _mediaMetaCache.set(key, lbl);
    return lbl;
  } catch {
    return "";
  }
}

async function copyImageToClipboard(out) {
  if (!out || !out.filename) return;
  try {
    if (!navigator.clipboard || typeof ClipboardItem === "undefined") {
      throw new Error("当前浏览器环境不支持写入图片剪贴板（请使用 localhost 或 HTTPS）");
    }
    const resp = await fetch(buildMediaUrl(out));
    if (!resp.ok) throw new Error(`读取图片失败 (${resp.status})`);
    let blob = await resp.blob();
    if (blob.type !== "image/png") {
      const bmpUrl = URL.createObjectURL(blob);
      try {
        const imgEl = new Image();
        imgEl.crossOrigin = "anonymous";
        await new Promise((res, rej) => {
          imgEl.onload = res;
          imgEl.onerror = rej;
          imgEl.src = bmpUrl;
        });
        const canvas = document.createElement("canvas");
        canvas.width = imgEl.naturalWidth;
        canvas.height = imgEl.naturalHeight;
        canvas.getContext("2d").drawImage(imgEl, 0, 0);
        blob = await new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error("PNG 转换失败"))), "image/png"));
      } finally {
        URL.revokeObjectURL(bmpUrl);
      }
    }
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    showToast?.("已复制图片，可在工作流图像节点中按 Ctrl+V 粘贴");
  } catch (err) {
    showToast?.(`复制图片失败: ${err.message}`, true);
  }
}

function pickPrimaryMedia(outputs) {
  const media = (outputs || []).filter((o) => o && (o.kind === "images" || o.kind === "gifs" || o.kind === "videos"));
  if (!media.length) return null;
  const rule = getThumbCfg().pick_rule || "video_first";
  const finals = media.filter((o) => (o.type || "output") === "output");
  const pool = finals.length ? finals : media;
  if (rule === "first") return pool[0];
  if (rule === "last") return pool[pool.length - 1];
  const vids = pool.filter((o) => o.kind === "videos");
  if (vids.length) return vids[vids.length - 1];
  const imgs = pool.filter((o) => o.kind === "images" || o.kind === "gifs");
  if (imgs.length) return imgs[imgs.length - 1];
  return pool[pool.length - 1];
}

function buildThumbUrl(promptId, out, width = 256) {
  if (!out || out.kind === "gifs" || String(out.filename || "").toLowerCase().endsWith(".gif")) {
    return buildMediaUrl(out);
  }
  return `/prompt_history/thumb?prompt_id=${encodeURIComponent(promptId || "")}&filename=${encodeURIComponent(out.filename)}&subfolder=${encodeURIComponent(out.subfolder || "")}&type=${encodeURIComponent(out.type || "output")}&w=${width}`;
}

function openMediaLightbox(out) {
  const url = buildMediaUrl(out);
  const lb = el("div", "ph-lightbox");
  lb.addEventListener("click", () => lb.remove());
  if (out.kind === "videos") {
    const v = document.createElement("video");
    v.src = url;
    v.controls = true;
    v.autoplay = true;
    v.loop = true;
    v.addEventListener("click", (e) => e.stopPropagation());
    lb.appendChild(v);
  } else {
    const img = document.createElement("img");
    img.src = url;
    img.alt = out.filename || "";
    lb.appendChild(img);
  }
  document.body.appendChild(lb);
}


// Custom lightweight dark-theme date/time picker (avoids browser mixed-locale yyyy/mm/日 native inputs)
let _activeCalPopup = null;
function closeDatePicker() {
  if (_activeCalPopup) {
    _activeCalPopup.remove();
    _activeCalPopup = null;
  }
}
document.addEventListener("mousedown", (e) => {
  if (_activeCalPopup && !_activeCalPopup.contains(e.target) && !e.target.dataset?.phDateTrigger) {
    closeDatePicker();
  }
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeDatePicker();
});

function openDatePicker(anchorEl, opts) {
  const { withTime = false, defaultHour = 0, defaultMin = 0, lang = "zh-CN", value = "", onChange } = opts;
  closeDatePicker();
  const tr = (k) => t(lang, k);
  const pad2 = (n) => String(n).padStart(2, "0");
  const now = new Date();

  let selY = now.getFullYear(), selM = now.getMonth(), selD = null;
  let hh = defaultHour, mm = defaultMin;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(value || "");
  if (m) {
    selY = Number(m[1]);
    selM = Number(m[2]) - 1;
    selD = Number(m[3]);
    if (m[4] !== undefined) hh = Number(m[4]);
    if (m[5] !== undefined) mm = Number(m[5]);
  }
  let viewY = selY, viewM = selM;

  const pop = document.createElement("div");
  pop.className = "ph-cal-popup";
  Object.assign(pop.style, {
    position: "fixed",
    zIndex: "100001",
    background: "#161b22",
    border: "1px solid #30363d",
    borderRadius: "8px",
    boxShadow: "0 10px 28px rgba(0,0,0,0.55)",
    padding: "10px",
    width: "242px",
    color: "#c9d1d9",
    fontSize: "12px",
    userSelect: "none",
  });

  const rect = anchorEl.getBoundingClientRect();
  let left = rect.left;
  let top = rect.bottom + 4;
  if (left + 250 > window.innerWidth) left = Math.max(8, window.innerWidth - 252);
  if (top + (withTime ? 305 : 265) > window.innerHeight) top = Math.max(8, rect.top - (withTime ? 305 : 265));
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;

  const emit = (closeAfter = true) => {
    if (selD === null) return;
    const base = `${selY}-${pad2(selM + 1)}-${pad2(selD)}`;
    onChange(withTime ? `${base}T${pad2(hh)}:${pad2(mm)}` : base);
    if (closeAfter) closeDatePicker();
  };

  const render = () => {
    pop.innerHTML = "";
    const head = document.createElement("div");
    Object.assign(head.style, { display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "8px" });
    const prevBtn = document.createElement("button");
    prevBtn.type = "button";
    prevBtn.className = "ph-btn";
    prevBtn.textContent = "‹";
    prevBtn.style.padding = "2px 8px";
    prevBtn.onclick = () => { viewM--; if (viewM < 0) { viewM = 11; viewY--; } render(); };
    const title = document.createElement("strong");
    title.textContent = `${viewY}-${pad2(viewM + 1)}`;
    const nextBtn = document.createElement("button");
    nextBtn.type = "button";
    nextBtn.className = "ph-btn";
    nextBtn.textContent = "›";
    nextBtn.style.padding = "2px 8px";
    nextBtn.onclick = () => { viewM++; if (viewM > 11) { viewM = 0; viewY++; } render(); };
    head.appendChild(prevBtn);
    head.appendChild(title);
    head.appendChild(nextBtn);
    pop.appendChild(head);

    const grid = document.createElement("div");
    Object.assign(grid.style, { display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: "2px", textAlign: "center" });
    for (const wd of tr("calWeekdays").split(",")) {
      const w = document.createElement("div");
      w.textContent = wd;
      Object.assign(w.style, { fontSize: "11px", color: "#8b949e", padding: "2px 0" });
      grid.appendChild(w);
    }
    const firstDow = new Date(viewY, viewM, 1).getDay();
    const daysInMonth = new Date(viewY, viewM + 1, 0).getDate();
    for (let i = 0; i < firstDow; i++) grid.appendChild(document.createElement("div"));
    for (let d = 1; d <= daysInMonth; d++) {
      const cell = document.createElement("button");
      cell.type = "button";
      cell.textContent = String(d);
      const isSel = selD === d && selY === viewY && selM === viewM;
      const isToday = d === now.getDate() && viewM === now.getMonth() && viewY === now.getFullYear();
      Object.assign(cell.style, {
        border: isToday ? "1px solid #58a6ff" : "1px solid transparent",
        borderRadius: "4px",
        padding: "4px 0",
        cursor: "pointer",
        background: isSel ? "#1f6feb" : "transparent",
        color: isSel ? "#fff" : "#c9d1d9",
        fontSize: "12px",
      });
      cell.onmouseenter = () => { if (!isSel) cell.style.background = "#21262d"; };
      cell.onmouseleave = () => { if (!isSel) cell.style.background = "transparent"; };
      cell.onclick = () => {
        selY = viewY; selM = viewM; selD = d;
        if (!withTime) emit(true);
        else render();
      };
      grid.appendChild(cell);
    }
    pop.appendChild(grid);

    if (withTime) {
      const trow = document.createElement("div");
      Object.assign(trow.style, { display: "flex", alignItems: "center", justifyContent: "center", gap: "6px", marginTop: "8px", paddingTop: "8px", borderTop: "1px solid #30363d" });
      const tlbl = document.createElement("span");
      tlbl.textContent = tr("calTime");
      tlbl.style.color = "#8b949e";
      const hIn = document.createElement("input");
      hIn.type = "number"; hIn.min = "0"; hIn.max = "23"; hIn.value = pad2(hh);
      hIn.className = "ph-num-input"; hIn.style.width = "46px"; hIn.style.textAlign = "center";
      hIn.oninput = () => { hh = Math.max(0, Math.min(23, Number(hIn.value) || 0)); };
      const sep = document.createElement("span"); sep.textContent = ":";
      const mIn = document.createElement("input");
      mIn.type = "number"; mIn.min = "0"; mIn.max = "59"; mIn.value = pad2(mm);
      mIn.className = "ph-num-input"; mIn.style.width = "46px"; mIn.style.textAlign = "center";
      mIn.oninput = () => { mm = Math.max(0, Math.min(59, Number(mIn.value) || 0)); };
      trow.appendChild(tlbl); trow.appendChild(hIn); trow.appendChild(sep); trow.appendChild(mIn);
      pop.appendChild(trow);
    }

    const foot = document.createElement("div");
    Object.assign(foot.style, { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "6px", marginTop: "8px", paddingTop: "8px", borderTop: "1px solid #30363d" });
    const leftBtns = document.createElement("div");
    leftBtns.style.display = "flex"; leftBtns.style.gap = "4px";
    const clrBtn = document.createElement("button");
    clrBtn.type = "button"; clrBtn.className = "ph-btn"; clrBtn.textContent = tr("calClear");
    clrBtn.style.padding = "2px 7px"; clrBtn.style.fontSize = "11px";
    clrBtn.onclick = () => { onChange(""); closeDatePicker(); };
    const tdBtn = document.createElement("button");
    tdBtn.type = "button"; tdBtn.className = "ph-btn"; tdBtn.textContent = tr("calToday");
    tdBtn.style.padding = "2px 7px"; tdBtn.style.fontSize = "11px";
    tdBtn.onclick = () => {
      selY = now.getFullYear(); selM = now.getMonth(); selD = now.getDate();
      viewY = selY; viewM = selM;
      if (!withTime) emit(true);
      else render();
    };
    leftBtns.appendChild(clrBtn); leftBtns.appendChild(tdBtn);
    foot.appendChild(leftBtns);
    if (withTime) {
      const okBtn = document.createElement("button");
      okBtn.type = "button"; okBtn.className = "ph-btn ph-btn-primary"; okBtn.textContent = tr("calOk");
      okBtn.style.padding = "2px 9px"; okBtn.style.fontSize = "11px";
      okBtn.onclick = () => {
        if (selD === null) { selY = viewY; selM = viewM; selD = now.getDate(); }
        emit(true);
      };
      foot.appendChild(okBtn);
    }
    pop.appendChild(foot);
  };

  render();
  document.body.appendChild(pop);
  _activeCalPopup = pop;
}


function openFolderPicker(initialPath, lang, onSelect) {
  const tr = (k) => t(lang, k);
  const backdrop = document.createElement("div");
  Object.assign(backdrop.style, {
    position: "fixed",
    inset: "0",
    zIndex: "100002",
    background: "rgba(0,0,0,0.62)",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: "16px",
  });

  const dlg = document.createElement("div");
  Object.assign(dlg.style, {
    width: "min(680px, 94vw)",
    maxHeight: "86vh",
    background: "#161b22",
    border: "1px solid #30363d",
    borderRadius: "10px",
    boxShadow: "0 14px 36px rgba(0,0,0,0.65)",
    display: "flex",
    flexDirection: "column",
    color: "#c9d1d9",
    fontSize: "13px",
    overflow: "hidden",
  });

  const close = () => {
    document.removeEventListener("keydown", onKey);
    backdrop.remove();
  };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", onKey);
  backdrop.addEventListener("mousedown", (e) => { if (e.target === backdrop) close(); });

  const header = document.createElement("div");
  Object.assign(header.style, {
    display: "flex", alignItems: "center", justifyContent: "space-between",
    padding: "10px 14px", borderBottom: "1px solid #30363d", background: "#0d1117",
  });
  const titleEl = document.createElement("strong");
  titleEl.textContent = tr("dirModalTitle");
  const xBtn = document.createElement("button");
  xBtn.type = "button"; xBtn.className = "ph-btn"; xBtn.textContent = tr("close");
  xBtn.onclick = close;
  header.appendChild(titleEl); header.appendChild(xBtn);
  dlg.appendChild(header);

  const navRow = document.createElement("div");
  Object.assign(navRow.style, {
    display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap",
    padding: "8px 14px", borderBottom: "1px solid #21262d",
  });
  const upBtn = document.createElement("button");
  upBtn.type = "button"; upBtn.className = "ph-btn"; upBtn.textContent = tr("dirUp");
  const rootBtn = document.createElement("button");
  rootBtn.type = "button"; rootBtn.className = "ph-btn"; rootBtn.textContent = tr("dirRoots");
  const curInput = document.createElement("input");
  curInput.type = "text"; curInput.className = "ph-input";
  curInput.style.flex = "1"; curInput.style.minWidth = "180px";
  navRow.appendChild(upBtn); navRow.appendChild(rootBtn); navRow.appendChild(curInput);
  dlg.appendChild(navRow);

  const quickRow = document.createElement("div");
  Object.assign(quickRow.style, {
    display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap",
    padding: "6px 14px", borderBottom: "1px solid #21262d", fontSize: "12px",
  });
  dlg.appendChild(quickRow);

  const statusBanner = document.createElement("div");
  Object.assign(statusBanner.style, {
    display: "none", padding: "8px 14px", color: "#f85149", fontSize: "12px",
    background: "rgba(248,81,73,0.08)", borderBottom: "1px solid #21262d",
  });
  dlg.appendChild(statusBanner);

  const listBox = document.createElement("div");
  Object.assign(listBox.style, {
    flex: "1", minHeight: "300px", maxHeight: "420px", overflowY: "auto", overflowX: "auto",
    padding: "6px 8px", display: "flex", flexDirection: "column", gap: "1px",
  });
  dlg.appendChild(listBox);

  const mkdirRow = document.createElement("div");
  Object.assign(mkdirRow.style, {
    display: "flex", alignItems: "center", gap: "6px",
    padding: "8px 14px", borderTop: "1px solid #21262d",
  });
  const newNameIn = document.createElement("input");
  newNameIn.type = "text"; newNameIn.className = "ph-input";
  newNameIn.placeholder = tr("dirNewPh"); newNameIn.style.flex = "1";
  const newDirBtn = document.createElement("button");
  newDirBtn.type = "button"; newDirBtn.className = "ph-btn"; newDirBtn.textContent = tr("dirNewBtn");
  mkdirRow.appendChild(newNameIn); mkdirRow.appendChild(newDirBtn);
  dlg.appendChild(mkdirRow);

  const foot = document.createElement("div");
  Object.assign(foot.style, {
    display: "flex", alignItems: "center", justifyContent: "flex-end", gap: "8px",
    padding: "10px 14px", borderTop: "1px solid #30363d", background: "#0d1117",
  });
  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button"; cancelBtn.className = "ph-btn"; cancelBtn.textContent = tr("cancelBtn");
  cancelBtn.onclick = close;
  const selectBtn = document.createElement("button");
  selectBtn.type = "button"; selectBtn.className = "ph-btn ph-btn-primary"; selectBtn.textContent = tr("dirSelectBtn");
  foot.appendChild(cancelBtn); foot.appendChild(selectBtn);
  dlg.appendChild(foot);

  // Tree state keyed by normalized path
  const normKey = (p) => {
    const s = String(p || "").trim();
    if (!s || s === "__ROOTS__") return s;
    const isWin = /^[A-Za-z]:[\\/]/.test(s);
    if (isWin) {
      let w = s.replace(/\//g, "\\").replace(/\\+$/, "");
      if (/^[A-Za-z]:$/.test(w)) w += "\\";
      return w.toLowerCase();
    }
    const u = s.replace(/\\/g, "/").replace(/\/+$/, "");
    return u || "/";
  };

  const getAncestors = (p) => {
    const s = String(p || "").trim();
    if (!s || s === "__ROOTS__") return [];
    const chain = [];
    if (/^[A-Za-z]:[\\/]/.test(s)) {
      const cleaned = s.replace(/\//g, "\\").replace(/\\+$/, "");
      const drive = cleaned.slice(0, 2) + "\\";
      chain.push(drive);
      const rest = cleaned.slice(3);
      if (rest) {
        let cur = drive;
        for (const part of rest.split("\\").filter(Boolean)) {
          cur = cur.endsWith("\\") ? `${cur}${part}` : `${cur}\\${part}`;
          chain.push(cur);
        }
      }
      return chain;
    }
    const cleaned = s.replace(/\\/g, "/").replace(/\/+$/, "");
    chain.push("/");
    if (cleaned && cleaned !== "/") {
      let cur = "";
      for (const part of cleaned.split("/").filter(Boolean)) {
        cur += `/${part}`;
        chain.push(cur);
      }
    }
    return chain;
  };

  const getParentPath = (p) => {
    const chain = getAncestors(p);
    if (chain.length <= 1) return "__ROOTS__";
    return chain[chain.length - 2];
  };

  const nodeCache = new Map(); // normKey -> { path, children: [{name, path}], loaded, expanded, loading, error }
  let rootPaths = [];
  let selectedPath = "";
  let quickPaths = [];

  const readJsonSafe = async (resp) => {
    const raw = await resp.text();
    if (!raw || !raw.trim()) {
      const hint = (resp.status === 404 || resp.status === 405)
        ? `HTTP ${resp.status} (backend route missing — please restart ComfyUI)`
        : `HTTP ${resp.status} (empty response)`;
      return { ok: false, error: hint };
    }
    try {
      return JSON.parse(raw);
    } catch {
      const snippet = raw.trim().slice(0, 120);
      return { ok: false, error: `HTTP ${resp.status}: ${snippet}` };
    }
  };

  const setBanner = (msg) => {
    if (msg) {
      statusBanner.style.display = "block";
      statusBanner.textContent = msg;
    } else {
      statusBanner.style.display = "none";
      statusBanner.textContent = "";
    }
  };

  const renderQuickPaths = () => {
    quickRow.innerHTML = "";
    const qLabelMap = { default: tr("dirQuickDefault"), current: tr("dirQuickCurrent"), home: tr("dirQuickHome") };
    for (const qp of quickPaths) {
      const qBtn = document.createElement("button");
      qBtn.type = "button"; qBtn.className = "ph-btn";
      qBtn.style.padding = "1px 7px"; qBtn.style.fontSize = "11px";
      qBtn.textContent = qLabelMap[qp.label] || qp.label;
      qBtn.title = qp.path;
      qBtn.onclick = () => revealPath(qp.path);
      quickRow.appendChild(qBtn);
    }
  };

  const updateControls = () => {
    curInput.value = selectedPath;
    const hasSel = Boolean(selectedPath && selectedPath !== "__ROOTS__");
    upBtn.disabled = !hasSel;
    selectBtn.disabled = !hasSel;
    newDirBtn.disabled = !hasSel;
  };

  const fetchDir = async (targetPath) => {
    const qs = targetPath ? `?path=${encodeURIComponent(targetPath)}` : "";
    const resp = await api.fetchApi(`/prompt_history/list_dirs${qs}`);
    const data = await readJsonSafe(resp);
    if (Array.isArray(data.quick_paths) && data.quick_paths.length) {
      quickPaths = data.quick_paths;
      renderQuickPaths();
    }
    return { ok: resp.ok && !data.error, status: resp.status, data };
  };

  const ensureChildren = async (nodePath, force = false) => {
    const key = normKey(nodePath);
    let entry = nodeCache.get(key);
    if (!entry) {
      entry = { path: nodePath, children: [], loaded: false, expanded: false, loading: false, error: "" };
      nodeCache.set(key, entry);
    }
    if (entry.loaded && !force) return entry;
    entry.loading = true;
    entry.error = "";
    renderTree();
    try {
      const res = await fetchDir(nodePath);
      if (res.data.current) entry.path = res.data.current;
      if (!res.ok) {
        entry.error = res.data.error || `HTTP ${res.status}`;
        entry.children = [];
        entry.loaded = true;
      } else {
        entry.children = Array.isArray(res.data.dirs) ? res.data.dirs : [];
        entry.loaded = true;
        setBanner("");
      }
    } catch (err) {
      entry.error = err.message || String(err);
      entry.children = [];
      entry.loaded = true;
    } finally {
      entry.loading = false;
    }
    return entry;
  };

  const selectNode = (nodePath) => {
    selectedPath = nodePath;
    updateControls();
    renderTree();
  };

  const toggleExpand = async (nodePath) => {
    const key = normKey(nodePath);
    let entry = nodeCache.get(key);
    if (!entry) {
      entry = { path: nodePath, children: [], loaded: false, expanded: false, loading: false, error: "" };
      nodeCache.set(key, entry);
    }
    if (entry.expanded) {
      entry.expanded = false;
      renderTree();
      return;
    }
    entry.expanded = true;
    if (!entry.loaded) {
      await ensureChildren(nodePath);
    }
    renderTree();
  };

  const renderTreeNodes = (nodes, depth, frag) => {
    const selKey = normKey(selectedPath);
    for (const d of nodes) {
      const key = normKey(d.path);
      const entry = nodeCache.get(key);
      const isExpanded = Boolean(entry && entry.expanded);
      const isLoading = Boolean(entry && entry.loading);
      const isLoaded = Boolean(entry && entry.loaded);
      const hasNoChildren = isLoaded && !entry.error && entry.children.length === 0;
      const isSelected = Boolean(selKey && selKey === key);

      const row = document.createElement("div");
      row.dataset.pathKey = key;
      Object.assign(row.style, {
        display: "flex",
        alignItems: "center",
        gap: "4px",
        padding: "4px 8px",
        paddingLeft: `${depth * 18 + 6}px`,
        borderRadius: "5px",
        cursor: "pointer",
        fontSize: "12.5px",
        lineHeight: "1.45",
        whiteSpace: "nowrap",
        userSelect: "none",
        background: isSelected ? "rgba(31,111,235,0.28)" : "transparent",
        border: isSelected ? "1px solid rgba(88,166,255,0.55)" : "1px solid transparent",
        color: isSelected ? "#f0f6fc" : "#c9d1d9",
      });
      if (!isSelected) {
        row.onmouseenter = () => { row.style.background = "#21262d"; };
        row.onmouseleave = () => { row.style.background = "transparent"; };
      }

      const caret = document.createElement("span");
      Object.assign(caret.style, {
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        width: "16px",
        height: "16px",
        flexShrink: "0",
        color: hasNoChildren ? "transparent" : "#8b949e",
        fontSize: "11px",
        borderRadius: "3px",
      });
      caret.textContent = isLoading ? "…" : (isExpanded ? "▾" : "▸");
      if (!hasNoChildren) {
        caret.onmouseenter = () => { caret.style.background = "rgba(139,148,158,0.22)"; caret.style.color = "#f0f6fc"; };
        caret.onmouseleave = () => { caret.style.background = "transparent"; caret.style.color = "#8b949e"; };
        caret.onclick = (e) => {
          e.stopPropagation();
          toggleExpand(d.path);
        };
      }

      const icon = document.createElement("span");
      icon.style.flexShrink = "0";
      icon.textContent = isExpanded ? "📂" : "📁";

      const label = document.createElement("span");
      label.textContent = d.name;

      row.onclick = () => selectNode(d.path);
      row.ondblclick = () => toggleExpand(d.path);

      row.appendChild(caret);
      row.appendChild(icon);
      row.appendChild(label);
      frag.appendChild(row);

      if (isExpanded && entry) {
        if (entry.error) {
          const errRow = document.createElement("div");
          Object.assign(errRow.style, {
            padding: "2px 8px",
            paddingLeft: `${(depth + 1) * 18 + 26}px`,
            fontSize: "11.5px",
            color: "#f85149",
          });
          errRow.textContent = `${tr("dirLoadErr")}: ${entry.error}`;
          frag.appendChild(errRow);
        } else if (entry.loaded && entry.children.length > 0) {
          renderTreeNodes(entry.children, depth + 1, frag);
        }
      }
    }
  };

  const renderTree = () => {
    const prevScroll = listBox.scrollTop;
    listBox.innerHTML = "";
    if (!rootPaths.length) return;
    const frag = document.createDocumentFragment();
    renderTreeNodes(rootPaths, 0, frag);
    listBox.appendChild(frag);
    listBox.scrollTop = prevScroll;
  };

  const scrollToSelected = () => {
    const selKey = normKey(selectedPath);
    if (!selKey) return;
    const rows = listBox.querySelectorAll("[data-path-key]");
    for (const r of rows) {
      if (r.dataset.pathKey === selKey) {
        r.scrollIntoView({ block: "center" });
        break;
      }
    }
  };

  const loadRoots = async () => {
    try {
      const res = await fetchDir("__ROOTS__");
      if (!res.ok) {
        setBanner(`${tr("dirLoadErr")}: ${res.data.error || `HTTP ${res.status}`}`);
        rootPaths = [];
        renderTree();
        return false;
      }
      setBanner("");
      rootPaths = Array.isArray(res.data.dirs) ? res.data.dirs : [];
      // Avoid duplicating quick paths at root level on POSIX if "/" is already first
      if (rootPaths.length > 1 && rootPaths[0].path === "/") {
        rootPaths = [rootPaths[0]];
      }
      renderTree();
      return true;
    } catch (err) {
      setBanner(`${tr("dirLoadErr")}: ${err.message || err}`);
      rootPaths = [];
      renderTree();
      return false;
    }
  };

  const revealPath = async (rawTarget) => {
    let target = String(rawTarget || "").trim();
    if (!rootPaths.length) {
      const ok = await loadRoots();
      if (!ok) return;
    }
    if (!target || target === "__ROOTS__") {
      try {
        const res = await fetchDir("");
        if (res.ok && res.data.current) {
          target = res.data.current;
        }
      } catch {
        // Fallback to first root
      }
    }
    if (!target) {
      if (rootPaths.length) {
        selectNode(rootPaths[0].path);
        await ensureChildren(rootPaths[0].path);
        const e0 = nodeCache.get(normKey(rootPaths[0].path));
        if (e0) e0.expanded = true;
        renderTree();
      }
      return;
    }

    // Resolve non-existent paths via backend fallback
    let resolvedTarget = target;
    try {
      const probe = await fetchDir(target);
      if (probe.data.current) resolvedTarget = probe.data.current;
      if (probe.ok) {
        const pk = normKey(resolvedTarget);
        nodeCache.set(pk, {
          path: resolvedTarget,
          children: Array.isArray(probe.data.dirs) ? probe.data.dirs : [],
          loaded: true,
          expanded: true,
          loading: false,
          error: "",
        });
        setBanner("");
      } else if (probe.data.error && !probe.data.current) {
        setBanner(`${tr("dirLoadErr")}: ${probe.data.error}`);
      }
    } catch (err) {
      setBanner(`${tr("dirLoadErr")}: ${err.message || err}`);
      return;
    }

    const chain = getAncestors(resolvedTarget);
    for (let i = 0; i < chain.length; i++) {
      const seg = chain[i];
      const entry = await ensureChildren(seg);
      entry.expanded = true;
    }
    selectedPath = resolvedTarget;
    updateControls();
    renderTree();
    scrollToSelected();
  };

  upBtn.onclick = async () => {
    if (!selectedPath) return;
    const parent = getParentPath(selectedPath);
    if (parent === "__ROOTS__") {
      selectedPath = "";
      updateControls();
      renderTree();
      listBox.scrollTop = 0;
    } else {
      await revealPath(parent);
    }
  };
  rootBtn.onclick = async () => {
    for (const entry of nodeCache.values()) {
      entry.expanded = false;
    }
    selectedPath = "";
    updateControls();
    await loadRoots();
    listBox.scrollTop = 0;
  };
  curInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      revealPath(curInput.value.trim());
    }
  });
  newDirBtn.onclick = async () => {
    const name = newNameIn.value.trim();
    if (!name || !selectedPath) return;
    newDirBtn.disabled = true;
    try {
      const resp = await api.fetchApi("/prompt_history/mkdir", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parent: selectedPath, name }),
      });
      const data = await readJsonSafe(resp);
      if (!resp.ok || !data.ok) {
        showToast(`${tr("dirMkdirErr")}: ${data.error || resp.status}`, true);
        return;
      }
      newNameIn.value = "";
      const parentEntry = await ensureChildren(selectedPath, true);
      parentEntry.expanded = true;
      selectedPath = data.path || selectedPath;
      updateControls();
      renderTree();
      scrollToSelected();
    } catch (err) {
      showToast(`${tr("dirMkdirErr")}: ${err.message}`, true);
    } finally {
      updateControls();
    }
  };
  newNameIn.addEventListener("keydown", (e) => { if (e.key === "Enter") newDirBtn.click(); });
  selectBtn.onclick = () => {
    if (selectedPath && selectedPath !== "__ROOTS__") {
      onSelect(selectedPath);
      close();
    }
  };

  backdrop.appendChild(dlg);
  document.body.appendChild(backdrop);
  revealPath(initialPath || "");
}


function showMigrationNoticeModal({ count, oldDir, oldSize }, lang) {
  const tr = (k) => t(lang, k);
  const backdrop = document.createElement("div");
  Object.assign(backdrop.style, {
    position: "fixed",
    inset: "0",
    zIndex: "100003",
    background: "rgba(0,0,0,0.62)",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: "16px",
  });

  const dlg = document.createElement("div");
  Object.assign(dlg.style, {
    width: "min(520px, 94vw)",
    background: "#161b22",
    border: "1px solid #30363d",
    borderRadius: "10px",
    boxShadow: "0 14px 36px rgba(0,0,0,0.65)",
    color: "#c9d1d9",
    fontSize: "13px",
    overflow: "hidden",
  });

  const close = () => {
    document.removeEventListener("keydown", onKey);
    backdrop.remove();
  };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", onKey);
  backdrop.addEventListener("mousedown", (e) => { if (e.target === backdrop) close(); });

  const header = document.createElement("div");
  Object.assign(header.style, {
    display: "flex", alignItems: "center", justifyContent: "space-between",
    padding: "12px 16px", borderBottom: "1px solid #30363d", background: "#0d1117",
  });
  const titleEl = document.createElement("strong");
  titleEl.textContent = `✅ ${tr("migrateDoneTitle")}`;
  header.appendChild(titleEl);
  dlg.appendChild(header);

  const body = document.createElement("div");
  Object.assign(body.style, { padding: "16px", display: "flex", flexDirection: "column", gap: "12px", lineHeight: "1.6" });

  const summaryEl = document.createElement("div");
  summaryEl.textContent = count > 0 ? tr("migrateDoneSummary").replace("{count}", String(count)) : tr("migrateDoneSkippedSummary");
  body.appendChild(summaryEl);

  const box = document.createElement("div");
  Object.assign(box.style, {
    padding: "10px 12px",
    borderRadius: "6px",
    background: "rgba(210,153,34,0.10)",
    border: "1px solid rgba(210,153,34,0.38)",
    display: "flex",
    flexDirection: "column",
    gap: "6px",
    fontSize: "12.5px",
  });

  const pathLine = document.createElement("div");
  const pathLbl = document.createElement("span");
  pathLbl.style.color = "#8b949e";
  pathLbl.textContent = tr("migrateOldPathLabel");
  const pathVal = document.createElement("code");
  Object.assign(pathVal.style, { wordBreak: "break-all", color: "#e3b341", fontFamily: "ui-monospace, Consolas, monospace" });
  pathVal.textContent = oldDir;
  pathLine.appendChild(pathLbl);
  pathLine.appendChild(pathVal);
  box.appendChild(pathLine);

  const sizeLine = document.createElement("div");
  const sizeLbl = document.createElement("span");
  sizeLbl.style.color = "#8b949e";
  sizeLbl.textContent = tr("migrateOldSizeLabel");
  const sizeVal = document.createElement("strong");
  sizeVal.style.color = "#f0f6fc";
  sizeVal.textContent = oldSize;
  sizeLine.appendChild(sizeLbl);
  sizeLine.appendChild(sizeVal);
  box.appendChild(sizeLine);

  const noteEl = document.createElement("div");
  noteEl.style.marginTop = "4px";
  noteEl.style.color = "#c9d1d9";
  noteEl.textContent = tr("migrateOldNote");
  box.appendChild(noteEl);

  body.appendChild(box);
  dlg.appendChild(body);

  const foot = document.createElement("div");
  Object.assign(foot.style, {
    display: "flex", alignItems: "center", justifyContent: "flex-end", gap: "8px",
    padding: "10px 16px", borderTop: "1px solid #30363d", background: "#0d1117",
  });
  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "ph-btn";
  copyBtn.textContent = tr("copyPathBtn");
  copyBtn.onclick = async () => {
    try {
      await navigator.clipboard.writeText(oldDir);
      showToast(tr("copied"));
    } catch {
      showToast(oldDir);
    }
  };
  const okBtn = document.createElement("button");
  okBtn.type = "button";
  okBtn.className = "ph-btn ph-btn-primary";
  okBtn.textContent = tr("gotItBtn");
  okBtn.onclick = close;
  foot.appendChild(copyBtn);
  foot.appendChild(okBtn);
  dlg.appendChild(foot);

  backdrop.appendChild(dlg);
  document.body.appendChild(backdrop);
}

class PromptHistoryPanel {
  constructor() {
    this.lang = getSavedLang();
    this.pageSize = 40;
    this.offset = 0;
    this.total = 0;
    this.query = "";
    this.status = "all";
    this.workflow = "all";
    this.dateFrom = "";
    this.dateTo = "";
    this.favoriteOnly = false;
    this.compareIds = [];
    this.diffOnlyChanges = true;
    this.selectedId = null;
    this.selectedDetail = null;
    this._buildDom();
  }

  _buildDom() {
    this.overlay = el("div", "ph-overlay");
    this.overlay.addEventListener("click", (e) => {
      if (e.target === this.overlay) this.close();
    });

    const modal = el("div", "ph-modal");

    const header = el("div", "ph-header");
    const titleGroup = el("div", "ph-title-group");
    this.titleEl = el("h3", "ph-title", t(this.lang, "title"));
    titleGroup.appendChild(this.titleEl);
    this.dbPathEl = el("span", "ph-db-path", "");
    titleGroup.appendChild(this.dbPathEl);
    header.appendChild(titleGroup);

    const headerRight = el("div", "");
    headerRight.style.display = "flex";
    headerRight.style.alignItems = "center";
    headerRight.style.gap = "8px";

    const langLabel = el("span", "", "Language");
    langLabel.style.fontSize = "12px";
    langLabel.style.color = "#8b949e";
    langLabel.style.whiteSpace = "nowrap";
    headerRight.appendChild(langLabel);

    this.langSelect = el("select", "ph-select");
    this.langSelect.title = t(this.lang, "langTitle");
    for (const item of LANGUAGES) {
      const opt = el("option", "", item.label);
      opt.value = item.code;
      this.langSelect.appendChild(opt);
    }
    this.langSelect.value = this.lang;
    this.langSelect.addEventListener("change", () => {
      this.lang = this.langSelect.value;
      setSavedLang(this.lang);
      this.applyLanguage();
    });
    headerRight.appendChild(this.langSelect);

    this.closeBtn = el("button", "ph-btn", t(this.lang, "close"));
    this.closeBtn.addEventListener("click", () => this.close());
    headerRight.appendChild(this.closeBtn);
    header.appendChild(headerRight);
    modal.appendChild(header);

    const toolbar = el("div", "ph-toolbar");
    this.searchInput = el("input", "ph-input ph-search");
    this.searchInput.type = "text";
    this.searchInput.placeholder = "搜索工作流名、节点名、提示词、参数值或文件名…";
    let searchTimer = null;
    const triggerSearch = () => {
      clearTimeout(searchTimer);
      this.query = this.searchInput.value.trim();
      this.offset = 0;
      this.refreshList();
    };
    this.searchInput.addEventListener("input", () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(triggerSearch, 220);
    });
    this.searchInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        triggerSearch();
      }
    });
    toolbar.appendChild(this.searchInput);

    this.searchBtn = el("button", "ph-btn ph-btn-primary", t(this.lang, "searchBtn"));
    this.searchBtn.addEventListener("click", triggerSearch);
    toolbar.appendChild(this.searchBtn);

    this.clearSearchBtn = el("button", "ph-btn", t(this.lang, "clearSearch"));
    this.clearSearchBtn.title = "清除搜索关键词";
    this.clearSearchBtn.addEventListener("click", () => {
      this.searchInput.value = "";
      triggerSearch();
    });
    toolbar.appendChild(this.clearSearchBtn);

    this.statusSelect = el("select", "ph-select");
    [
      ["all", "全部状态"],
      ["success", "成功"],
      ["error", "失败"],
      ["queued", "运行中/排队"],
      ["interrupted", "已中断"],
    ].forEach(([val, text]) => {
      const opt = el("option", "", text);
      opt.value = val;
      this.statusSelect.appendChild(opt);
    });
    this.statusSelect.addEventListener("change", () => {
      this.status = this.statusSelect.value;
      this.offset = 0;
      this.refreshList();
    });
    toolbar.appendChild(this.statusSelect);

    this.refreshBtn = el("button", "ph-btn", t(this.lang, "refresh"));
    this.refreshBtn.addEventListener("click", () => this.refreshList());
    toolbar.appendChild(this.refreshBtn);

    this.exportBtn = el("button", "ph-btn", t(this.lang, "exportAll"));
    this.exportBtn.addEventListener("click", () => {
      window.open("/prompt_history/export?limit=1000", "_blank");
    });
    toolbar.appendChild(this.exportBtn);

    this.clearBtn = el("button", "ph-btn ph-btn-danger", t(this.lang, "clearAll"));
    this.clearBtn.addEventListener("click", async () => {
      if (!confirm("确定要清空所有已保存的历史记录和快照文件吗？此操作不可撤销。")) return;
      const resp = await api.fetchApi("/prompt_history/clear", { method: "POST" });
      if (resp.ok) {
        this.selectedId = null;
        this.selectedDetail = null;
        showToast("已清空历史记录");
        this.refreshList();
      } else {
        showToast("清空失败", true);
      }
    });
    this.settingsToggleBtn = el("button", "ph-btn", t(this.lang, "settingsBtn"));
    this.settingsToggleBtn.title = t(this.lang, "settingsBtnTitle");
    this.settingsToggleBtn.addEventListener("click", () => this.toggleSettingsBar());
    this.compareBtn = el("button", "ph-btn", `${t(this.lang, "compareBtn")} (0/2)`);
    this.compareBtn.title = t(this.lang, "compareBtnTitle");
    this.compareBtn.addEventListener("click", () => this.openCompareView());
    toolbar.appendChild(this.compareBtn);
    toolbar.appendChild(this.settingsToggleBtn);

    toolbar.appendChild(this.clearBtn);
    modal.appendChild(toolbar);

    // Second row: workflow filter + date/time range filter
    const filterRow = el("div", "ph-toolbar");
    filterRow.style.paddingTop = "6px";
    filterRow.style.paddingBottom = "8px";

    this.workflowSelect = el("select", "ph-select");
    this.workflowSelect.style.maxWidth = "210px";
    const wfAllOpt = el("option", "", "全部工作流");
    wfAllOpt.value = "all";
    this.workflowSelect.appendChild(wfAllOpt);
    this.workflowSelect.addEventListener("change", () => {
      this.workflow = this.workflowSelect.value;
      this.offset = 0;
      this.refreshList();
    });
    filterRow.appendChild(this.workflowSelect);

    this.thumbPickSelect = el("select", "ph-select");
    this.thumbPickSelect.title = t(this.lang, "pickRuleTitle");
    this.thumbPickOpts = {};
    for (const [val, key] of [
      ["video_first", "pickVideoFirst"],
      ["last", "pickLast"],
      ["first", "pickFirst"],
    ]) {
      const opt = el("option", "", t(this.lang, key));
      opt.value = val;
      this.thumbPickOpts[val] = { el: opt, key };
      this.thumbPickSelect.appendChild(opt);
    }
    this.thumbPickSelect.value = getThumbCfg().pick_rule || "video_first";
    this.thumbPickSelect.addEventListener("change", async () => {
      const nextRule = normPickRule(this.thumbPickSelect.value);
      const nextCfg = { ...getThumbCfg(), pick_rule: nextRule };
      setThumbCfg(nextCfg);
      this.refreshList?.();
      try {
        await api.fetchApi("/prompt_history/settings/thumbnails", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(nextCfg),
        });
      } catch {}
    });
    filterRow.appendChild(this.thumbPickSelect);

    this.datePresetSelect = el("select", "ph-select");
    [
      ["all", "全部时间"],
      ["today", "今天"],
      ["7d", "近 7 天"],
      ["30d", "近 30 天"],
    ].forEach(([val, text]) => {
      const opt = el("option", "", text);
      opt.value = val;
      this.datePresetSelect.appendChild(opt);
    });
    this.datePresetSelect.addEventListener("change", () => {
      const v = this.datePresetSelect.value;
      const now = new Date();
      const fmtDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      if (v === "all") {
        this.dateFrom = "";
        this.dateTo = "";
      this.favoriteOnly = false;
      if (this.favFilterBtn) { this.favFilterBtn.textContent = t(this.lang, "favFilterOff"); this.favFilterBtn.classList.remove("ph-btn-primary"); }
      } else if (v === "today") {
        const t = fmtDate(now);
        this.dateFrom = `${t}T00:00`;
        this.dateTo = `${t}T23:59`;
      } else if (v === "7d") {
        const start = new Date(now.getTime() - 6 * 86400000);
        this.dateFrom = `${fmtDate(start)}T00:00`;
        this.dateTo = `${fmtDate(now)}T23:59`;
      } else if (v === "30d") {
        const start = new Date(now.getTime() - 29 * 86400000);
        this.dateFrom = `${fmtDate(start)}T00:00`;
        this.dateTo = `${fmtDate(now)}T23:59`;
      }
      this.dateFromInput.value = this.dateFrom ? this.dateFrom.replace("T", " ") : "";
      this.dateToInput.value = this.dateTo ? this.dateTo.replace("T", " ") : "";
      this.offset = 0;
      this.refreshList();
    });
    filterRow.appendChild(this.datePresetSelect);

    const fmtDisplayDT = (v) => (v ? v.replace("T", " ") : "");
    this.singleDayInput = el("input", "ph-input");
    this.singleDayInput.type = "text";
    this.singleDayInput.readOnly = true;
    this.singleDayInput.dataset.phDateTrigger = "1";
    this.singleDayInput.style.width = "108px";
    this.singleDayInput.style.cursor = "pointer";
    this.singleDayInput.placeholder = t(this.lang, "singleDayPh");
    this.singleDayInput.title = t(this.lang, "singleDayTitle");
    this.singleDayInput.addEventListener("click", () => {
      openDatePicker(this.singleDayInput, {
        withTime: false,
        lang: this.lang,
        value: this.singleDayInput.value,
        onChange: (d) => {
          this.singleDayInput.value = d;
          if (d) {
            this.datePresetSelect.value = "all";
            this.dateFrom = `${d}T00:00`;
            this.dateTo = `${d}T23:59`;
            this.dateFromInput.value = fmtDisplayDT(this.dateFrom);
            this.dateToInput.value = fmtDisplayDT(this.dateTo);
          } else {
            this.dateFrom = "";
            this.dateTo = "";
            this.dateFromInput.value = "";
            this.dateToInput.value = "";
          }
          this.offset = 0;
          this.refreshList();
        },
      });
    });
    filterRow.appendChild(this.singleDayInput);

    this.dateFromInput = el("input", "ph-input");
    this.dateFromInput.type = "text";
    this.dateFromInput.readOnly = true;
    this.dateFromInput.dataset.phDateTrigger = "1";
    this.dateFromInput.style.width = "138px";
    this.dateFromInput.style.cursor = "pointer";
    this.dateFromInput.placeholder = t(this.lang, "dateTimePh");
    this.dateFromInput.title = t(this.lang, "dateFromTitle");
    this.dateFromInput.addEventListener("click", () => {
      openDatePicker(this.dateFromInput, {
        withTime: true,
        defaultHour: 0,
        defaultMin: 0,
        lang: this.lang,
        value: this.dateFrom,
        onChange: (v) => {
          this.datePresetSelect.value = "all";
          this.dateFrom = v;
          this.dateFromInput.value = fmtDisplayDT(v);
          this.offset = 0;
          this.refreshList();
        },
      });
    });
    filterRow.appendChild(this.dateFromInput);

    this.toLabelEl = el("span", "", t(this.lang, "to"));
    filterRow.appendChild(this.toLabelEl);

    this.dateToInput = el("input", "ph-input");
    this.dateToInput.type = "text";
    this.dateToInput.readOnly = true;
    this.dateToInput.dataset.phDateTrigger = "1";
    this.dateToInput.style.width = "138px";
    this.dateToInput.style.cursor = "pointer";
    this.dateToInput.placeholder = t(this.lang, "dateTimePh");
    this.dateToInput.title = t(this.lang, "dateToTitle");
    this.dateToInput.addEventListener("click", () => {
      openDatePicker(this.dateToInput, {
        withTime: true,
        defaultHour: 23,
        defaultMin: 59,
        lang: this.lang,
        value: this.dateTo,
        onChange: (v) => {
          this.datePresetSelect.value = "all";
          this.dateTo = v;
          this.dateToInput.value = fmtDisplayDT(v);
          this.offset = 0;
          this.refreshList();
        },
      });
    });
    filterRow.appendChild(this.dateToInput);

    this.resetFilterBtn = el("button", "ph-btn", t(this.lang, "resetFilter"));
    this.resetFilterBtn.addEventListener("click", () => {
      this.query = "";
      this.status = "all";
      this.workflow = "all";
      this.dateFrom = "";
      this.dateTo = "";
      this.searchInput.value = "";
      this.statusSelect.value = "all";
      this.workflowSelect.value = "all";
      this.datePresetSelect.value = "all";
      this.dateFromInput.value = "";
      this.dateToInput.value = "";
      if (this.singleDayInput) this.singleDayInput.value = "";
      closeDatePicker();
      this.offset = 0;
      this.refreshList();
    });
    this.favFilterBtn = el("button", "ph-btn", t(this.lang, "favFilterOff"));
    this.favFilterBtn.addEventListener("click", () => {
      this.favoriteOnly = !this.favoriteOnly;
      this.favFilterBtn.textContent = this.favoriteOnly ? t(this.lang, "favFilterOn") : t(this.lang, "favFilterOff");
      this.favFilterBtn.classList.toggle("ph-btn-primary", this.favoriteOnly);
      this.offset = 0;
      this.refreshList();
    });
    filterRow.appendChild(this.favFilterBtn);
    filterRow.appendChild(this.resetFilterBtn);
    modal.appendChild(filterRow);

    // Unified Settings panel (Storage + Cleanup & Retention + General)
    this.settingsBar = el("div", "ph-settings-panel");

    // Group 1: Storage path
    const gStorage = el("div", "ph-settings-group");
    this.lblSettingsStorage = el("span", "ph-settings-label", t(this.lang, "settingsStorage"));
    gStorage.appendChild(this.lblSettingsStorage);
    this.settingsDirInput = el("input", "ph-input ph-search");
    this.settingsDirInput.type = "text";
    this.settingsDirInput.placeholder = t(this.lang, "storageDirPh");
    gStorage.appendChild(this.settingsDirInput);

    this.browseDirBtn = el("button", "ph-btn", t(this.lang, "browseDirBtn"));
    this.browseDirBtn.type = "button";
    this.browseDirBtn.addEventListener("click", () => {
      openFolderPicker(this.settingsDirInput.value.trim(), this.lang, (picked) => {
        this.settingsDirInput.value = picked;
      });
    });
    gStorage.appendChild(this.browseDirBtn);

    const migrateLabel = el("label", "ph-btn");
    migrateLabel.style.display = "inline-flex";
    migrateLabel.style.alignItems = "center";
    migrateLabel.style.gap = "5px";
    migrateLabel.style.cursor = "pointer";
    this.migrateCheckbox = document.createElement("input");
    this.migrateCheckbox.type = "checkbox";
    this.migrateCheckbox.checked = true;
    this.migrateCheckbox.style.margin = "0";
    migrateLabel.appendChild(this.migrateCheckbox);
    this.migrateTextEl = el("span", "", t(this.lang, "migrate"));
    migrateLabel.appendChild(this.migrateTextEl);
    gStorage.appendChild(migrateLabel);

    this.saveDirBtn = el("button", "ph-btn ph-btn-primary", t(this.lang, "saveSwitch"));
    this.saveDirBtn.addEventListener("click", () => this.saveStorageSettings(false));
    gStorage.appendChild(this.saveDirBtn);

    this.resetDirBtn = el("button", "ph-btn", t(this.lang, "resetDefault"));
    this.resetDirBtn.addEventListener("click", () => this.saveStorageSettings(true));
    gStorage.appendChild(this.resetDirBtn);

    this.settingsHintEl = el("div", "");
    this.settingsHintEl.style.width = "100%";
    this.settingsHintEl.style.fontSize = "11.5px";
    this.settingsHintEl.style.color = "#8b949e";
    gStorage.appendChild(this.settingsHintEl);
    this.settingsBar.appendChild(gStorage);

    // Group 2: Auto & manual cleanup rules
    const gCleanup = el("div", "ph-settings-group");
    this.lblSettingsCleanup = el("span", "ph-settings-label", t(this.lang, "settingsCleanup"));
    gCleanup.appendChild(this.lblSettingsCleanup);

    const mkCheck = (labelText) => {
      const lbl = el("label", "");
      lbl.style.display = "inline-flex";
      lbl.style.alignItems = "center";
      lbl.style.gap = "4px";
      lbl.style.cursor = "pointer";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.style.margin = "0";
      lbl.appendChild(cb);
      lbl.appendChild(el("span", "", labelText));
      return { lbl, cb };
    };

    const cDays = mkCheck(t(this.lang, "cleanupDaysPrefix"));
    this.autoDaysLabelEl = cDays.lbl.querySelector("span");
    this.autoDaysCheck = cDays.cb;
    gCleanup.appendChild(cDays.lbl);
    this.autoDaysInput = el("input", "ph-input");
    this.autoDaysInput.type = "number";
    this.autoDaysInput.min = "1";
    this.autoDaysInput.value = "30";
    this.autoDaysInput.style.width = "64px";
    gCleanup.appendChild(this.autoDaysInput);
    this.autoDaysSuffixEl = el("span", "", t(this.lang, "cleanupDaysSuffix"));
    gCleanup.appendChild(this.autoDaysSuffixEl);

    const cFail = mkCheck(t(this.lang, "cleanupFailPrefix"));
    this.autoFailedLabelEl = cFail.lbl.querySelector("span");
    this.autoFailedCheck = cFail.cb;
    gCleanup.appendChild(cFail.lbl);
    this.autoFailedDaysInput = el("input", "ph-input");
    this.autoFailedDaysInput.type = "number";
    this.autoFailedDaysInput.min = "0";
    this.autoFailedDaysInput.value = "7";
    this.autoFailedDaysInput.style.width = "56px";
    gCleanup.appendChild(this.autoFailedDaysInput);
    this.autoFailedSuffixEl = el("span", "", t(this.lang, "cleanupFailSuffix"));
    gCleanup.appendChild(this.autoFailedSuffixEl);

    const cProt = mkCheck(t(this.lang, "protectFav"));
    this.protectFavLabelEl = cProt.lbl.querySelector("span");
    this.protectFavCheck = cProt.cb;
    this.protectFavCheck.checked = true;
    gCleanup.appendChild(cProt.lbl);

    const saveCleanupBtn = el("button", "ph-btn ph-btn-primary", t(this.lang, "saveCleanupBtn"));
    this.saveCleanupBtn = saveCleanupBtn;
    saveCleanupBtn.addEventListener("click", () => this.saveCleanupSettings());
    gCleanup.appendChild(saveCleanupBtn);

    const runOldBtn = el("button", "ph-btn ph-btn-danger", t(this.lang, "runOldCleanupBtn"));
    this.runOldCleanupBtn = runOldBtn;
    runOldBtn.addEventListener("click", () => this.runManualCleanup({
      older_than_days: Number(this.autoDaysInput.value || 30),
      failed_only: false,
      protect_favorites: this.protectFavCheck.checked,
    }));
    gCleanup.appendChild(runOldBtn);

    const runFailBtn = el("button", "ph-btn ph-btn-danger", t(this.lang, "runFailCleanupBtn"));
    this.runFailCleanupBtn = runFailBtn;
    runFailBtn.addEventListener("click", () => this.runManualCleanup({
      failed_only: true,
      failed_older_than_days: Number(this.autoFailedDaysInput.value || 0),
      protect_favorites: this.protectFavCheck.checked,
    }));
    gCleanup.appendChild(runFailBtn);

    const cleanupNote = el("div", "");
    cleanupNote.style.width = "100%";
    cleanupNote.style.fontSize = "11px";
    cleanupNote.style.color = "#8b949e";
    cleanupNote.textContent = t(this.lang, "cleanupNote");
    this.cleanupNoteEl = cleanupNote;
    gCleanup.appendChild(cleanupNote);
    this.settingsBar.appendChild(gCleanup);

    // Group 3: Thumbnail pixel sizes
    const gThumb = el("div", "ph-settings-group");
    this.lblSettingsThumb = el("span", "ph-settings-label", t(this.lang, "settingsThumb"));
    gThumb.appendChild(this.lblSettingsThumb);
    const curThumb = getThumbCfg();
    const mkNum = (label, val, min, max, w = "66px") => {
      const wrap = el("label", "");
      wrap.style.display = "inline-flex";
      wrap.style.alignItems = "center";
      wrap.style.gap = "4px";
      wrap.style.fontSize = "12px";
      wrap.style.color = "#c9d1d9";
      wrap.appendChild(el("span", "", label));
      const inp = document.createElement("input");
      inp.type = "number";
      inp.min = String(min);
      inp.max = String(max);
      inp.value = String(val);
      inp.className = "ph-num-input";
      inp.style.width = w;
      wrap.appendChild(inp);
      return { wrap, inp };
    };
    const nListW = mkNum(t(this.lang, "thumbListW"), curThumb.list_width, 64, 1024);
    const nDetailW = mkNum(t(this.lang, "thumbDetailW"), curThumb.detail_width, 128, 1600);
    const nBoxW = mkNum(t(this.lang, "thumbBoxW"), curThumb.list_box_w, 48, 240, "58px");
    const nBoxH = mkNum(t(this.lang, "thumbBoxH"), curThumb.list_box_h, 48, 200, "58px");
    this.thumbLabels = {
      thumbListW: nListW.wrap.querySelector("span"),
      thumbDetailW: nDetailW.wrap.querySelector("span"),
      thumbBoxW: nBoxW.wrap.querySelector("span"),
      thumbBoxH: nBoxH.wrap.querySelector("span"),
    };
    this.thumbListWInput = nListW.inp;
    this.thumbDetailWInput = nDetailW.inp;
    this.thumbBoxWInput = nBoxW.inp;
    this.thumbBoxHInput = nBoxH.inp;
    gThumb.appendChild(nListW.wrap);
    gThumb.appendChild(nDetailW.wrap);
    gThumb.appendChild(nBoxW.wrap);
    gThumb.appendChild(nBoxH.wrap);
    this.thumbPresetBtns = [];
    for (const [key, preset] of [
      ["presetLite", { list_width: 160, detail_width: 480, list_box_w: 88, list_box_h: 66 }],
      ["presetDefault", { list_width: 256, detail_width: 640, list_box_w: 96, list_box_h: 72 }],
      ["presetSharp", { list_width: 384, detail_width: 768, list_box_w: 128, list_box_h: 96 }],
    ]) {
      const pBtn = el("button", "ph-btn", t(this.lang, key));
      this.thumbPresetBtns.push({ key, el: pBtn });
      pBtn.addEventListener("click", () => {
        this.thumbListWInput.value = String(preset.list_width);
        this.thumbDetailWInput.value = String(preset.detail_width);
        this.thumbBoxWInput.value = String(preset.list_box_w);
        this.thumbBoxHInput.value = String(preset.list_box_h);
      });
      gThumb.appendChild(pBtn);
    }
    const saveThumbBtn = el("button", "ph-btn ph-btn-primary", t(this.lang, "saveThumbBtn"));
    this.saveThumbBtn = saveThumbBtn;
    saveThumbBtn.addEventListener("click", () => this.saveThumbSettings());
    gThumb.appendChild(saveThumbBtn);
    this.settingsBar.appendChild(gThumb);

    // Group 4: General preferences
    const gGen = el("div", "ph-settings-group");
    this.lblSettingsGeneral = el("span", "ph-settings-label", t(this.lang, "settingsGeneral"));
    gGen.appendChild(this.lblSettingsGeneral);
    const cFix = mkCheck(t(this.lang, "pinSeedDefault"));
    this.pinSeedDefaultLabelEl = cFix.lbl.querySelector("span");
    this.globalPinSeedCheck = cFix.cb;
    this.globalPinSeedCheck.checked = getPinSeedSetting();
    this.globalPinSeedCheck.addEventListener("change", () => setPinSeedSetting(this.globalPinSeedCheck.checked));
    gGen.appendChild(cFix.lbl);

    const hkWrap = el("label", "");
    hkWrap.style.display = "inline-flex";
    hkWrap.style.alignItems = "center";
    hkWrap.style.gap = "5px";
    hkWrap.style.fontSize = "12px";
    hkWrap.style.color = "#c9d1d9";
    this.hotkeyLabelEl = el("span", "", t(this.lang, "hotkeyLabel"));
    hkWrap.appendChild(this.hotkeyLabelEl);
    this.hotkeyInput = document.createElement("input");
    this.hotkeyInput.type = "text";
    this.hotkeyInput.readOnly = true;
    this.hotkeyInput.value = getHotkeySetting();
    this.hotkeyInput.title = t(this.lang, "hotkeyTitle");
    this.hotkeyInput.className = "ph-num-input";
    this.hotkeyInput.style.width = "120px";
    this.hotkeyInput.style.textAlign = "center";
    this.hotkeyInput.style.cursor = "pointer";
    this.hotkeyInput.dataset.phHotkeyCapture = "1";
    this.hotkeyInput.addEventListener("keydown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        this.hotkeyInput.blur();
        return;
      }
      const combo = formatKeyEvent(e);
      if (!combo) return;
      this.hotkeyInput.value = setHotkeySetting(combo);
      showToast?.(`快捷键已设为 ${combo}`);
    });
    hkWrap.appendChild(this.hotkeyInput);
    gGen.appendChild(hkWrap);

    const resetHkBtn = el("button", "ph-btn", t(this.lang, "hotkeyReset"));
    this.resetHkBtn = resetHkBtn;
    resetHkBtn.addEventListener("click", () => {
      this.hotkeyInput.value = setHotkeySetting(DEFAULT_HOTKEY);
      showToast?.(`快捷键已恢复为 ${DEFAULT_HOTKEY}`);
    });
    gGen.appendChild(resetHkBtn);

    const resetAllBtn = el("button", "ph-btn ph-btn-danger", t(this.lang, "resetAllBtn"));
    this.resetAllBtn = resetAllBtn;
    resetAllBtn.addEventListener("click", () => this.resetAllSettings());
    gGen.appendChild(resetAllBtn);
    this.settingsBar.appendChild(gGen);

    modal.appendChild(this.settingsBar);

    const body = el("div", "ph-body");

    const listPane = el("div", "ph-list-pane");
    this.listEl = el("div", "ph-list");
    listPane.appendChild(this.listEl);

    const pagination = el("div", "ph-pagination");
    this.prevBtn = el("button", "ph-btn", "上一页");
    this.prevBtn.addEventListener("click", () => {
      if (this.offset > 0) {
        this.offset = Math.max(0, this.offset - this.pageSize);
        this.refreshList();
      }
    });
    this.pageInfoEl = el("span", "", "0 条");
    this.nextBtn = el("button", "ph-btn", "下一页");
    this.nextBtn.addEventListener("click", () => {
      if (this.offset + this.pageSize < this.total) {
        this.offset += this.pageSize;
        this.refreshList();
      }
    });
    pagination.appendChild(this.prevBtn);
    pagination.appendChild(this.pageInfoEl);
    pagination.appendChild(this.nextBtn);
    listPane.appendChild(pagination);

    this.detailEl = el("div", "ph-detail-pane");
    this.detailEl.appendChild(el("div", "ph-empty", "选择左侧任意一条运行记录查看提示词与节点参数"));

    body.appendChild(listPane);
    body.appendChild(this.detailEl);
    modal.appendChild(body);
    this.overlay.appendChild(modal);
    document.body.appendChild(this.overlay);
  }

  applyLanguage() {
    const tr = (k) => t(this.lang, k);
    this.titleEl.textContent = tr("title");
    this.closeBtn.textContent = tr("close");
    this.langSelect.title = tr("langTitle");
    if (this.thumbPickSelect) this.thumbPickSelect.title = tr("pickRuleTitle");
    if (this.thumbPickOpts) {
      for (const item of Object.values(this.thumbPickOpts)) {
        item.el.textContent = tr(item.key);
      }
    }
    if (this.lblSettingsStorage) this.lblSettingsStorage.textContent = tr("settingsStorage");
    if (this.settingsDirInput) this.settingsDirInput.placeholder = tr("storageDirPh");
    if (this.browseDirBtn) this.browseDirBtn.textContent = tr("browseDirBtn");
    if (this.lblSettingsCleanup) this.lblSettingsCleanup.textContent = tr("settingsCleanup");
    if (this.lblSettingsThumb) this.lblSettingsThumb.textContent = tr("settingsThumb");
    if (this.lblSettingsGeneral) this.lblSettingsGeneral.textContent = tr("settingsGeneral");
    if (this.saveThumbBtn) this.saveThumbBtn.textContent = tr("saveThumbBtn");
    if (this.resetHkBtn) this.resetHkBtn.textContent = tr("hotkeyReset");
    if (this.resetAllBtn) this.resetAllBtn.textContent = tr("resetAllBtn");
    this.searchInput.placeholder = tr("searchPh");
    this.searchBtn.textContent = tr("searchBtn");
    this.clearSearchBtn.textContent = tr("clearSearch");
    this.refreshBtn.textContent = tr("refresh");
    this.exportBtn.textContent = tr("exportAll");
    this.settingsToggleBtn.textContent = tr("settingsBtn");
    this.settingsToggleBtn.title = tr("settingsBtnTitle");
    if (this.compareBtn) {
      this.compareBtn.textContent = `${tr("compareBtn")} (${this.compareIds.length}/2)`;
      this.compareBtn.title = tr("compareBtnTitle");
    }
    if (this.favFilterBtn) {
      this.favFilterBtn.textContent = this.favoriteOnly ? tr("favFilterOn") : tr("favFilterOff");
    }
    if (this.autoDaysLabelEl) this.autoDaysLabelEl.textContent = tr("cleanupDaysPrefix");
    if (this.autoDaysSuffixEl) this.autoDaysSuffixEl.textContent = tr("cleanupDaysSuffix");
    if (this.autoFailedLabelEl) this.autoFailedLabelEl.textContent = tr("cleanupFailPrefix");
    if (this.autoFailedSuffixEl) this.autoFailedSuffixEl.textContent = tr("cleanupFailSuffix");
    if (this.protectFavLabelEl) this.protectFavLabelEl.textContent = tr("protectFav");
    if (this.saveCleanupBtn) this.saveCleanupBtn.textContent = tr("saveCleanupBtn");
    if (this.runOldCleanupBtn) this.runOldCleanupBtn.textContent = tr("runOldCleanupBtn");
    if (this.runFailCleanupBtn) this.runFailCleanupBtn.textContent = tr("runFailCleanupBtn");
    if (this.cleanupNoteEl) this.cleanupNoteEl.textContent = tr("cleanupNote");
    if (this.thumbLabels) {
      for (const [k, node] of Object.entries(this.thumbLabels)) {
        if (node) node.textContent = tr(k);
      }
    }
    if (this.thumbPresetBtns) {
      for (const item of this.thumbPresetBtns) item.el.textContent = tr(item.key);
    }
    if (this.pinSeedDefaultLabelEl) this.pinSeedDefaultLabelEl.textContent = tr("pinSeedDefault");
    if (this.hotkeyLabelEl) this.hotkeyLabelEl.textContent = tr("hotkeyLabel");
    if (this.hotkeyInput) this.hotkeyInput.title = tr("hotkeyTitle");
    this.clearBtn.textContent = tr("clearAll");
    this.resetFilterBtn.textContent = tr("resetFilter");
    this.toLabelEl.textContent = tr("to");
    if (this.singleDayInput) { this.singleDayInput.title = tr("singleDayTitle"); this.singleDayInput.placeholder = tr("singleDayPh"); this.singleDayInput.lang = this.lang; }
    if (this.dateFromInput) { this.dateFromInput.title = tr("dateFromTitle"); this.dateFromInput.placeholder = tr("dateTimePh"); this.dateFromInput.lang = this.lang; }
    if (this.dateToInput) { this.dateToInput.title = tr("dateToTitle"); this.dateToInput.placeholder = tr("dateTimePh"); this.dateToInput.lang = this.lang; }
    this.migrateTextEl.textContent = tr("migrate");
    this.saveDirBtn.textContent = tr("saveSwitch");
    this.resetDirBtn.textContent = tr("resetDefault");
    this.prevBtn.textContent = tr("prev");
    this.nextBtn.textContent = tr("next");

    const stOpts = this.statusSelect.options;
    const stKeys = ["statusAll", "statusSuccess", "statusError", "statusQueued", "statusInterrupted"];
    for (let i = 0; i < stOpts.length && i < stKeys.length; i++) stOpts[i].textContent = tr(stKeys[i]);

    const dtOpts = this.datePresetSelect.options;
    const dtKeys = ["dateAll", "dateToday", "date7d", "date30d"];
    for (let i = 0; i < dtOpts.length && i < dtKeys.length; i++) dtOpts[i].textContent = tr(dtKeys[i]);

    if (this.workflowSelect.options.length > 0 && this.workflowSelect.options[0].value === "all") {
      this.workflowSelect.options[0].textContent = tr("wfAll");
    }

    const fab = document.getElementById("ph-fab-btn");
    if (fab) {
      fab.textContent = tr("fab");
      fab.title = tr("fabTitle");
    }

    if (this.selectedDetail) {
      this._renderDetail(this.selectedDetail);
    } else {
      this.detailEl.innerHTML = "";
      this.detailEl.appendChild(el("div", "ph-empty", tr("emptySelect")));
    }
    this.refreshList();
  }

  open() {
    this.overlay.classList.add("ph-open");
    this.refreshList();
  }

  close() {
    this.overlay.classList.remove("ph-open");
  }

  toggle() {
    if (this.overlay.classList.contains("ph-open")) this.close();
    else this.open();
  }

  async toggleSettingsBar() {
    const show = !this.settingsBar.classList.contains("ph-open");
    this.settingsBar.classList.toggle("ph-open", show);
    if (show) await this.loadStorageSettings();
  }

  async resetAllSettings() {
    if (!confirm("确定将清理规则、缩略图尺寸、快捷键、语言和固定种子选项全部恢复为默认吗？（不会修改存储路径，也不会删除历史记录）")) return;
    try {
      const resp = await api.fetchApi("/prompt_history/settings/reset", { method: "POST" });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || "恢复失败");
      setThumbCfg(DEFAULT_THUMB_CFG);
      setPinSeedSetting(true);
      setHotkeySetting(DEFAULT_HOTKEY);
      setSavedLang("zh-CN");
      this.lang = "zh-CN";
      if (this.langSelect) this.langSelect.value = "zh-CN";
      if (this.globalPinSeedCheck) this.globalPinSeedCheck.checked = true;
      if (this.hotkeyInput) this.hotkeyInput.value = DEFAULT_HOTKEY;
      if (this.thumbListWInput) this.thumbListWInput.value = String(DEFAULT_THUMB_CFG.list_width);
      if (this.thumbDetailWInput) this.thumbDetailWInput.value = String(DEFAULT_THUMB_CFG.detail_width);
      if (this.thumbBoxWInput) this.thumbBoxWInput.value = String(DEFAULT_THUMB_CFG.list_box_w);
      if (this.thumbBoxHInput) this.thumbBoxHInput.value = String(DEFAULT_THUMB_CFG.list_box_h);
      if (this.thumbPickSelect) this.thumbPickSelect.value = DEFAULT_THUMB_CFG.pick_rule;
      if (data.cleanup) {
        this.autoDaysCheck.checked = !!data.cleanup.auto_cleanup_days_enabled;
        this.autoDaysInput.value = String(data.cleanup.auto_cleanup_days ?? 30);
        this.autoFailedCheck.checked = !!data.cleanup.auto_cleanup_failed_enabled;
        this.autoFailedDaysInput.value = String(data.cleanup.auto_cleanup_failed_days ?? 7);
        this.protectFavCheck.checked = data.cleanup.protect_favorites !== false;
      }
      this.applyLanguage();
      this.refreshList?.();
      if (this.selectedDetail) this._renderDetail(this.selectedDetail);
      showToast?.("已恢复默认设置");
    } catch (err) {
      showToast?.(`恢复默认设置失败: ${err.message}`, true);
    }
  }

  async saveThumbSettings() {
    const payload = {
      list_width: Math.max(64, Math.min(1024, Number(this.thumbListWInput.value) || 256)),
      detail_width: Math.max(128, Math.min(1600, Number(this.thumbDetailWInput.value) || 640)),
      list_box_w: Math.max(48, Math.min(240, Number(this.thumbBoxWInput.value) || 96)),
      list_box_h: Math.max(48, Math.min(200, Number(this.thumbBoxHInput.value) || 72)),
      pick_rule: normPickRule(this.thumbPickSelect?.value),
    };
    try {
      const resp = await api.fetchApi("/prompt_history/settings/thumbnails", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || "保存失败");
      const saved = data.thumbnails || payload;
      setThumbCfg(saved);
      this.thumbListWInput.value = String(saved.list_width);
      this.thumbDetailWInput.value = String(saved.detail_width);
      this.thumbBoxWInput.value = String(saved.list_box_w);
      this.thumbBoxHInput.value = String(saved.list_box_h);
      showToast?.(`已保存缩略图尺寸：列表 ${saved.list_width}px / 详情 ${saved.detail_width}px`);
      this.refreshList?.();
      if (this.selectedDetail) this._renderDetail(this.selectedDetail);
    } catch (err) {
      showToast?.(`保存失败: ${err.message}`, true);
    }
  }

  async saveCleanupSettings() {
    try {
      const resp = await api.fetchApi("/prompt_history/settings/cleanup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          auto_cleanup_days_enabled: this.autoDaysCheck.checked,
          auto_cleanup_days: Number(this.autoDaysInput.value || 30),
          auto_cleanup_failed_enabled: this.autoFailedCheck.checked,
          auto_cleanup_failed_days: Number(this.autoFailedDaysInput.value || 0),
          protect_favorites: this.protectFavCheck.checked,
        }),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      showToast("已保存清理策略（下次启动 ComfyUI 自动生效）");
    } catch (err) {
      showToast(`保存失败: ${err.message}`, true);
    }
  }

  async runManualCleanup(opts) {
    if (!confirm("确定立即执行清理吗？（已勾选保护收藏时不会删除收藏记录）")) return;
    try {
      const resp = await api.fetchApi("/prompt_history/cleanup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(opts),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
      showToast(`已清理 ${data.removed_total || 0} 条记录`);
      this.selectedId = null;
      this.offset = 0;
      this.refreshList();
    } catch (err) {
      showToast(`清理失败: ${err.message}`, true);
    }
  }

  async toggleFavorite(id, nextState) {
    try {
      const resp = await api.fetchApi(`/prompt_history/favorite/${encodeURIComponent(id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ is_favorite: nextState }),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      if (this.selectedDetail && String(this.selectedDetail.id) === String(id)) {
        this.selectedDetail.is_favorite = nextState;
      }
      showToast(nextState ? "已加入收藏" : "已取消收藏");
      this.refreshList();
    } catch (err) {
      showToast(`操作失败: ${err.message}`, true);
    }
  }

  toggleCompareId(id) {
    const idx = this.compareIds.indexOf(id);
    if (idx >= 0) {
      this.compareIds.splice(idx, 1);
    } else {
      if (this.compareIds.length >= 2) this.compareIds.shift();
      this.compareIds.push(id);
    }
    this.compareBtn.textContent = `${t(this.lang, "compareBtn")} (${this.compareIds.length}/2)`;
    this.compareBtn.classList.toggle("ph-btn-primary", this.compareIds.length === 2);
  }

  async openCompareView() {
    if (this.compareIds.length < 2) {
      showToast("请先在记录详情里点击「加入对比」选择 2 条记录", true);
      return;
    }
    this.detailEl.innerHTML = "";
    this.detailEl.appendChild(el("div", "ph-empty", "正在加载两条记录对比…"));
    try {
      const [r1, r2] = await Promise.all([
        api.fetchApi(`/prompt_history/detail/${encodeURIComponent(this.compareIds[0])}`).then((r) => r.json()),
        api.fetchApi(`/prompt_history/detail/${encodeURIComponent(this.compareIds[1])}`).then((r) => r.json()),
      ]);
      this._renderCompareView(r1, r2);
    } catch (err) {
      this.detailEl.innerHTML = "";
      this.detailEl.appendChild(el("div", "ph-empty", `对比加载失败: ${err.message}`));
    }
  }

  _renderCompareView(a, b) {
    this.detailEl.innerHTML = "";
    const head = el("div", "ph-detail-header");
    head.appendChild(el("strong", "", `参数对比：${a.created_iso || a.id}  VS  ${b.created_iso || b.id}`));
    const right = el("div", "ph-detail-actions");
    const diffLbl = el("label", "ph-btn");
    diffLbl.style.display = "inline-flex";
    diffLbl.style.alignItems = "center";
    diffLbl.style.gap = "5px";
    diffLbl.style.cursor = "pointer";
    const diffCb = document.createElement("input");
    diffCb.type = "checkbox";
    diffCb.checked = this.diffOnlyChanges;
    diffCb.style.margin = "0";
    diffCb.addEventListener("change", () => {
      this.diffOnlyChanges = diffCb.checked;
      this._renderCompareView(a, b);
    });
    diffLbl.appendChild(diffCb);
    diffLbl.appendChild(el("span", "", t(this.lang, "cmpDiffOnly")));
    right.appendChild(diffLbl);
    const clearCmp = el("button", "ph-btn", t(this.lang, "cmpClearBtn"));
    clearCmp.addEventListener("click", () => {
      this.compareIds = [];
      this.compareBtn.textContent = `${t(this.lang, "compareBtn")} (0/2)`;
      this.compareBtn.classList.remove("ph-btn-primary");
      if (this.selectedDetail) this._renderDetail(this.selectedDetail);
    });
    right.appendChild(clearCmp);
    head.appendChild(right);
    this.detailEl.appendChild(head);

    const rows = [];
    const pushRow = (group, key, valA, valB) => {
      const sA = typeof valA === "object" ? JSON.stringify(valA) : String(valA ?? "");
      const sB = typeof valB === "object" ? JSON.stringify(valB) : String(valB ?? "");
      const changed = sA !== sB;
      if (this.diffOnlyChanges && !changed) return;
      rows.push({ group, key, sA, sB, changed });
    };

    pushRow("基础", "工作流", a.workflow_name, b.workflow_name);
    pushRow("基础", "状态", a.status, b.status);
    pushRow("基础", "耗时(s)", a.duration_sec, b.duration_sec);

    const mapSeeds = (r) => Object.fromEntries((r.seeds || []).map((s) => [`#${s.node_id} ${s.title}.${s.key}`, s.value]));
    const sa = mapSeeds(a), sb = mapSeeds(b);
    for (const k of new Set([...Object.keys(sa), ...Object.keys(sb)])) pushRow("随机种子", k, sa[k], sb[k]);

    const joinTexts = (arr) => (arr || []).map((x) => x.text).join("\n---\n");
    pushRow("提示词", "运行后输出/合并文本", joinTexts(a.runtime_texts), joinTexts(b.runtime_texts));
    pushRow("提示词", "正向提示词", joinTexts(a.positive_prompts), joinTexts(b.positive_prompts));
    pushRow("提示词", "反向提示词", joinTexts(a.negative_prompts), joinTexts(b.negative_prompts));

    const mapParams = (r) => {
      const out = {};
      for (const n of (r.nodes || [])) {
        for (const [k, v] of Object.entries(n.params || {})) {
          out[`#${n.node_id} ${n.title} · ${k}`] = v;
        }
      }
      return out;
    };
    const pa = mapParams(a), pb = mapParams(b);
    for (const k of new Set([...Object.keys(pa), ...Object.keys(pb)])) pushRow("节点参数", k, pa[k], pb[k]);

    if (rows.length === 0) {
      this.detailEl.appendChild(el("div", "ph-empty", "两条记录在当前筛选下完全一致，取消「仅显示差异」可查看全部项。"));
      return;
    }

    const table = el("table", "ph-diff-table");
    const thead = el("thead", "");
    const htr = el("tr", "");
    htr.appendChild(el("th", "", "分组 / 字段"));
    htr.appendChild(el("th", "", `记录 A (${a.created_iso || a.id})`));
    htr.appendChild(el("th", "", `记录 B (${b.created_iso || b.id})`));
    thead.appendChild(htr);
    table.appendChild(thead);

    const tbody = el("tbody", "");
    for (const r of rows) {
      const tr = el("tr", r.changed ? "ph-diff-changed" : "");
      tr.appendChild(el("td", "", `[${r.group}] ${r.key}`));
      tr.appendChild(el("td", "ph-diff-val-a", r.sA || "（空）"));
      tr.appendChild(el("td", "ph-diff-val-b", r.sB || "（空）"));
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    this.detailEl.appendChild(table);
  }

  async loadStorageSettings() {
    try {
      const resp = await api.fetchApi("/prompt_history/settings");
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const s = await resp.json();
      this.settingsDirInput.value = s.data_dir || "";
      let hint = `当前生效: ${s.db_path}  |  默认目录: ${s.default_dir}`;
      if (s.env_override) {
        hint += "  （注意：当前启动环境变量已指定路径，重启后环境变量优先级高于界面设置）";
      }
      this.settingsHintEl.textContent = hint;
      if (s.cleanup) {
        this.autoDaysCheck.checked = !!s.cleanup.auto_cleanup_days_enabled;
        this.autoDaysInput.value = String(s.cleanup.auto_cleanup_days ?? 30);
        this.autoFailedCheck.checked = !!s.cleanup.auto_cleanup_failed_enabled;
        this.autoFailedDaysInput.value = String(s.cleanup.auto_cleanup_failed_days ?? 7);
        this.protectFavCheck.checked = s.cleanup.protect_favorites !== false;
      }
      if (s.thumbnails) {
        setThumbCfg(s.thumbnails);
        if (this.thumbListWInput) this.thumbListWInput.value = String(s.thumbnails.list_width ?? 256);
        if (this.thumbDetailWInput) this.thumbDetailWInput.value = String(s.thumbnails.detail_width ?? 640);
        if (this.thumbBoxWInput) this.thumbBoxWInput.value = String(s.thumbnails.list_box_w ?? 96);
        if (this.thumbBoxHInput) this.thumbBoxHInput.value = String(s.thumbnails.list_box_h ?? 72);
        if (this.thumbPickSelect) this.thumbPickSelect.value = normPickRule(s.thumbnails.pick_rule);
      }
    } catch (err) {
      this.settingsHintEl.textContent = `读取设置失败: ${err.message}`;
    }
  }

  async saveStorageSettings(resetDefault = false) {
    const payload = resetDefault
      ? { reset_default: true, migrate: this.migrateCheckbox.checked }
      : { data_dir: this.settingsDirInput.value.trim(), migrate: this.migrateCheckbox.checked };
    if (!resetDefault && !payload.data_dir) {
      showToast("请先输入存放目录路径", true);
      return;
    }
    try {
      const resp = await api.fetchApi("/prompt_history/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
      const msg = data.migrated_count > 0
        ? `已切换路径并迁移 ${data.migrated_count} 条记录`
        : "已切换历史记录存放路径";
      showToast(msg);
      if (payload.migrate && data.old_data_dir && (data.migrated_count > 0 || (data.old_dir_size_bytes || 0) > 0)) {
        showMigrationNoticeModal({
          count: data.migrated_count,
          oldDir: data.old_data_dir,
          oldSize: data.old_dir_size_human || "0 B",
        }, this.lang);
      }
      this.selectedId = null;
      this.offset = 0;
      await this.loadStorageSettings();
      await this.refreshList();
    } catch (err) {
      showToast(`保存失败: ${err.message}`, true);
    }
  }

  async refreshWorkflows() {
    try {
      const resp = await api.fetchApi("/prompt_history/workflows");
      if (!resp.ok) return;
      const data = await resp.json();
      const current = this.workflow;
      this.workflowSelect.innerHTML = "";
      const allOpt = el("option", "", t(this.lang, "wfAll"));
      allOpt.value = "all";
      this.workflowSelect.appendChild(allOpt);
      for (const wf of (data.workflows || [])) {
        const opt = el("option", "", `${wf.name} (${wf.count})`);
        opt.value = wf.name;
        this.workflowSelect.appendChild(opt);
      }
      this.workflowSelect.value = current;
      if (this.workflowSelect.value !== current) {
        this.workflowSelect.value = "all";
        this.workflow = "all";
      }
    } catch {}
  }

  async refreshList() {
    this.refreshWorkflows();
    const params = new URLSearchParams({
      q: this.query,
      status: this.status,
      workflow: this.workflow,
      date_from: this.dateFrom,
      date_to: this.dateTo,
      favorite: this.favoriteOnly ? "1" : "0",
      limit: String(this.pageSize),
      offset: String(this.offset),
    });
    try {
      const resp = await api.fetchApi(`/prompt_history/list?${params.toString()}`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      this.total = data.total || 0;
      if (data.db_path) {
        this.dbPathEl.textContent = data.db_path;
        this.dbPathEl.title = `数据库: ${data.db_path}\n单条快照目录: ${data.records_dir || ""}`;
      }
      this._renderList(data.items || []);
    } catch (err) {
      this.listEl.innerHTML = "";
      this.listEl.appendChild(el("div", "ph-empty", `加载失败: ${err.message}`));
    }
  }

  _renderList(items) {
    this.listEl.innerHTML = "";
    const start = this.total === 0 ? 0 : this.offset + 1;
    const end = Math.min(this.offset + items.length, this.total);
    this.pageInfoEl.textContent = `${start}-${end} / 共 ${this.total} 条`;
    this.prevBtn.disabled = this.offset <= 0;
    this.nextBtn.disabled = this.offset + this.pageSize >= this.total;

    if (items.length === 0) {
      this.listEl.appendChild(el("div", "ph-empty", t(this.lang, "emptyList")));
      return;
    }

    for (const item of items) {
      const card = el("div", `ph-item${this.selectedId === item.id ? " ph-active" : ""}`);
      card.dataset.runId = String(item.id);
      card.addEventListener("click", () => this.selectRun(item.id));

      const rowWrap = el("div", "ph-item-row");
      const firstImg = pickPrimaryMedia(item.outputs);
      if (firstImg) {
        const thumb = document.createElement("img");
        const _tc = getThumbCfg();
        thumb.className = "ph-item-thumb";
        thumb.style.width = `${_tc.list_box_w}px`;
        thumb.style.height = `${_tc.list_box_h}px`;
        thumb.src = buildThumbUrl(item.prompt_id, firstImg, _tc.list_width);
        thumb.loading = "lazy";
        thumb.style.cursor = firstImg.kind === "videos" ? "pointer" : "zoom-in";
        thumb.title = firstImg.kind === "videos" ? `${firstImg.filename || ""}（点击加载并播放视频）` : `${firstImg.filename || ""}（点击查看原图）`;
        thumb.addEventListener("click", (e) => {
          e.stopPropagation();
          openMediaLightbox(firstImg);
        });
        const thumbCol = el("div", "");
        thumbCol.style.display = "flex";
        thumbCol.style.flexDirection = "column";
        thumbCol.style.alignItems = "center";
        thumbCol.style.gap = "3px";
        thumbCol.style.flexShrink = "0";
        thumbCol.style.width = `${_tc.list_box_w}px`;
        if (firstImg.kind === "videos") {
          const vWrap = el("div", "");
          vWrap.style.position = "relative";
          vWrap.style.display = "inline-flex";
          thumb.onerror = () => thumbCol.remove();
          vWrap.appendChild(thumb);
          const playBadge = el("span", "", "▶");
          Object.assign(playBadge.style, {
            position: "absolute", left: "50%", top: "50%", transform: "translate(-50%, -50%)",
            width: "24px", height: "24px", borderRadius: "50%",
            background: "rgba(0,0,0,0.68)", color: "#fff", fontSize: "11px",
            display: "flex", alignItems: "center", justifyContent: "center",
            pointerEvents: "none", border: "1px solid rgba(255,255,255,0.6)",
          });
          vWrap.appendChild(playBadge);
          thumbCol.appendChild(vWrap);
        } else {
          thumb.onerror = () => thumbCol.remove();
          thumbCol.appendChild(thumb);
        }
        const listResEl = el("div", "", "");
        listResEl.style.fontSize = "10px";
        listResEl.style.color = "#8b949e";
        listResEl.style.lineHeight = "1.2";
        listResEl.style.textAlign = "center";
        listResEl.style.wordBreak = "break-all";
        thumbCol.appendChild(listResEl);
        fetchMediaMeta(firstImg).then((lbl) => { if (lbl) listResEl.textContent = lbl; });
        if (firstImg.kind === "images" || firstImg.kind === "gifs") {
          const cpImgBtn = el("button", "ph-btn", t(this.lang, "copyImgBtn"));
          cpImgBtn.style.padding = "1px 5px";
          cpImgBtn.style.fontSize = "10px";
          cpImgBtn.title = t(this.lang, "copyImgTitle");
          cpImgBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            copyImageToClipboard(firstImg);
          });
          thumbCol.appendChild(cpImgBtn);
          const allVids = (item.outputs || []).filter((o) => o && o.kind === "videos");
          if (allVids.length) {
            const finalVids = allVids.filter((o) => (o.type || "output") === "output");
            const playTarget = finalVids.length ? finalVids[finalVids.length - 1] : allVids[allVids.length - 1];
            const pvBtn = el("button", "ph-btn", t(this.lang, "playVideoBtn"));
            pvBtn.style.padding = "1px 5px";
            pvBtn.style.fontSize = "10px";
            pvBtn.title = `${t(this.lang, "playVideoTitle")}: ${playTarget.filename || ""}`;
            pvBtn.addEventListener("click", (e) => {
              e.stopPropagation();
              openMediaLightbox(playTarget);
            });
            thumbCol.appendChild(pvBtn);
          }
        }
        rowWrap.appendChild(thumbCol);
      }
      const mainCol = el("div", "ph-item-main");
      const top = el("div", "ph-item-top");
      top.appendChild(el("span", "", item.created_iso || ""));
      const starBtn = el("button", `ph-star-btn${item.is_favorite ? " ph-starred" : ""}`, item.is_favorite ? "★" : "☆");
      starBtn.title = item.is_favorite ? t(this.lang, "favTitleRemove") : t(this.lang, "favTitleAdd");
      starBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.toggleFavorite(item.id, !item.is_favorite);
      });
      top.appendChild(starBtn);
      const badge = el("span", `ph-badge ph-badge-${item.status || "queued"}`, t(this.lang, {success:"statusSuccess",error:"statusError",queued:"statusQueued",interrupted:"statusInterrupted"}[item.status] || item.status));
      top.appendChild(badge);
      mainCol.appendChild(top);

      if (item.workflow_name || item.primary_node) {
        const tagLine = el("div", "", `${item.workflow_name || "workflow"} · ${item.primary_node || "node"}`);
        tagLine.style.fontSize = "11px";
        tagLine.style.color = "#79c0ff";
        tagLine.style.marginBottom = "3px";
        tagLine.style.whiteSpace = "nowrap";
        tagLine.style.overflow = "hidden";
        tagLine.style.textOverflow = "ellipsis";
        mainCol.appendChild(tagLine);
      }

      const previewEl = el("div", "ph-item-preview", "");
      appendHighlightedText(previewEl, item.summary_prompt || t(this.lang, "noPrompt"), this.query);
      mainCol.appendChild(previewEl);

      const meta = el("div", "ph-item-meta");
      meta.appendChild(el("span", "", `${item.node_count || 0} ${t(this.lang, "nodesUnit")}`));
      if (item.duration_sec !== null && item.duration_sec !== undefined) {
        meta.appendChild(el("span", "", `${item.duration_sec}s`));
      }
      if (item.outputs && item.outputs.length > 0) {
        meta.appendChild(el("span", "", `${item.outputs.length} ${t(this.lang, "outputsUnit")}`));
      }
      mainCol.appendChild(meta);
      rowWrap.appendChild(mainCol);
      card.appendChild(rowWrap);
      this.listEl.appendChild(card);
    }

    if (this.selectedId === null && items.length > 0) {
      this.selectRun(items[0].id);
    }
  }

  async selectRun(id) {
    this.selectedId = id;
    this._syncActiveCard();
    this.detailEl.innerHTML = "";
    this.detailEl.appendChild(el("div", "ph-empty", t(this.lang, "loadingDetail")));
    try {
      const resp = await api.fetchApi(`/prompt_history/detail/${encodeURIComponent(id)}`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const detail = await resp.json();
      this.selectedDetail = detail;
      this._renderDetail(detail);
      this._syncActiveCard();
    } catch (err) {
      this.detailEl.innerHTML = "";
      this.detailEl.appendChild(el("div", "ph-empty", `加载详情失败: ${err.message}`));
    }
  }

  _syncActiveCard() {
    Array.from(this.listEl.querySelectorAll(".ph-item")).forEach((node) => {
      node.classList.toggle("ph-active", node.dataset.runId === String(this.selectedId));
    });
  }

  _renderPromptSection(title, prompts, cardKind) {
    if (!prompts || prompts.length === 0) return null;
    const sec = el("div", "ph-section");
    const h = el("div", "ph-section-title");
    h.appendChild(el("span", "", `${title} (${prompts.length})`));
    const copyAllBtn = el("button", "ph-btn", t(this.lang, "copyAll"));
    copyAllBtn.addEventListener("click", () => {
      copyText(prompts.map((p) => p.text).join("\n\n"), `已复制${title}`);
    });
    h.appendChild(copyAllBtn);
    sec.appendChild(h);

    for (const p of prompts) {
      const card = el("div", `ph-prompt-card ${cardKind}`);
      const meta = el("div", "ph-prompt-meta");
      meta.appendChild(el("span", "", `#${p.node_id} ${p.title} (${p.class_type}) · ${p.key}`));
      const cp = el("button", "ph-btn", t(this.lang, "copy"));
      cp.addEventListener("click", () => copyText(p.text, "提示词已复制"));
      meta.appendChild(cp);
      card.appendChild(meta);
      const preEl = el("pre", "ph-prompt-text", "");
      appendHighlightedText(preEl, p.text, this.query);
      card.appendChild(preEl);
      sec.appendChild(card);
    }
    return sec;
  }

  _renderDetail(d) {
    this.detailEl.innerHTML = "";

    const head = el("div", "ph-detail-header");
    const info = el("div", "");
    const line1 = el("div", "");
    line1.style.display = "flex";
    line1.style.alignItems = "center";
    line1.style.gap = "8px";
    line1.appendChild(el("strong", "", d.created_iso || ""));
    line1.appendChild(el("span", `ph-badge ph-badge-${d.status || "queued"}`, t(this.lang, {success:"statusSuccess",error:"statusError",queued:"statusQueued",interrupted:"statusInterrupted"}[d.status] || d.status)));
    if (d.duration_sec !== null && d.duration_sec !== undefined) {
      line1.appendChild(el("span", "", `${t(this.lang, "durationLabel")} ${d.duration_sec}s`));
    }
    info.appendChild(line1);

    if (d.record_file) {
      const fileLine = el("div", "", `${t(this.lang, "recFile")}: ${d.record_file}`);
      fileLine.style.fontSize = "11.5px";
      fileLine.style.color = "#79c0ff";
      fileLine.style.marginTop = "4px";
      fileLine.style.wordBreak = "break-all";
      info.appendChild(fileLine);
    }

    const idLine = el("div", "", `${t(this.lang, "wfLabel")}: ${d.workflow_name || "workflow"}  ·  ${t(this.lang, "mainNodeLabel")}: ${d.primary_node || "node"}  ·  Prompt ID: ${d.prompt_id}`);
    idLine.style.fontSize = "11.5px";
    idLine.style.color = "#8b949e";
    idLine.style.marginTop = "3px";
    idLine.style.display = "flex";
    idLine.style.flexWrap = "wrap";
    idLine.style.alignItems = "center";
    idLine.style.gap = "8px";
    const renameBtn = el("button", "ph-btn", t(this.lang, "renameBtn"));
    renameBtn.style.padding = "1px 7px";
    renameBtn.style.fontSize = "11px";
    const renameBar = el("div", "");
    renameBar.style.display = "none";
    renameBar.style.marginTop = "6px";
    renameBar.style.padding = "8px 10px";
    renameBar.style.border = "1px solid #30363d";
    renameBar.style.borderRadius = "6px";
    renameBar.style.background = "#0d1117";
    renameBar.style.gap = "8px";
    renameBar.style.alignItems = "center";
    renameBar.style.flexWrap = "wrap";
    const renameInput = document.createElement("input");
    renameInput.type = "text";
    renameInput.value = d.workflow_name || "";
    renameInput.placeholder = t(this.lang, "renamePh");
    renameInput.className = "ph-search";
    renameInput.style.minWidth = "200px";
    renameInput.style.flex = "1";
    const scopeLabel = el("label", "");
    scopeLabel.style.display = "inline-flex";
    scopeLabel.style.alignItems = "center";
    scopeLabel.style.gap = "4px";
    scopeLabel.style.fontSize = "12px";
    scopeLabel.style.color = "#c9d1d9";
    const scopeChk = document.createElement("input");
    scopeChk.type = "checkbox";
    scopeChk.checked = isGenericWorkflowName(d.workflow_name);
    scopeLabel.appendChild(scopeChk);
    scopeLabel.appendChild(el("span", "", `${t(this.lang, "renameScope")} (${d.workflow_name || "workflow"})`));
    const saveRnBtn = el("button", "ph-btn ph-btn-primary", t(this.lang, "saveBtn"));
    const cancelRnBtn = el("button", "ph-btn", t(this.lang, "cancelBtn"));
    saveRnBtn.addEventListener("click", async () => {
      const newName = renameInput.value.trim();
      if (!newName) return;
      saveRnBtn.disabled = true;
      try {
        const body = scopeChk.checked
          ? { mode: "by_name", old_name: d.workflow_name || "workflow", new_name: newName }
          : { mode: "single", run_id: d.id, new_name: newName };
        const resp = await fetch("/prompt_history/rename_workflow", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        if (resp.ok) {
          const res = await resp.json();
          renameBar.style.display = "none";
          await this.loadWorkflows?.();
          await this.loadList();
          await this.selectRun(d.id);
          this.showToast?.(`已更新 ${res.updated || 1} 条记录的工作流名称`);
        }
      } finally {
        saveRnBtn.disabled = false;
      }
    });
    cancelRnBtn.addEventListener("click", () => { renameBar.style.display = "none"; });
    renameBtn.addEventListener("click", () => {
      renameBar.style.display = renameBar.style.display === "none" ? "flex" : "none";
      if (renameBar.style.display === "flex") renameInput.focus();
    });
    renameInput.addEventListener("keydown", (e) => { if (e.key === "Enter") saveRnBtn.click(); });
    idLine.appendChild(renameBtn);
    renameBar.appendChild(renameInput);
    renameBar.appendChild(scopeLabel);
    renameBar.appendChild(saveRnBtn);
    renameBar.appendChild(cancelRnBtn);
    info.appendChild(idLine);
    info.appendChild(renameBar);
    head.appendChild(info);

    const actions = el("div", "ph-detail-actions");
    const favBtn = el("button", `ph-btn${d.is_favorite ? " ph-btn-primary" : ""}`, d.is_favorite ? t(this.lang, "favAddedBtn") : t(this.lang, "favAddBtn"));
    favBtn.addEventListener("click", () => {
      this.toggleFavorite(d.id, !d.is_favorite).then(() => {
        if (this.selectedDetail && this.selectedDetail.id === d.id) this._renderDetail(this.selectedDetail);
      });
    });
    actions.appendChild(favBtn);

    const isCmp = this.compareIds.includes(d.id);
    const cmpBtn = el("button", `ph-btn${isCmp ? " ph-btn-primary" : ""}`, isCmp ? t(this.lang, "cmpAddedBtn") : t(this.lang, "cmpAddBtn"));
    cmpBtn.addEventListener("click", () => {
      this.toggleCompareId(d.id);
      this._renderDetail(d);
    });
    actions.appendChild(cmpBtn);
    if (d.workflow) {
      const pinLabel = el("label", "ph-btn");
      pinLabel.style.display = "inline-flex";
      pinLabel.style.alignItems = "center";
      pinLabel.style.gap = "5px";
      pinLabel.style.cursor = "pointer";
      pinLabel.title = "开启后，恢复工作流时会自动回填记录中的实际种子，并将 control_after_generate 改为 fixed";

      const pinCheckbox = document.createElement("input");
      pinCheckbox.type = "checkbox";
      pinCheckbox.checked = getPinSeedSetting();
      pinCheckbox.style.margin = "0";
      pinCheckbox.style.cursor = "pointer";
      pinCheckbox.addEventListener("change", () => setPinSeedSetting(pinCheckbox.checked));

      pinLabel.appendChild(pinCheckbox);
      pinLabel.appendChild(el("span", "", t(this.lang, "pinSeed")));
      actions.appendChild(pinLabel);

      const restoreBtn = el("button", "ph-btn ph-btn-primary", t(this.lang, "restoreBtn"));
      restoreBtn.addEventListener("click", async () => {
        try {
          await app.loadGraphData(d.workflow);
          if (pinCheckbox.checked) {
            const count = applyExecutedSeedsAsFixed(d.prompt);
            showToast(count > 0 ? `已恢复工作流并固定 ${count} 个种子为 Fixed` : "已恢复工作流到画布");
          } else {
            showToast("已恢复工作流到画布（保留原种子模式）");
          }
          this.close();
        } catch (err) {
          showToast(`恢复失败: ${err.message}`, true);
        }
      });
      actions.appendChild(restoreBtn);
    }
    if (d.workflow) {
      const exportWfBtn = el("button", "ph-btn", t(this.lang, "exportWfBtn"));
      exportWfBtn.title = "导出标准 ComfyUI 工作流文件，对方可直接拖进画布查看完整节点图";
      exportWfBtn.addEventListener("click", () => {
        window.open(`/prompt_history/export_workflow/${encodeURIComponent(d.id)}`, "_blank");
      });
      actions.appendChild(exportWfBtn);
    }
    const exportOneBtn = el("button", "ph-btn", t(this.lang, "exportOneBtn"));
    exportOneBtn.addEventListener("click", () => {
      window.open(`/prompt_history/export_one/${encodeURIComponent(d.id)}`, "_blank");
    });
    actions.appendChild(exportOneBtn);

    const copyApiBtn = el("button", "ph-btn", t(this.lang, "copyApiBtn"));
    copyApiBtn.addEventListener("click", () => {
      copyText(JSON.stringify(d.prompt || {}, null, 2), "已复制 API JSON");
    });
    actions.appendChild(copyApiBtn);

    const delBtn = el("button", "ph-btn ph-btn-danger", t(this.lang, "delBtn"));
    delBtn.addEventListener("click", async () => {
      if (!confirm("确定删除这条运行记录及其快照文件吗？")) return;
      const resp = await api.fetchApi(`/prompt_history/delete/${encodeURIComponent(d.id)}`, { method: "DELETE" });
      if (resp.ok) {
        this.selectedId = null;
        this.selectedDetail = null;
        this.detailEl.innerHTML = "";
        this.detailEl.appendChild(el("div", "ph-empty", "已删除该记录"));
        showToast("已删除");
        this.refreshList();
      }
    });
    actions.appendChild(delBtn);
    head.appendChild(actions);
    this.detailEl.appendChild(head);

    if (d.error_message) {
      this.detailEl.appendChild(el("div", "ph-error-box", `错误信息：\n${d.error_message}`));
    }

    // 1. Random seeds FIRST
    const seeds = d.seeds || [];
    if (seeds.length > 0) {
      const seedSec = el("div", "ph-section");
      const sh = el("div", "ph-section-title");
      sh.appendChild(el("span", "", `${t(this.lang, "secSeeds")} (${seeds.length})`));
      const copySeedsBtn = el("button", "ph-btn", t(this.lang, "copyAllSeeds"));
      copySeedsBtn.addEventListener("click", () => {
        copyText(seeds.map((s) => `${s.title} (${s.key}): ${s.value}`).join("\n"), "已复制随机种子");
      });
      sh.appendChild(copySeedsBtn);
      seedSec.appendChild(sh);

      const seedCard = el("div", "ph-prompt-card ph-prompt-card-other");
      const table = el("table", "ph-param-table");
      for (const s of seeds) {
        const tr = el("tr", "");
        tr.appendChild(el("td", "ph-param-key", `#${s.node_id} ${s.title} (${s.key})`));
        const valTd = el("td", "ph-param-val", String(s.value));
        valTd.style.fontWeight = "600";
        valTd.style.color = "#f2cc60";
        tr.appendChild(valTd);
        const btnTd = el("td", "");
        btnTd.style.width = "70px";
        btnTd.style.textAlign = "right";
        const cp = el("button", "ph-btn", t(this.lang, "copy"));
        cp.addEventListener("click", () => copyText(String(s.value), "种子已复制"));
        btnTd.appendChild(cp);
        tr.appendChild(btnTd);
        table.appendChild(tr);
      }
      seedCard.appendChild(table);
      seedSec.appendChild(seedCard);
      this.detailEl.appendChild(seedSec);
    }

    // 2. Prompts next (runtime merged/enhanced outputs first, then positive/negative/other)
    const rtSec = this._renderPromptSection(t(this.lang, "secRuntime"), d.runtime_texts, "ph-prompt-card-pos");
    if (rtSec) this.detailEl.appendChild(rtSec);
    const posSec = this._renderPromptSection(t(this.lang, "secPos"), d.positive_prompts, "ph-prompt-card-pos");
    if (posSec) this.detailEl.appendChild(posSec);
    const negSec = this._renderPromptSection(t(this.lang, "secNeg"), d.negative_prompts, "ph-prompt-card-neg");
    if (negSec) this.detailEl.appendChild(negSec);
    const otherSec = this._renderPromptSection(t(this.lang, "secOther"), d.other_prompts, "ph-prompt-card-other");
    if (otherSec) this.detailEl.appendChild(otherSec);

    // 3. Explanatory / note texts
    const noteSec = this._renderPromptSection(t(this.lang, "secNotes"), d.notes, "ph-prompt-card-other");
    if (noteSec) this.detailEl.appendChild(noteSec);

    if (d.outputs && d.outputs.length > 0) {
      const sec = el("div", "ph-section");
      sec.appendChild(el("div", "ph-section-title", `${t(this.lang, "secOutputs")} (${d.outputs.length})`));
      const gal = el("div", "ph-gallery");
      for (const out of d.outputs) {
        const card = el("div", "ph-thumb-card");
        const url = buildMediaUrl(out);
        if (out.kind === "images" || out.kind === "gifs") {
          const img = document.createElement("img");
          img.src = buildThumbUrl(d.prompt_id, out, getThumbCfg().detail_width);
          img.loading = "lazy";
          img.style.cursor = "zoom-in";
          img.title = `${out.filename || ""}（点击查看原图）`;
          img.addEventListener("click", () => openMediaLightbox(out));
          img.onerror = () => {
            const miss = el("div", "", t(this.lang, "fileMissing"));
            miss.style.padding = "18px 8px";
            miss.style.color = "#8b949e";
            miss.style.textAlign = "center";
            img.replaceWith(miss);
          };
          card.appendChild(img);
        } else if (out.kind === "videos") {
          const vWrap = el("div", "");
          vWrap.style.position = "relative";
          vWrap.style.display = "inline-flex";
          vWrap.style.alignItems = "center";
          vWrap.style.justifyContent = "center";
          vWrap.style.cursor = "pointer";
          vWrap.title = `${out.filename || ""}（点击加载并播放源视频）`;
          const vImg = document.createElement("img");
          vImg.src = buildThumbUrl(d.prompt_id, out, getThumbCfg().detail_width);
          vImg.loading = "lazy";
          vImg.onerror = () => {
            const miss = el("div", "", t(this.lang, "clickPlayVideo"));
            miss.style.padding = "22px 12px";
            miss.style.color = "#8b949e";
            vImg.replaceWith(miss);
          };
          const playBtn = el("div", "", "▶");
          Object.assign(playBtn.style, {
            position: "absolute", left: "50%", top: "50%", transform: "translate(-50%, -50%)",
            width: "44px", height: "44px", borderRadius: "50%",
            background: "rgba(0,0,0,0.68)", color: "#fff", fontSize: "18px",
            display: "flex", alignItems: "center", justifyContent: "center",
            pointerEvents: "none", border: "2px solid rgba(255,255,255,0.75)",
          });
          vWrap.appendChild(vImg);
          vWrap.appendChild(playBtn);
          vWrap.addEventListener("click", () => openMediaLightbox(out));
          card.appendChild(vWrap);
        } else if (out.kind === "audio") {
          const aud = document.createElement("audio");
          aud.src = url;
          aud.controls = true;
          card.appendChild(aud);
        } else {
          const link = el("a", "", out.kind || "file");
          link.href = url;
          link.target = "_blank";
          link.style.display = "block";
          link.style.padding = "12px 8px";
          link.style.color = "#58a6ff";
          card.appendChild(link);
        }
        if (out.kind === "images" || out.kind === "gifs" || out.kind === "videos") {
          const resRow = el("div", "", "");
          resRow.style.padding = "4px 8px 0";
          resRow.style.fontSize = "11px";
          resRow.style.color = "#58a6ff";
          resRow.style.display = "flex";
          resRow.style.alignItems = "center";
          resRow.style.justifyContent = "space-between";
          resRow.style.gap = "6px";
          const resText = el("span", "", "");
          resRow.appendChild(resText);
          fetchMediaMeta(out).then((lbl) => { if (lbl) resText.textContent = lbl; });
          if (out.kind === "images" || out.kind === "gifs") {
            const cpBtn = el("button", "ph-btn", t(this.lang, "copyImgBtn"));
            cpBtn.style.padding = "1px 6px";
            cpBtn.style.fontSize = "11px";
            cpBtn.title = t(this.lang, "copyImgTitle");
            cpBtn.addEventListener("click", () => copyImageToClipboard(out));
            resRow.appendChild(cpBtn);
          }
          card.appendChild(resRow);
        }
        const nameRow = el("div", "ph-thumb-name", out.filename);
        nameRow.title = `${out.subfolder ? out.subfolder + "/" : ""}${out.filename}（点击复制文件名）`;
        nameRow.style.cursor = "pointer";
        nameRow.addEventListener("click", () => copyText(out.filename, t(this.lang, "copied")));
        card.appendChild(nameRow);
        gal.appendChild(card);
      }
      sec.appendChild(gal);
      this.detailEl.appendChild(sec);
    }

    const nodes = d.nodes || [];
    const nodeSec = el("div", "ph-section");
    const nh = el("div", "ph-section-title");
    nh.appendChild(el("span", "", `${t(this.lang, "secNodes")} (${nodes.length})`));
    const filterInput = el("input", "ph-input");
    filterInput.type = "text";
    filterInput.placeholder = t(this.lang, "filterNodePh");
    filterInput.style.width = "200px";
    nh.appendChild(filterInput);
    nodeSec.appendChild(nh);

    const nodesContainer = el("div", "");
    const renderNodes = (kw = "") => {
      nodesContainer.innerHTML = "";
      const k = kw.trim().toLowerCase();
      for (const n of nodes) {
        const blob = `${n.node_id} ${n.title} ${n.class_type} ${JSON.stringify(n.params || {})}`.toLowerCase();
        if (k && !blob.includes(k)) continue;

        const card = el("details", "ph-node-card");
        if (k || nodes.length <= 8) card.open = true;

        const sum = el("summary", "ph-node-summary");
        sum.appendChild(el("span", "", `#${n.node_id}  ${n.title}`));
        sum.appendChild(el("span", "ph-node-class", n.class_type));
        card.appendChild(sum);

        const paramEntries = Object.entries(n.params || {});
        const linkEntries = Object.entries(n.links || {});
        if (paramEntries.length > 0 || linkEntries.length > 0) {
          const table = el("table", "ph-param-table");
          for (const [pk, pv] of paramEntries) {
            const tr = el("tr", "");
            tr.appendChild(el("td", "ph-param-key", pk));
            const valStr = typeof pv === "object" ? JSON.stringify(pv) : String(pv);
            tr.appendChild(el("td", "ph-param-val", valStr));
            table.appendChild(tr);
          }
          for (const [lk, lv] of linkEntries) {
            const tr = el("tr", "");
            tr.appendChild(el("td", "ph-param-key", `↗ ${lk}`));
            const td = el("td", "ph-param-val", lv);
            td.style.color = "#8b949e";
            tr.appendChild(td);
            table.appendChild(tr);
          }
          card.appendChild(table);
        } else {
          const empty = el("div", "", t(this.lang, "noStaticParams"));
          empty.style.padding = "8px 12px";
          empty.style.fontSize = "12px";
          empty.style.color = "#8b949e";
          card.appendChild(empty);
        }
        nodesContainer.appendChild(card);
      }
    };
    filterInput.addEventListener("input", () => renderNodes(filterInput.value));
    renderNodes("");
    nodeSec.appendChild(nodesContainer);
    this.detailEl.appendChild(nodeSec);
  }
}

function mountFloatingButton(panel) {
  if (document.getElementById("ph-fab-btn")) return;
  const fab = el("button", "ph-fab", t(panel.lang, "fab"));
  fab.id = "ph-fab-btn";
  fab.type = "button";
  fab.title = t(panel.lang, "fabTitle");
  // Inline fallback styles ensure visibility even if CSS is blocked or delayed
  Object.assign(fab.style, {
    position: "fixed",
    right: "18px",
    bottom: "76px",
    zIndex: "99999",
    background: "#1f6feb",
    color: "#ffffff",
    border: "1px solid #58a6ff",
    borderRadius: "999px",
    padding: "9px 15px",
    fontSize: "13px",
    fontWeight: "600",
    cursor: "pointer",
    boxShadow: "0 4px 16px rgba(0, 0, 0, 0.55)",
    display: "inline-flex",
    alignItems: "center",
    gap: "6px",
  });
  fab.addEventListener("click", () => panel.toggle());
  document.body.appendChild(fab);
}

app.registerExtension({
  name: "ComfyUI.PromptHistory",
  async setup() {
    installPromptWorkflowHooks();
    const panel = new PromptHistoryPanel();
    mountFloatingButton(panel);
    if (panel.lang !== "zh-CN") panel.applyLanguage();

    document.addEventListener("keydown", (e) => {
      if (e.target && e.target.dataset && e.target.dataset.phHotkeyCapture) return;
      if (matchesHotkey(e, getHotkeySetting())) {
        e.preventDefault();
        panel.toggle();
      }
    });
    startWorkflowRenameWatcher(() => {
      if (panel?.overlay?.classList?.contains("ph-open")) {
        panel.loadWorkflows?.();
        panel.loadList?.();
      }
    });
    console.log(`[ComfyUI-PromptHistory v1.18.5] 前端已加载（点击右下角蓝色「历史记录」或按 ${getHotkeySetting()}）`);
  },
});
