const STORAGE_KEY = "demandAllocationPlanner.phase1.v1";

// Cloudflare Worker URL that backs GET/POST /api/state (see cf-worker/worker.js).
// Fill this in after deploying the Worker - e.g. "https://monthly-tracker-api.YOURNAME.workers.dev".
// Left blank, the app just runs on localStorage only (no team sync).
const API_BASE = "https://monthly-tracker-api.moskople.workers.dev";
const CHANNELS = ["Project", "Retail", "Direct", "Export", "CAB_SCSC", "CAB_NTS"];
const DOMESTIC_CHANNELS = ["Project", "Retail", "Direct"];

const channelMeta = {
  Project: { label: "Project", className: "project" },
  Retail: { label: "Retail", className: "retail" },
  Direct: { label: "Direct", className: "direct" },
  Export: { label: "Export", className: "export" },
  CAB_SCSC: { label: "CAB SCSC", className: "cab" },
  CAB_NTS: { label: "CAB NTS", className: "cab" },
  SCM_BUFFER: { label: "SCM Buffer", className: "cab" },
};

const app = {
  state: loadState(),
  previewRows: [],
  previewBatch: null,
  currentAllocation: [],
  selectedLotDias: [],
  editingLotId: null,
};

// --- Access gate ---------------------------------------------------------
// A light deterrent, not real access control: the page is publicly
// reachable, and this check runs entirely in the browser, so anyone who
// views the page source can find these hashes. It only stops a casual
// passer-by who doesn't dig further - never put anything here that
// actually needs to stay secret.
const AUTH_STORAGE_KEY = "monthlyTracker.auth.v1";
const AUTH_HASHES = [
  "8698616a6419549cd9c035d5e250c81c6cefff11ff31c9602bf2ff5aa3e06b7f",
  "9335bcf86fc2a92e06c1e41ca48a120b1f2e3285e274aa4136ca8e6201ba0eee",
  "ebdac3c98535aaf946e697680be79579e80a17d5e993ba9779cba0eae39a63ff",
  "511425f1125b98b09c7b636c27a56b0be1fff185717d5233144fd02ddf0cddab",
  "283f3aceea5cb2cbd51a2f0c66905752e51882cf977eee1bf9dc2eca500934db",
];

async function hashText(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function isAuthed() {
  return localStorage.getItem(AUTH_STORAGE_KEY) === "1";
}

function checkAuth() {
  const overlay = $("authOverlay");
  if (isAuthed()) {
    overlay.classList.add("hidden");
  } else {
    overlay.classList.remove("hidden");
    $("authInput").focus();
  }
}

async function handleAuthSubmit(event) {
  event.preventDefault();
  const value = $("authInput").value.trim();
  const hash = await hashText(value);
  $("authInput").value = "";
  if (AUTH_HASHES.includes(hash)) {
    localStorage.setItem(AUTH_STORAGE_KEY, "1");
    $("authError").textContent = "";
    checkAuth();
  } else {
    $("authError").textContent = "รหัสไม่ถูกต้อง";
    $("authInput").focus();
  }
}
let lastLotDiaOptionsKey = null;
let lastCalculatedDiaKey = null;
// Once true, changing a reference field (lotQty, Export, CAB, SCM Buffer,
// rounding) stops auto-recalculating the Allocation Preview so it doesn't
// clobber numbers the user already typed/pasted directly into the table.
// Before that first manual touch, every reference-field change should
// refresh the suggestion live - otherwise changing e.g. lotQty after the
// first auto-calc silently leaves the table showing numbers for the old
// quantity, which looks like the app forgot what you just typed.
let allocationManuallyEdited = false;

// Current page per paginated table, keyed by the table's tbody id. Tables
// with unbounded growth (lot history, ledgers, audit log, import preview)
// page instead of scrolling in a fixed-height box - flip through screens
// of a comfortable size instead of hunting inside a tiny scroll area.
const pageState = {};
const PAGE_SIZE = 15;

function paginate(key, rows, pageSize = PAGE_SIZE) {
  const totalPages = Math.max(1, Math.ceil(rows.length / pageSize));
  const page = Math.min(Math.max(pageState[key] || 1, 1), totalPages);
  pageState[key] = page;
  const start = (page - 1) * pageSize;
  return { pageRows: rows.slice(start, start + pageSize), page, totalPages };
}

function renderPager(pagerId, key, page, totalPages, rerender) {
  const el = $(pagerId);
  if (!el) return;
  if (totalPages <= 1) {
    el.innerHTML = "";
    return;
  }
  el.innerHTML = `
    <button type="button" class="ghost pager-btn" data-dir="-1" ${page <= 1 ? "disabled" : ""}>‹ ก่อนหน้า</button>
    <span class="pager-info">หน้า ${page} / ${totalPages}</span>
    <button type="button" class="ghost pager-btn" data-dir="1" ${page >= totalPages ? "disabled" : ""}>ถัดไป ›</button>
  `;
  el.querySelectorAll(".pager-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      pageState[key] += Number(btn.dataset.dir);
      rerender();
    });
  });
}

const $ = (id) => document.getElementById(id);
const fmt = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const pctFmt = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });

document.addEventListener("DOMContentLoaded", init);

function init() {
  $("authForm").addEventListener("submit", handleAuthSubmit);
  checkAuth();

  const month = currentMonth();
  ["dashboardMonth", "demandMonth", "lotMonth", "historyMonth"].forEach((id) => {
    $(id).value = month;
  });

  document.querySelectorAll(".tab").forEach((button) => {
    button.addEventListener("click", () => {
      resetLotFormMode();
      setView(button.dataset.view);
    });
  });
  document.querySelectorAll("[data-nav]").forEach((button) => {
    button.addEventListener("click", () => {
      resetLotFormMode();
      setView(button.dataset.nav);
    });
  });

  $("dashboardMonth").addEventListener("change", syncMonthControls);
  $("demandMonth").addEventListener("change", syncMonthControls);
  $("lotMonth").addEventListener("change", syncMonthControls);
  $("historyMonth").addEventListener("change", syncMonthControls);

  $("demandFile").addEventListener("change", handleFileInput);
  $("dropzone").addEventListener("dragover", handleDragOver);
  $("dropzone").addEventListener("dragleave", handleDragLeave);
  $("dropzone").addEventListener("drop", handleDrop);
  $("loadSampleBtn").addEventListener("click", loadSampleDemand);
  $("clearPreviewBtn").addEventListener("click", clearPreview);
  $("previewPasteBtn").addEventListener("click", previewPastedDemand);
  $("importPreviewBtn").addEventListener("click", importPreview);

  [
    "lotMonth",
    "lotQty",
    "exportQty",
    "cabScscQty",
    "cabNtsQty",
    "bufferPlanQty",
    "roundingIncrement",
  ].forEach((id) => $(id).addEventListener("input", refreshLotScope));
  LOT_QTY_FIELD_SEQUENCE.forEach((id) => {
    $(id).addEventListener("paste", (event) => {
      event.preventDefault();
      pasteIntoFieldSequence(LOT_QTY_FIELD_SEQUENCE, id, event.clipboardData.getData("text"));
    });
  });
  ["productionStart", "productionEnd"].forEach((id) => $(id).addEventListener("input", updateLotNo));
  $("suggestLotBtn").addEventListener("click", calculateLot);
  $("confirmLotBtn").addEventListener("click", () => (app.editingLotId ? saveLotRevision() : confirmLot()));
  $("finalConfirmLotBtn").addEventListener("click", confirmLotFinal);
  $("startNewLotBtn").addEventListener("click", startNewLot);
  $("lotEditSelect").addEventListener("change", () => {
    const lotId = $("lotEditSelect").value;
    if (lotId) editLot(lotId);
  });

  $("exportJsonBtn").addEventListener("click", exportJson);
  $("resetBtn").addEventListener("click", resetLocalData);

  $("syncNowBtn").addEventListener("click", () => pullFromServer(true));
  updateSyncStatusUI();
  pullFromServer();

  renderAll();
}

function currentMonth() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

function blankState() {
  return {
    demandRows: [],
    importBatches: [],
    lots: [],
    allocationLines: [],
    receivedLedger: [],
    scmLedger: [],
    auditLog: [],
  };
}

function loadState() {
  try {
    return { ...blankState(), ...JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}") };
  } catch {
    return blankState();
  }
}

function saveLocalCache() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(app.state));
}

// Every state change lands in localStorage immediately (fast, always
// available even if the server is briefly unreachable), and is also pushed
// to this PC's central server so everyone else on the office network sees
// it. If the server can't be reached, saving still succeeds locally - the
// next successful pull/push just catches back up.
function saveState() {
  saveLocalCache();
  pushToServer();
}

// --- Central server sync (one host PC, plain HTTP, same office LAN) ------
// No SharePoint/Graph API/login/File System Access API involved: server.py
// serves the static files AND a tiny /api/state endpoint backed by one JSON
// file on the host PC's disk. Every browser on the LAN just talks HTTP to
// it like any normal website.

let serverReachable = null; // null = not checked yet

async function pullFromServer(showToastOnSuccess) {
  if (!API_BASE) {
    updateSyncStatusUI();
    return;
  }
  try {
    const res = await fetch(`${API_BASE}/api/state`, { cache: "no-store" });
    if (!res.ok) throw new Error("bad response");
    const parsed = await res.json();
    serverReachable = true;
    if (parsed && Object.keys(parsed).length) {
      app.state = { ...blankState(), ...parsed };
      saveLocalCache();
      app.currentAllocation = [];
      app.editingLotId = null;
      renderAll();
    }
    updateSyncStatusUI();
    if (showToastOnSuccess) showToast("ดึงข้อมูลล่าสุดจาก server กลางแล้ว");
  } catch {
    serverReachable = false;
    updateSyncStatusUI();
  }
}

async function pushToServer() {
  if (!API_BASE) return;
  try {
    const res = await fetch(`${API_BASE}/api/state`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(app.state),
    });
    serverReachable = res.ok;
  } catch {
    serverReachable = false;
  }
  updateSyncStatusUI();
}

function updateSyncStatusUI() {
  const el = $("syncStatus");
  if (!API_BASE) {
    el.textContent = "ยังไม่ตั้งค่า server กลาง (ใช้ข้อมูลในเครื่องนี้เท่านั้น)";
    el.className = "status-pill plan";
  } else if (serverReachable === null) {
    el.textContent = "กำลังเชื่อมต่อ server กลาง...";
    el.className = "status-pill progress";
  } else if (serverReachable) {
    el.textContent = "เชื่อมต่อ server กลางแล้ว";
    el.className = "status-pill actual";
  } else {
    el.textContent = "ต่อ server กลางไม่ได้ (ใช้ข้อมูลในเครื่องนี้ชั่วคราว)";
    el.className = "status-pill plan";
  }
}

function uid(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`.toUpperCase();
}

function numberValue(value) {
  if (value === null || value === undefined) return 0;
  const text = String(value).replace(/,/g, "").trim();
  if (!text || text === "-" || text === "–") return 0;
  const n = Number(text);
  return Number.isFinite(n) ? n : 0;
}

function textValue(value) {
  return value === null || value === undefined ? "" : String(value).trim();
}

function normalizeHeader(value) {
  return textValue(value)
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/[().:_/-]/g, "");
}

function sum(rows, getter) {
  return rows.reduce((total, row) => total + numberValue(getter(row)), 0);
}

function channelLabel(channel) {
  return channelMeta[channel]?.label || channel;
}

function channelName(channel) {
  const meta = channelMeta[channel] || { label: channel, className: "" };
  return `<span class="channel-dot ${meta.className}"></span>${meta.label}`;
}

function setView(view) {
  document.querySelectorAll(".tab").forEach((button) => {
    button.classList.toggle("active", button.dataset.view === view);
  });
  document.querySelectorAll(".view").forEach((panel) => {
    panel.classList.toggle("active", panel.id === `${view}View`);
  });
  renderAll();
}

function syncMonthControls(event) {
  const value = event.target.value;
  ["dashboardMonth", "demandMonth", "lotMonth", "historyMonth"].forEach((id) => {
    if ($(id).value !== value) $(id).value = value;
  });
  renderAll();
}

function renderAll() {
  renderDashboard();
  renderLotDiaOptions();
  refreshLotScope();
  renderHistory();
  renderLotEditSelect();
}

// Plain-text version of lotStatusBadge() for use inside a <select> option,
// which can't render the colored <span> badge markup.
function lotStatusText(lot) {
  if (lot.finalConfirmedAt) return "ปิด Lot สมบูรณ์";
  if (lot.revisions && lot.revisions.length) return `มี Rev. ${lot.revisions.length} รอบ`;
  if (lot.actualConfirmedAt) return "ยอดจริง";
  return "แผน";
}

// Quick-jump dropdown on the "สร้าง Lot" page itself so picking a lot to add
// a Rev. to or close doesn't require switching to History and finding its
// row first - just a shortcut into the same editLot() flow.
function renderLotEditSelect() {
  const select = $("lotEditSelect");
  const lots = app.state.lots.slice().reverse();
  select.innerHTML =
    `<option value="">-- เลือก Lot --</option>` +
    lots
      .map(
        (lot) =>
          `<option value="${escapeAttr(lot.id)}">${escapeHtml(lot.lotNo)} (${escapeHtml(lot.dia)}) - ${lotStatusText(lot)}</option>`,
      )
      .join("");
  select.value = app.editingLotId || "";
}

function renderDashboard() {
  const month = $("dashboardMonth").value || currentMonth();
  const demandRows = app.state.demandRows.filter((row) => row.month === month);
  const lots = app.state.lots.filter((lot) => lot.month === month);
  const totals = summarizeDemand(demandRows);
  $("dashboardMetrics").innerHTML = [
    metric("แถว", demandRows.length),
    metric("Project", totals.Project),
    metric("Retail", totals.Retail),
    metric("Direct", totals.Direct),
    metric("Export", totals.Export),
    metric("CAB", totals.CAB_SCSC + totals.CAB_NTS),
  ].join("");

  const byDia = summarizeDemandByDia(demandRows);
  $("dashboardDemandRows").innerHTML =
    byDia
      .map(
        (row) => `<tr>
          <td class="text">${escapeHtml(row.matGroup || "-")}</td>
          <td>${fmtQty(row.Project)}</td>
          <td>${fmtQty(row.Retail)}</td>
          <td>${fmtQty(row.Direct)}</td>
          <td>${fmtQty(row.Export)}</td>
          <td>${fmtQty(row.CAB_SCSC + row.CAB_NTS)}</td>
          <td>${fmtQty(row.total)}</td>
        </tr>`,
      )
      .join("") || emptyRow(7, "ยังไม่มีข้อมูล Demand");

  if (renderDashboard.lastMonth !== month) {
    pageState.dashboardLotRows = 1;
    renderDashboard.lastMonth = month;
  }
  const lotsPage = paginate("dashboardLotRows", lots.slice().reverse(), 8);
  $("dashboardLotRows").innerHTML =
    lotsPage.pageRows
      .map(
        (lot) => `<tr>
          <td class="text">${escapeHtml(lot.lotNo)}</td>
          <td class="text">${escapeHtml(lot.dia)}</td>
          <td>${fmtQty(lot.actualQty ?? lot.lotQty)}</td>
          <td>${fmtQty(lot.domesticFinalQty)}</td>
          <td>${fmtQty(lot.scmFinalQty)}</td>
          <td class="text">${lotStatusBadge(lot)}</td>
        </tr>`,
      )
      .join("") || emptyRow(6, "ยังไม่มี Lot ที่ยืนยัน");
  renderPager("dashboardLotRowsPager", "dashboardLotRows", lotsPage.page, lotsPage.totalPages, renderDashboard);
}

function modeLabel(mode) {
  const map = {
    cumulative_balance: "จัดสรรสะสม",
    priority_fulfill_first: "Priority (Export)",
    make_to_order_manual: "Make-to-Order (กรอกเอง)",
    buffer_reserve: "สำรอง SCM",
  };
  return map[mode] || mode;
}

function sourceTypeLabel(type) {
  const map = { allocation_run: "จากการจัดสรร Lot", scm_distribution: "แจกจ่าย SCM Buffer" };
  return map[type] || type;
}

function actionLabel(action) {
  const map = {
    import_demand: "นำเข้า Demand",
    confirm_lot: "ยืนยัน Lot",
    distribute_scm_buffer: "แจกจ่าย SCM Buffer",
  };
  return map[action] || action;
}

function metric(label, value) {
  return `<div class="metric"><span>${escapeHtml(label)}</span><strong>${fmtQty(value)}</strong></div>`;
}

function summaryItem(label, value) {
  return `<div class="summary-item"><span>${escapeHtml(label)}</span><strong>${fmtQty(value)}</strong></div>`;
}

function fmtQty(value) {
  const n = numberValue(value);
  return fmt.format(n);
}

function summarizeDemand(rows) {
  return {
    Project: sum(rows, (row) => row.Project),
    Retail: sum(rows, (row) => row.Retail),
    Direct: sum(rows, (row) => row.Direct),
    Export: sum(rows, (row) => row.Export),
    CAB_SCSC: sum(rows, (row) => row.CAB_SCSC),
    CAB_NTS: sum(rows, (row) => row.CAB_NTS),
  };
}

// Mat.Group = category + size stuck together (e.g. "RB12", "DB16") - falls
// back to the size alone for rows imported before the Cat. column existed.
// This is the scope key used throughout Create Lot now (not raw size alone),
// so RB12 and DB12 show up as two distinct, separately selectable groups
// instead of being silently merged into one "12" bucket.
function matGroupOf(row) {
  const dia = textValue(row.dia) || "-";
  const cat = textValue(row.cat).trim().toUpperCase();
  return cat ? `${cat}${dia}` : dia;
}

function summarizeDemandByDia(rows) {
  const map = new Map();
  rows.forEach((row) => {
    const matGroup = matGroupOf(row);
    if (!map.has(matGroup)) {
      map.set(matGroup, { matGroup, Project: 0, Retail: 0, Direct: 0, Export: 0, CAB_SCSC: 0, CAB_NTS: 0, total: 0 });
    }
    const bucket = map.get(matGroup);
    CHANNELS.forEach((channel) => {
      bucket[channel] += numberValue(row[channel]);
      bucket.total += numberValue(row[channel]);
    });
  });
  return [...map.values()].sort((a, b) => a.matGroup.localeCompare(b.matGroup, undefined, { numeric: true }));
}

function handleDragOver(event) {
  event.preventDefault();
  $("dropzone").classList.add("dragover");
}

function handleDragLeave() {
  $("dropzone").classList.remove("dragover");
}

function handleDrop(event) {
  event.preventDefault();
  $("dropzone").classList.remove("dragover");
  const file = event.dataTransfer.files?.[0];
  if (file) previewFile(file);
}

function handleFileInput(event) {
  const file = event.target.files?.[0];
  if (file) previewFile(file);
  event.target.value = "";
}

async function previewFile(file) {
  try {
    const month = $("demandMonth").value || currentMonth();
    let grid;
    if (/\.(xlsx)$/i.test(file.name)) {
      grid = await parseXlsxFile(file);
    } else {
      grid = parseDelimitedText(await file.text());
    }
    const rows = inferDemandRows(grid, month, file.name);
    showPreview(rows, file.name);
  } catch (error) {
    showToast(`อ่านไฟล์ไม่สำเร็จ: ${error.message}`);
  }
}

function previewPastedDemand() {
  try {
    const text = $("pasteDemand").value;
    if (!text.trim()) {
      showToast("ยังไม่มีข้อมูล pasted data");
      return;
    }
    const rows = inferDemandRows(parseDelimitedText(text), $("demandMonth").value || currentMonth(), "pasted-data");
    showPreview(rows, "pasted-data");
  } catch (error) {
    showToast(`อ่าน pasted data ไม่สำเร็จ: ${error.message}`);
  }
}

function clearPreview() {
  app.previewRows = [];
  app.previewBatch = null;
  pageState.previewRows = 1;
  $("pasteDemand").value = "";
  $("previewStatus").textContent = "ยังไม่มี Preview";
  $("previewSummary").innerHTML = "";
  $("previewRows").innerHTML = "";
  $("previewRowsPager").innerHTML = "";
  $("previewNotice").textContent = "ยังไม่มีข้อมูล preview";
  $("importPreviewBtn").disabled = true;
}

function renderPreviewRows() {
  const rowsPage = paginate("previewRows", app.previewRows, 50);
  $("previewRows").innerHTML = rowsPage.pageRows
    .map(
      (row) => `<tr>
        <td class="text">${escapeHtml(row.plant)}</td>
        <td>${escapeHtml(row.dia)}</td>
        <td class="text">${escapeHtml(row.grade)}</td>
        <td>${escapeHtml(row.length)}</td>
        <td class="text">${escapeHtml(row.code)}</td>
        <td>${fmtQty(row.Project)}</td>
        <td>${fmtQty(row.Retail)}</td>
        <td>${fmtQty(row.Direct)}</td>
        <td>${fmtQty(row.Export)}</td>
        <td>${fmtQty(row.CAB_SCSC)}</td>
        <td>${fmtQty(row.CAB_NTS)}</td>
      </tr>`,
    )
    .join("");
  renderPager("previewRowsPager", "previewRows", rowsPage.page, rowsPage.totalPages, renderPreviewRows);
}

function showPreview(rows, sourceName) {
  if (!rows.length) {
    throw new Error("ไม่พบแถว demand ที่ map ได้");
  }
  app.previewRows = rows;
  app.previewBatch = {
    id: uid("IMPORT"),
    month: rows[0].month,
    sourceName,
    uploadedAt: new Date().toISOString(),
    rowCount: rows.length,
  };
  pageState.previewRows = 1;
  const totals = summarizeDemand(rows);
  $("previewStatus").textContent = `${rows.length} แถว`;
  $("previewSummary").innerHTML = [
    summaryItem("Project", totals.Project),
    summaryItem("Retail", totals.Retail),
    summaryItem("Direct", totals.Direct),
    summaryItem("Export", totals.Export),
    summaryItem("CAB", totals.CAB_SCSC + totals.CAB_NTS),
  ].join("");
  renderPreviewRows();
  $("previewNotice").textContent = `แหล่งที่มา: ${sourceName}`;
  $("importPreviewBtn").disabled = false;
}

function importPreview() {
  if (!app.previewRows.length || !app.previewBatch) return;
  const month = app.previewBatch.month;
  const existingRows = app.state.demandRows.filter((row) => row.month === month);
  const existingLots = app.state.lots.filter((lot) => lot.month === month);

  if (existingRows.length) {
    const lotWarning = existingLots.length
      ? `\n\n⚠ เดือนนี้มี Lot ที่ยืนยันแล้ว ${existingLots.length} รายการ — Lot เก่าจะไม่เปลี่ยน แต่การคำนวณ Lot ถัดไปจะใช้ demand ชุดใหม่`
      : "";
    const proceed = confirm(
      `เดือนนี้มี demand เดิมอยู่แล้ว ${existingRows.length} แถว การนำเข้าครั้งนี้จะแทนที่ข้อมูลเดิมทั้งหมดของเดือนนี้ (ไม่ใช่บวกเพิ่ม)${lotWarning}\n\nดำเนินการต่อหรือไม่?`,
    );
    if (!proceed) return;
  }

  const batch = {
    ...app.previewBatch,
    totals: summarizeDemand(app.previewRows),
    status: "imported",
    replacedRowCount: existingRows.length,
  };
  const rows = app.previewRows.map((row) => ({ ...row, batchId: batch.id }));

  app.state.demandRows = app.state.demandRows.filter((row) => row.month !== month);
  app.state.demandRows.push(...rows);
  app.state.importBatches.push(batch);
  app.state.auditLog.push({
    id: uid("AUDIT"),
    time: new Date().toISOString(),
    action: "import_demand",
    tableName: "DemandLines",
    recordId: batch.id,
    note: existingRows.length
      ? `${rows.length} demand rows from ${batch.sourceName} (แทนที่ของเดิม ${existingRows.length} แถว)`
      : `${rows.length} demand rows from ${batch.sourceName}`,
  });
  saveState();
  clearPreview();
  ["dashboardMonth", "lotMonth", "historyMonth"].forEach((id) => ($(id).value = batch.month));
  renderAll();
  setView("dashboard");
  showToast(existingRows.length ? `นำเข้า demand แล้ว (แทนที่ของเดิม ${existingRows.length} แถว)` : "นำเข้า demand แล้ว");
}

function loadSampleDemand() {
  const month = $("demandMonth").value || currentMonth();
  const rows = sampleDemandRows(month);
  showPreview(rows, "ตัวอย่าง 16mm");
}

function sampleDemandRows(month) {
  const raw = [
    ["SCSC", "DB", 16, "FE550SD", 12, "FRDTGI55SD161200SP", 0, 0, 0, 2800, 0],
    ["SCSC", "DB", 16, "500N", 6, "FRDTG500NX160600SP", 0, 0, 0, 1560, 0],
    ["SCSC", "DB", 16, "SD40", 10, "FRDTGTD40X161000SP", 1200, 1500, 70, 30, 30],
    ["SCSC", "DB", 16, "SD40", 12, "FRDTGTD40X161200SP", 1200, 1200, 1470, 0, 0],
    ["SCSC", "DB", 16, "SD50", 12, "FRDTGTD50X161200SP", 0, 0, 160, 0, 128],
    ["SCSC", "DB", 16, "SD40N", 10, "FRDTGTD40N161000SP", 1000, 1000, 90, 0, 0],
    ["SCSC", "DB", 16, "SD40N", 12, "FRDTGTD40N161200SP", 1000, 800, 960, 0, 158],
    ["SCSC", "DB", 16, "SD50N", 10, "FRDTGTD50N161000SP", 0, 0, 0, 0, 88],
    ["SCSC", "DB", 16, "SD50N", 12, "FRDTGTD50N161200SP", 0, 0, 0, 0, 64],
  ];
  return raw.map((row, index) => ({
    id: uid("DMD"),
    month,
    plant: row[0],
    cat: row[1],
    dia: String(row[2]),
    grade: row[3],
    length: String(row[4]),
    code: row[5],
    Project: row[6],
    Retail: row[7],
    Direct: row[8],
    Export: row[9],
    CAB_SCSC: row[10],
    CAB_NTS: 0,
    sourceRow: index + 1,
  }));
}

const REQUIRED_HEADER_KEYS = ["plant", "dia", "grade", "length", "code"];
const CHANNEL_HEADER_KEYS = ["project", "retail", "direct", "export", "cab"];

function missingRequiredHeaders(headerMap) {
  return REQUIRED_HEADER_KEYS.filter((key) => headerMap[key] === undefined);
}

function hasChannelHeaders(headerMap) {
  const missing = CHANNEL_HEADER_KEYS.filter((key) => headerMap[key] === undefined);
  return missing.length < CHANNEL_HEADER_KEYS.length;
}

function inferDemandRows(grid, month, sourceName) {
  const headerMap = inferHeaders(grid);
  const missing = missingRequiredHeaders(headerMap);
  if (missing.length) {
    throw new Error(`หา column ไม่พบ: ${missing.join(", ")}`);
  }
  if (!hasChannelHeaders(headerMap)) {
    throw new Error("หา column channel ไม่พบ");
  }

  const startRow = headerMap.startRow;
  const rows = [];
  for (let r = startRow; r < grid.length; r += 1) {
    const row = grid[r] || [];
    const plant = textValue(row[headerMap.plant]);
    const code = textValue(row[headerMap.code]);
    const dia = textValue(row[headerMap.dia]);
    const grade = textValue(row[headerMap.grade]);
    if (!plant && !code && !dia && !grade) continue;
    if (/total/i.test(`${plant} ${code} ${grade}`)) continue;
    if (!code && !dia) continue;

    // Only DB (Deformed Bar) and RB (Round Bar) are in scope for this
    // planner - other categories (ANGLE, CB, CHANNEL, SBQ, DBs/RBs variants,
    // etc.) get dropped entirely at import, not just hidden. Only applies
    // when the source file actually has a Cat./Category column - files
    // without one (e.g. the 16mm sample, plain CSV) are unaffected.
    const cat = textValue(row[headerMap.cat]);
    if (headerMap.cat !== undefined) {
      const catUpper = cat.trim().toUpperCase();
      if (catUpper !== "DB" && catUpper !== "RB") continue;
    }

    const cabQty = sumHeaderCols(row, headerMap.cabCols);
    const isNts = /^NTS/i.test(plant);
    const demandRow = {
      id: uid("DMD"),
      month,
      plant,
      cat,
      dia,
      grade,
      length: textValue(row[headerMap.length]),
      code,
      Project: sumHeaderCols(row, headerMap.projectCols),
      Retail: sumHeaderCols(row, headerMap.retailCols),
      Direct: sumHeaderCols(row, headerMap.directCols),
      Export: sumHeaderCols(row, headerMap.exportCols),
      CAB_SCSC: isNts ? 0 : cabQty,
      CAB_NTS: isNts ? cabQty : 0,
      totalDemand: numberValue(row[headerMap.totalDemand]),
      sourceName,
      sourceRow: r + 1,
    };
    if (CHANNELS.some((channel) => numberValue(demandRow[channel]) > 0)) {
      rows.push(demandRow);
    }
  }
  return rows;
}

// Some real exports have more than one column matching a channel name (e.g. a
// legacy unused "Project 1" column next to the real "Project 1,2" column) -
// collect every matching column per channel and sum them when reading rows,
// instead of only trusting the first column found.
function sumHeaderCols(row, cols) {
  return (cols || []).reduce((n, c) => n + numberValue(row[c]), 0);
}

function inferHeaders(grid) {
  const map = {};
  const patterns = {
    plant: (h) => h === "plant",
    cat: (h) => h === "cat" || h === "category",
    dia: (h) => h === "dia" || h === "diameter" || h === "diamm",
    grade: (h) => h === "grade",
    length: (h) => h === "length",
    code: (h) => h === "code" || h === "sku",
    project: (h) => h.includes("project"),
    retail: (h) => h.includes("retail"),
    direct: (h) => h.includes("direct"),
    export: (h) => h.includes("export"),
    cab: (h) => h === "cab" || h.includes("cabscsc") || h.includes("cabnts"),
    totalDemand: (h) => h.includes("totaldemand") || h.includes("autoweb"),
  };
  const maxRows = Math.min(grid.length, 40);
  for (let r = 0; r < maxRows; r += 1) {
    const row = grid[r] || [];
    row.forEach((value, c) => {
      const h = normalizeHeader(value);
      if (!h) return;
      Object.entries(patterns).forEach(([key, matcher]) => {
        if (!matcher(h)) return;
        if (map[key] === undefined) {
          map[key] = c;
          map[`${key}Row`] = r;
        }
        if (CHANNEL_HEADER_KEYS.includes(key)) {
          map[`${key}Cols`] = [...(map[`${key}Cols`] || []), c];
        }
      });
    });
  }
  const headerRows = Object.keys(map)
    .filter((key) => key.endsWith("Row"))
    .map((key) => map[key]);
  map.startRow = Math.max(...headerRows, 0) + 1;
  return map;
}

function parseDelimitedText(text) {
  const delimiter = text.includes("\t") ? "\t" : ",";
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '"') {
      if (quoted && next === '"') {
        cell += '"';
        i += 1;
      } else {
        quoted = !quoted;
      }
    } else if (ch === delimiter && !quoted) {
      row.push(cell);
      cell = "";
    } else if ((ch === "\n" || ch === "\r") && !quoted) {
      if (ch === "\r" && next === "\n") i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  row.push(cell);
  rows.push(row);
  return rows.filter((r) => r.some((cellValue) => textValue(cellValue)));
}

async function parseXlsxFile(file) {
  const buffer = await file.arrayBuffer();
  const workbook = XLSX.read(buffer, { type: "array" });
  for (const sheetName of workbook.SheetNames) {
    const grid = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { header: 1, raw: true, defval: "" });
    const headerMap = inferHeaders(grid);
    if (!missingRequiredHeaders(headerMap).length && hasChannelHeaders(headerMap)) {
      return grid;
    }
  }
  throw new Error("ไม่พบ worksheet ที่มีหัวตาราง demand");
}

// A lot can produce more than one Mat.Group together (e.g. RB12 rolled with
// DB12 on the same pass) - user ticks every group this lot covers. The
// combined set is treated as one scope for demand/cumulative-balancing
// purposes, so the same grouping should be used consistently across the
// month. Grouping by Mat.Group (category + size, e.g. "RB12" vs "DB12")
// rather than size alone means two different material groups at the same
// size never get silently merged into one checkbox - if both exist, the
// user sees both and decides how to handle it themselves.
function renderLotDiaOptions() {
  const month = $("lotMonth").value || currentMonth();
  const demandMatGroups = [...new Set(app.state.demandRows.filter((row) => row.month === month).map(matGroupOf))].filter(Boolean);
  // While editing an existing lot, also keep its own selected group(s) as
  // options even if they're not in this month's current demand data - e.g. a
  // lot created before the Mat.Group naming existed (stored a plain size like
  // "16"), or whose month's demand was later re-imported without that exact
  // group. Otherwise the selection silently empties out on edit and leaves
  // the Allocation Preview table blank. Restricted to edit mode so switching
  // months normally still drops stale selections as before.
  const matGroups = [...new Set([...demandMatGroups, ...(app.editingLotId ? app.selectedLotDias : [])])].sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true }),
  );
  const key = `${month}|${matGroups.join(",")}`;
  if (key === lastLotDiaOptionsKey) return;
  lastLotDiaOptionsKey = key;
  app.selectedLotDias = app.selectedLotDias.filter((d) => matGroups.includes(d));
  $("lotDiaOptions").innerHTML =
    matGroups
      .map(
        (matGroup) =>
          `<label class="dia-check"><input type="checkbox" value="${escapeAttr(matGroup)}" ${app.selectedLotDias.includes(matGroup) ? "checked" : ""}/>${escapeHtml(matGroup)}</label>`,
      )
      .join("") || '<span class="notice">ยังไม่มี Demand</span>';
  document.querySelectorAll("#lotDiaOptions input[type=checkbox]").forEach((cb) => {
    cb.addEventListener("change", () => {
      const v = cb.value;
      app.selectedLotDias = cb.checked
        ? [...new Set([...app.selectedLotDias, v])]
        : app.selectedLotDias.filter((d) => d !== v);
      refreshLotScope();
    });
  });
}

function getSelectedDias() {
  return app.selectedLotDias.slice().sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

function diaKeyFromList(dias) {
  return dias.join("+");
}

// Lot No. is generated from the production dates instead of typed by hand -
// e.g. one day -> "Lot 03/07/2026", a range within the same month ->
// "Lot 03-05/07/2026", crossing months/years spells both dates out in full.
function formatLotDateRange(startStr, endStr) {
  const s = startStr || endStr;
  const e = endStr || startStr;
  if (!s) return "";
  const parseDate = (str) => {
    const [y, m, d] = str.split("-").map(Number);
    return { d, m, y };
  };
  const pad = (n) => String(n).padStart(2, "0");
  const sd = parseDate(s);
  const ed = parseDate(e);
  if (s === e) return `Lot ${pad(sd.d)}/${pad(sd.m)}/${sd.y}`;
  if (sd.y === ed.y && sd.m === ed.m) return `Lot ${pad(sd.d)}-${pad(ed.d)}/${pad(sd.m)}/${sd.y}`;
  if (sd.y === ed.y) return `Lot ${pad(sd.d)}/${pad(sd.m)}-${pad(ed.d)}/${pad(ed.m)}/${sd.y}`;
  return `Lot ${pad(sd.d)}/${pad(sd.m)}/${sd.y}-${pad(ed.d)}/${pad(ed.m)}/${ed.y}`;
}

function updateLotNo() {
  $("lotNo").value = formatLotDateRange($("productionStart").value, $("productionEnd").value);
}

// Appends " (2)", " (3)", ... if another lot this month already generated the
// same Lot No. (e.g. two lots produced on the same date range). excludeLotId
// leaves the lot's own current name out of the collision check while editing.
function uniqueLotNo(base, month, excludeLotId) {
  const existing = new Set(
    app.state.lots.filter((lot) => lot.month === month && lot.id !== excludeLotId).map((lot) => lot.lotNo),
  );
  if (!existing.has(base)) return base;
  let n = 2;
  while (existing.has(`${base} (${n})`)) n += 1;
  return `${base} (${n})`;
}

function computeLotBreakdown() {
  const lotQty = numberValue($("lotQty").value);
  const exportQty = numberValue($("exportQty").value);
  const cabScscQty = numberValue($("cabScscQty").value);
  const cabNtsQty = numberValue($("cabNtsQty").value);
  const priorityQty = exportQty + cabScscQty + cabNtsQty;
  const remaining = Math.max(0, lotQty - priorityQty);
  const bufferPlan = Math.min(remaining, numberValue($("bufferPlanQty").value));
  const domesticBase = Math.max(0, remaining - bufferPlan);
  return { lotQty, exportQty, cabScscQty, cabNtsQty, priorityQty, remaining, bufferPlan, domesticBase };
}

// Cumulative balancing (Phase 2): target for each channel = demand share applied to
// cumulative domestic supply to date (received before this lot + this lot's domestic base).
// Non-domestic channels report remaining unfulfilled demand instead of a balancing target.
function scopeTargets(totals, receivedBefore, domesticBase) {
  const domesticDemand = DOMESTIC_CHANNELS.reduce((n, c) => n + totals[c], 0);
  const receivedBeforeTotal = DOMESTIC_CHANNELS.reduce((n, c) => n + receivedBefore[c], 0);
  const cumulativeAfter = receivedBeforeTotal + domesticBase;
  const result = {};
  CHANNELS.forEach((c) => {
    if (DOMESTIC_CHANNELS.includes(c)) {
      const share = domesticDemand ? totals[c] / domesticDemand : 0;
      const target = cumulativeAfter * share;
      result[c] = { target, gap: target - receivedBefore[c], share };
    } else {
      result[c] = { target: totals[c], gap: totals[c] - receivedBefore[c], share: null };
    }
  });
  return result;
}

// Deficit-weighted split of domesticBase across Project/Retail/Direct: channels furthest
// below their cumulative target get priority; channels already over target get 0 this lot.
function domesticAllocation(domesticBase, totals, receivedBefore) {
  const targets = scopeTargets(totals, receivedBefore, domesticBase);
  const positiveTotal = DOMESTIC_CHANNELS.reduce((n, c) => n + Math.max(0, targets[c].gap), 0);
  return DOMESTIC_CHANNELS.map((c) => {
    const gap = targets[c].gap;
    const suggested =
      positiveTotal > 0 ? domesticBase * (Math.max(0, gap) / positiveTotal) : domesticBase * (targets[c].share || 0);
    return { channel: c, share: targets[c].share, target: targets[c].target, deficit: gap, suggested: Math.round(suggested) };
  });
}

function refreshLotScope() {
  renderLotDiaOptions();
  const month = $("lotMonth").value || currentMonth();
  const dias = getSelectedDias();
  const diaKey = diaKeyFromList(dias);
  const demandRows = app.state.demandRows.filter((row) => row.month === month && dias.includes(matGroupOf(row)));
  const totals = summarizeDemand(demandRows);
  const received = receivedTotals(month, diaKey, app.editingLotId);
  const domesticDemand = DOMESTIC_CHANNELS.reduce((n, channel) => n + totals[channel], 0);
  const breakdown = computeLotBreakdown();
  const targets = scopeTargets(totals, received, breakdown.domesticBase);
  $("scopeLabel").textContent = dias.length ? `${month} / ${diaKey}` : "ยังไม่เลือกเดือน/ขนาด";
  $("scopeSummary").innerHTML = [
    summaryItem("Demand ในประเทศ", domesticDemand),
    summaryItem("รับแล้ว (ในประเทศ)", DOMESTIC_CHANNELS.reduce((n, channel) => n + received[channel], 0)),
    summaryItem("Export คงเหลือ", Math.max(0, totals.Export - received.Export)),
    summaryItem("CAB คงเหลือ", Math.max(0, totals.CAB_SCSC - received.CAB_SCSC) + Math.max(0, totals.CAB_NTS - received.CAB_NTS)),
  ].join("");

  $("scopeRows").innerHTML = CHANNELS.map((channel) => {
    const demand = totals[channel];
    const share = targets[channel].share;
    return `<tr>
        <td class="text">${channelName(channel)}</td>
        <td>${fmtQty(demand)}</td>
        <td>${fmtQty(received[channel])}</td>
        <td>${share === null ? "-" : pctFmt.format(share)}</td>
        <td>${fmtQty(targets[channel].target)}</td>
        <td>${fmtQty(targets[channel].gap)}</td>
      </tr>`;
  }).join("");

  renderLotCalcStrip(breakdown);

  // Auto-fill the Allocation Preview the moment a valid size scope exists,
  // instead of requiring the "Calculate" button as a first step. Keeps
  // recalculating live on every reference-field change (lotQty, Export,
  // CAB, SCM Buffer, rounding) until the user manually edits a cell in the
  // table - only then does it stop, so it never wipes out numbers already
  // typed/pasted directly into the table.
  if (dias.length && domesticDemand > 0 && (diaKey !== lastCalculatedDiaKey || !allocationManuallyEdited)) {
    calculateLot();
  }
}

function renderLotCalcStrip(breakdown) {
  const b = breakdown || computeLotBreakdown();
  $("lotCalcStrip").innerHTML = [
    summaryItem("จำนวน Lot", b.lotQty),
    summaryItem("Priority", b.priorityQty),
    summaryItem("หลังหัก Priority", b.remaining),
    summaryItem("ฐานในประเทศ", b.domesticBase),
    summaryItem("แผน SCM", b.bufferPlan),
  ].join("");
}

function calculateLot() {
  const month = $("lotMonth").value || currentMonth();
  const dias = getSelectedDias();
  if (!dias.length) {
    showToast("ยังไม่ได้เลือกขนาดสำหรับ Lot นี้");
    return;
  }
  const diaKey = diaKeyFromList(dias);
  const totals = summarizeDemand(
    app.state.demandRows.filter((row) => row.month === month && dias.includes(matGroupOf(row))),
  );
  const domesticDemand = DOMESTIC_CHANNELS.reduce((n, channel) => n + totals[channel], 0);
  // While editing an existing lot, don't abort just because this Mat.Group
  // scope has no matching demand right now (e.g. a legacy lot whose dia
  // predates the Mat.Group naming, or whose month's demand was re-imported
  // without that exact group) - build the row skeleton anyway with 0 as the
  // suggestion baseline, since editLot() immediately overlays the lot's own
  // saved values on top of it. Aborting here would leave the table blank
  // with nothing to overlay onto.
  if (!domesticDemand && !app.editingLotId) {
    showToast("ไม่พบ demand ของ Project/Retail/Direct สำหรับ size ที่เลือก");
    return;
  }

  const { lotQty, exportQty, cabScscQty, cabNtsQty, priorityQty, bufferPlan, domesticBase } = computeLotBreakdown();
  const increment = Math.max(1, numberValue($("roundingIncrement").value));
  const receivedBefore = receivedTotals(month, diaKey, app.editingLotId);

  const domesticLines = domesticAllocation(domesticBase, totals, receivedBefore).map((line) => {
    const rounded = roundTo(line.suggested, increment);
    const reasonParts = [];
    if (line.deficit < 0) reasonParts.push("เกินเป้าสะสม - ลดใน Lot นี้");
    if (increment > 1) reasonParts.push(`ปัดเศษเป็น ${increment} ตัน`);
    return {
      channel: line.channel,
      mode: "cumulative_balance",
      demand: totals[line.channel],
      suggested: line.suggested,
      finalQty: rounded,
      reason: reasonParts.join("; "),
    };
  });
  const finalDomestic = domesticLines.reduce((n, line) => n + numberValue(line.finalQty), 0);
  const scmFinal = Math.max(0, lotQty - priorityQty - finalDomestic);

  app.currentAllocation = [
    ...domesticLines,
    { channel: "Export", mode: "priority_fulfill_first", demand: totals.Export, suggested: exportQty, finalQty: exportQty, reason: "กรอกเอง / Priority" },
    { channel: "CAB_SCSC", mode: "make_to_order_manual", demand: totals.CAB_SCSC, suggested: cabScscQty, finalQty: cabScscQty, reason: "กรอกเอง" },
    { channel: "CAB_NTS", mode: "make_to_order_manual", demand: totals.CAB_NTS, suggested: cabNtsQty, finalQty: cabNtsQty, reason: "กรอกเอง" },
    { channel: "SCM_BUFFER", mode: "buffer_reserve", demand: 0, suggested: bufferPlan, finalQty: scmFinal, reason: "ปรับสมดุลอัตโนมัติหลังปัดเศษ" },
  ];
  lastCalculatedDiaKey = diaKey;
  allocationManuallyEdited = false;

  renderAllocationPreview();
  $("confirmLotBtn").disabled = false;
  $("allocationStatus").textContent = "คำนวณแล้ว";
}

function roundTo(value, increment) {
  const n = numberValue(value);
  if (n <= 0) return 0;
  return Math.ceil(n / increment) * increment;
}

function renderAllocationPreview() {
  const totalRow = app.currentAllocation.length
    ? `<tr class="totals-row">
          <td class="text"><strong>รวม</strong></td>
          <td class="text"></td>
          <td><strong>${fmtQty(sum(app.currentAllocation, (line) => line.demand))}</strong></td>
          <td><strong>${fmtQty(sum(app.currentAllocation, (line) => line.suggested))}</strong></td>
          <td><strong>${fmtQty(sum(app.currentAllocation, (line) => line.finalQty))}</strong></td>
          <td class="text"></td>
        </tr>`
    : "";
  $("allocationRows").innerHTML =
    app.currentAllocation
      .map(
        (line, index) => `<tr>
          <td class="text">${channelName(line.channel)}</td>
          <td class="text">${escapeHtml(modeLabel(line.mode))}</td>
          <td>${fmtQty(line.demand)}</td>
          <td>${fmtQty(line.suggested)}</td>
          <td><input class="inline-input allocation-final" data-index="${index}" type="number" min="0" step="1" value="${numberValue(line.finalQty)}" /></td>
          <td class="text"><input class="allocation-reason" data-index="${index}" type="text" value="${escapeAttr(line.reason)}" /></td>
        </tr>`,
      )
      .join("") + totalRow;
  document.querySelectorAll(".allocation-final").forEach((input) => {
    input.addEventListener("input", updateAllocationLine);
    input.addEventListener("paste", (event) => {
      event.preventDefault();
      pasteAllocationFinal(Number(event.target.dataset.index), event.clipboardData.getData("text"));
    });
  });
  document.querySelectorAll(".allocation-reason").forEach((input) => {
    input.addEventListener("input", updateAllocationLine);
  });

  // lotQty is only a reference used to generate the initial suggestion -
  // actual production can come in over or under it, so every channel
  // (including SCM Buffer) stays freely editable and the real total is just
  // shown here for comparison, not enforced.
  const actualTotal = app.currentAllocation.reduce((n, line) => n + numberValue(line.finalQty), 0);
  const reference = numberValue($("lotQty").value);
  const diff = actualTotal - reference;
  const diffText = reference ? ` (${diff >= 0 ? "+" : ""}${fmtQty(diff)} ตันจากที่กรอกไว้ ${fmtQty(reference)})` : "";
  $("allocationActualTotal").textContent = app.currentAllocation.length ? `รวมจริง ${fmtQty(actualTotal)} ตัน${diffText}` : "";
}

function updateAllocationLine(event) {
  const index = Number(event.target.dataset.index);
  const line = app.currentAllocation[index];
  if (!line) return;
  if (event.target.classList.contains("allocation-final")) line.finalQty = numberValue(event.target.value);
  if (event.target.classList.contains("allocation-reason")) line.reason = event.target.value;
  allocationManuallyEdited = true;
  renderAllocationPreview();
}

// Anchor-cell Excel paste: pasting a column of numbers into any "จำนวนสุดท้าย"
// cell fills that row and every row below it with the pasted values in order,
// same convention as the Quota Setup paste in the Steel Allocation System app.
function pasteAllocationFinal(startIndex, text) {
  const lines = String(text || "")
    .replace(/\r/g, "")
    .split("\n")
    .filter((line) => line.trim() !== "");
  if (!lines.length) return;
  let applied = 0;
  lines.forEach((line, offset) => {
    const target = app.currentAllocation[startIndex + offset];
    if (!target) return;
    const cell = line.split("\t")[0].trim();
    if (!cell) return;
    target.finalQty = numberValue(cell);
    applied += 1;
  });
  if (!applied) {
    showToast("อ่านตัวเลขจาก Excel ไม่ได้");
    return;
  }
  allocationManuallyEdited = true;
  renderAllocationPreview();
  showToast(`วางจาก Excel ${applied} ช่องแล้ว`);
}

// Same anchor-cell convention as pasteAllocationFinal, but for a fixed
// sequence of standalone number inputs (not a table column) - pasting a
// column of numbers copied from Excel into any one of these fields fills
// that field and the ones after it, in the given order.
const LOT_QTY_FIELD_SEQUENCE = ["lotQty", "exportQty", "cabScscQty", "cabNtsQty", "bufferPlanQty"];

function pasteIntoFieldSequence(fieldIds, startId, text) {
  const startIndex = fieldIds.indexOf(startId);
  if (startIndex < 0) return;
  const lines = String(text || "")
    .replace(/\r/g, "")
    .split("\n")
    .filter((line) => line.trim() !== "");
  if (!lines.length) return;
  let applied = 0;
  lines.forEach((line, offset) => {
    const fieldId = fieldIds[startIndex + offset];
    if (!fieldId) return;
    const cell = line.split("\t")[0].trim();
    if (!cell) return;
    const input = $(fieldId);
    input.value = numberValue(cell);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    applied += 1;
  });
  if (!applied) {
    showToast("อ่านตัวเลขจาก Excel ไม่ได้");
    return;
  }
  showToast(`วางจาก Excel ${applied} ช่องแล้ว`);
}

// Flat { channel: qty } snapshot of the current Allocation Preview table -
// the shape stored for both the frozen Quota snapshot and every revision.
function buildLinesFromAllocation() {
  const lines = {};
  app.currentAllocation.forEach((line) => {
    lines[line.channel] = numberValue(line.finalQty);
  });
  return lines;
}

function confirmLot() {
  if (!app.currentAllocation.length) {
    showToast("ยังไม่มี allocation preview");
    return;
  }
  const month = $("lotMonth").value || currentMonth();
  const dias = getSelectedDias();
  const dia = diaKeyFromList(dias);
  const lotNo = uniqueLotNo(textValue($("lotNo").value) || `Lot ${new Date().toLocaleDateString("en-GB")}`, month);
  const lotId = uid("LOT");
  const runId = uid("RUN");
  const now = new Date().toISOString();

  const priorityQty = app.currentAllocation
    .filter((line) => ["Export", "CAB_SCSC", "CAB_NTS"].includes(line.channel))
    .reduce((n, line) => n + numberValue(line.finalQty), 0);
  const domesticFinalQty = app.currentAllocation
    .filter((line) => DOMESTIC_CHANNELS.includes(line.channel))
    .reduce((n, line) => n + numberValue(line.finalQty), 0);
  const scmFinalQty = numberValue(app.currentAllocation.find((line) => line.channel === "SCM_BUFFER")?.finalQty);
  const actualQty = priorityQty + domesticFinalQty + scmFinalQty;

  const lot = {
    id: lotId,
    runId,
    month,
    dia,
    diaList: dias,
    lotNo,
    actualQty,
    planQty: actualQty,
    planLines: buildLinesFromAllocation(),
    revisions: [],
    finalConfirmedAt: null,
    productionStart: $("productionStart").value,
    productionEnd: $("productionEnd").value,
    lotQty: numberValue($("lotQty").value),
    priorityQty,
    domesticFinalQty,
    scmFinalQty,
    status: "confirmed",
    note: $("lotNote").value,
    confirmedAt: now,
  };

  const allocationLines = app.currentAllocation.map((line, index) => ({
    id: uid("ALLOC"),
    runId,
    lotId,
    lotNo,
    month,
    dia,
    lineNo: index + 1,
    ...line,
    status: "confirmed",
    createdAt: now,
  }));

  const received = allocationLines
    .filter((line) => line.channel !== "SCM_BUFFER" && numberValue(line.finalQty) > 0)
    .map((line) => ({
      id: uid("REC"),
      month,
      lotId,
      lotNo,
      dia,
      channel: line.channel,
      qty: numberValue(line.finalQty),
      sourceType: "allocation_run",
      sourceRef: runId,
      postedAt: now,
      status: "posted",
    }));

  const scmLine = allocationLines.find((line) => line.channel === "SCM_BUFFER");
  const scm = numberValue(scmLine?.finalQty)
    ? [
        {
          id: uid("SCM"),
          month,
          lotId,
          lotNo,
          dia,
          qty: numberValue(scmLine.finalQty),
          movementType: "reserve",
          channel: "",
          status: "available",
          movementDate: now,
          note: "สำรองไว้จากการยืนยัน Lot",
        },
      ]
    : [];

  app.state.lots.push(lot);
  app.state.allocationLines.push(...allocationLines);
  app.state.receivedLedger.push(...received);
  app.state.scmLedger.push(...scm);
  app.state.auditLog.push({
    id: uid("AUDIT"),
    time: now,
    action: "confirm_lot",
    tableName: "ProductionLots",
    recordId: lotId,
    note: `${lotNo} confirmed: domestic ${domesticFinalQty}, SCM ${scmFinalQty}`,
  });
  saveState();
  app.currentAllocation = [];
  lastCalculatedDiaKey = null;
  allocationManuallyEdited = false;
  $("confirmLotBtn").disabled = true;
  $("allocationStatus").textContent = "ยืนยันแล้ว";
  $("finalConfirmLotBtn").hidden = true;
  $("lotOverviewPanel").hidden = true;
  renderAll();
  setView("history");
  showToast("ยืนยัน Lot และบันทึก ledger แล้ว");
}

// Clears out-of-edit-mode UI state. Called whenever the user navigates via a
// nav button/tab rather than through editLot() itself, so leaving the form
// without saving doesn't leave the app stuck thinking it's still editing.
function resetLotFormMode() {
  if (!app.editingLotId) return;
  app.editingLotId = null;
  lastCalculatedDiaKey = null;
  allocationManuallyEdited = false;
  $("confirmLotBtn").textContent = "ยืนยัน Lot";
  $("confirmLotBtn").disabled = true;
  $("allocationStatus").textContent = "รอคำนวณ";
  $("allocationPanelTitle").textContent = "จัดสรรโควต้าเริ่มต้น (Quota)";
  app.currentAllocation = [];
  $("allocationRows").innerHTML = "";
  $("finalConfirmLotBtn").hidden = true;
  $("lotOverviewPanel").hidden = true;
  $("editingLotBadge").hidden = true;
  $("startNewLotBtn").hidden = true;
  $("lotEditSelect").value = "";
}

// Explicit escape hatch from edit mode, reachable without leaving the "สร้าง
// Lot" page - just re-ticking a different Mat.Group or retyping dates while
// still editing an old lot does NOT clear app.editingLotId on its own, so
// without this, "บันทึกเป็น Rev. ใหม่" would silently save over the lot you
// meant to leave behind instead of creating a new one.
function startNewLot() {
  resetLotFormMode();
  app.editingLotId = null;
  app.currentAllocation = [];
  app.selectedLotDias = [];
  lastLotDiaOptionsKey = null;
  lastCalculatedDiaKey = null;
  allocationManuallyEdited = false;
  $("lotNo").value = "";
  $("productionStart").value = "";
  $("productionEnd").value = "";
  $("lotQty").value = "";
  $("exportQty").value = "";
  $("cabScscQty").value = "";
  $("cabNtsQty").value = "";
  $("bufferPlanQty").value = "";
  $("lotNote").value = "";
  $("allocationRows").innerHTML = "";
  $("editingLotBadge").hidden = true;
  $("startNewLotBtn").hidden = true;
  $("lotEditSelect").value = "";
  renderLotDiaOptions();
  refreshLotScope();
  showToast("เริ่ม Lot ใหม่แล้ว (ล้างฟอร์มทั้งหมด)");
}

// Confirmed lots are not locked - loads a lot's saved values back into the
// Create Lot form (reusing the same calculation flow) so the user can adjust
// dates, quantities, or per-channel final amounts and save over the record.
function editLot(lotId) {
  const lot = app.state.lots.find((l) => l.id === lotId);
  if (!lot) return;
  app.editingLotId = lotId;
  setView("lot");

  $("lotMonth").value = lot.month;
  app.selectedLotDias = lot.diaList || lot.dia.split("+");
  lastLotDiaOptionsKey = null;
  renderLotDiaOptions();
  $("productionStart").value = lot.productionStart || "";
  $("productionEnd").value = lot.productionEnd || "";
  updateLotNo();
  $("lotQty").value = lot.lotQty;
  $("lotNote").value = lot.note || "";

  const revisions = lot.revisions || [];
  const latestLines = revisions.length ? revisions[revisions.length - 1].lines : lot.planLines || {};
  $("exportQty").value = numberValue(latestLines.Export);
  $("cabScscQty").value = numberValue(latestLines.CAB_SCSC);
  $("cabNtsQty").value = numberValue(latestLines.CAB_NTS);
  $("bufferPlanQty").value = numberValue(latestLines.SCM_BUFFER);

  refreshLotScope();
  calculateLot();
  // Overlay the values from the latest revision (or Quota if no revision yet
  // exists), rather than a fresh suggestion, so editing starts from what was
  // actually recorded and not from scratch.
  app.currentAllocation.forEach((line) => {
    const val = latestLines[line.channel];
    if (val !== undefined) line.finalQty = numberValue(val);
  });
  // Treat the overlaid saved values as already "manually edited" so tweaking
  // a reference field afterward (e.g. lotQty) doesn't silently blow away the
  // real recorded numbers with a fresh auto-suggestion.
  allocationManuallyEdited = true;
  renderAllocationPreview();

  $("confirmLotBtn").textContent = "บันทึกเป็น Rev. ใหม่";
  $("confirmLotBtn").disabled = false;
  $("finalConfirmLotBtn").hidden = false;
  $("finalConfirmLotBtn").disabled = !!lot.finalConfirmedAt;
  $("finalConfirmLotBtn").textContent = lot.finalConfirmedAt ? "✓ ปิด Lot แล้ว" : "ยืนยัน Lot (ปิด Lot สมบูรณ์)";
  $("lotOverviewPanel").hidden = false;
  renderLotOverview(lot);
  $("allocationPanelTitle").textContent = "ปรับตัวเลขให้เป็นยอดปัจจุบัน (บันทึกเป็น Rev. ใหม่)";
  $("allocationStatus").textContent = "กำลังแก้ไข Lot";
  $("editingLotBadge").hidden = false;
  $("editingLotBadge").textContent = `กำลังแก้ไข ${lot.lotNo} อยู่`;
  $("startNewLotBtn").hidden = false;
  $("lotEditSelect").value = lotId;
  showToast(`กำลังแก้ไข ${lot.lotNo}`);
}

function renderLotOverview(lot) {
  const revisions = lot.revisions || [];
  $("lotOverviewStatus").innerHTML = lotStatusBadge(lot);

  const allChannels = [...CHANNELS, "SCM_BUFFER"];
  const planLines = lot.planLines || {};
  const header = `<tr><th class="text">Channel</th><th>Quota รวม</th>${revisions
    .map((rev) => `<th>Rev.${rev.revisionNo}</th>`)
    .join("")}</tr>`;
  const rows = allChannels
    .map((channel) => {
      const revCells = revisions.map((rev) => `<td>${fmtQty(numberValue(rev.lines[channel]))}</td>`).join("");
      return `<tr><td class="text">${channelName(channel)}</td><td>${fmtQty(numberValue(planLines[channel]))}</td>${revCells}</tr>`;
    })
    .join("");
  const totalPlan = allChannels.reduce((n, channel) => n + numberValue(planLines[channel]), 0);
  const totalRevCells = revisions
    .map((rev) => allChannels.reduce((n, channel) => n + numberValue(rev.lines[channel]), 0))
    .map((total) => `<td><strong>${fmtQty(total)}</strong></td>`)
    .join("");
  const totalRow = `<tr><td class="text"><strong>รวม</strong></td><td><strong>${fmtQty(totalPlan)}</strong></td>${totalRevCells}</tr>`;

  $("lotOverviewTableWrap").innerHTML = `<table><thead>${header}</thead><tbody>${rows}${totalRow}</tbody></table>`;
}

function lotStatusBadge(lot) {
  if (lot.finalConfirmedAt) return `<span class="status-pill actual">✓ ปิด Lot สมบูรณ์</span>`;
  if (lot.revisions && lot.revisions.length) return `<span class="status-pill progress">มี Rev. ${lot.revisions.length} รอบ</span>`;
  if (lot.actualConfirmedAt) return `<span class="status-pill actual">✓ ยอดจริง</span>`;
  return `<span class="status-pill plan">แผน</span>`;
}

function saveLotRevision() {
  const lotId = app.editingLotId;
  const lot = app.state.lots.find((l) => l.id === lotId);
  if (!lot || !app.currentAllocation.length) {
    showToast("ยังไม่มี allocation preview");
    return;
  }

  if (lot.finalConfirmedAt) {
    const ok = confirm("Lot นี้ยืนยันปิดสมบูรณ์แล้ว\nต้องการเพิ่ม Rev. ใหม่และแก้ไขต่อหรือไม่?");
    if (!ok) return;
  }

  const month = $("lotMonth").value || currentMonth();
  const dias = getSelectedDias();
  const dia = diaKeyFromList(dias);
  const lotNo = uniqueLotNo(textValue($("lotNo").value) || lot.lotNo, month, lotId);

  const priorityQty = app.currentAllocation
    .filter((line) => ["Export", "CAB_SCSC", "CAB_NTS"].includes(line.channel))
    .reduce((n, line) => n + numberValue(line.finalQty), 0);
  const domesticFinalQty = app.currentAllocation
    .filter((line) => DOMESTIC_CHANNELS.includes(line.channel))
    .reduce((n, line) => n + numberValue(line.finalQty), 0);
  const scmFinalQty = numberValue(app.currentAllocation.find((line) => line.channel === "SCM_BUFFER")?.finalQty);
  const actualQty = priorityQty + domesticFinalQty + scmFinalQty;

  const existingReserve = app.state.scmLedger.find((row) => row.lotId === lotId && row.movementType === "reserve");

  const before = JSON.stringify(lot);
  const now = new Date().toISOString();
  const revision = {
    id: uid("REV"),
    revisionNo: (lot.revisions || []).length + 1,
    createdAt: now,
    lines: buildLinesFromAllocation(),
  };
  if (!lot.revisions) lot.revisions = [];
  lot.revisions.push(revision);
  Object.assign(lot, {
    month,
    dia,
    diaList: dias,
    lotNo,
    actualQty,
    productionStart: $("productionStart").value,
    productionEnd: $("productionEnd").value,
    lotQty: numberValue($("lotQty").value),
    priorityQty,
    domesticFinalQty,
    scmFinalQty,
    note: $("lotNote").value,
  });

  app.state.allocationLines = app.state.allocationLines.filter((a) => a.lotId !== lotId);
  app.state.receivedLedger = app.state.receivedLedger.filter((r) => r.lotId !== lotId);

  const newAllocationLines = app.currentAllocation.map((line, index) => ({
    id: uid("ALLOC"),
    runId: lot.runId,
    lotId,
    lotNo,
    month,
    dia,
    lineNo: index + 1,
    ...line,
    status: "confirmed",
    createdAt: now,
  }));
  const newReceived = newAllocationLines
    .filter((line) => line.channel !== "SCM_BUFFER" && numberValue(line.finalQty) > 0)
    .map((line) => ({
      id: uid("REC"),
      month,
      lotId,
      lotNo,
      dia,
      channel: line.channel,
      qty: numberValue(line.finalQty),
      sourceType: "allocation_run",
      sourceRef: lot.runId,
      postedAt: now,
      status: "posted",
    }));
  app.state.allocationLines.push(...newAllocationLines);
  app.state.receivedLedger.push(...newReceived);

  if (existingReserve) {
    // Keep the same reserve id so any SCM already distributed from it stays linked.
    existingReserve.qty = scmFinalQty;
    existingReserve.lotNo = lotNo;
    existingReserve.dia = dia;
    existingReserve.month = month;
  } else if (scmFinalQty > 0) {
    app.state.scmLedger.push({
      id: uid("SCM"),
      month,
      lotId,
      lotNo,
      dia,
      qty: scmFinalQty,
      movementType: "reserve",
      channel: "",
      status: "available",
      movementDate: now,
      note: "สำรองไว้จากการยืนยัน Lot",
    });
  }

  app.state.auditLog.push({
    id: uid("AUDIT"),
    time: now,
    action: "add_lot_revision",
    tableName: "ProductionLots",
    recordId: lotId,
    beforeJson: before,
    afterJson: JSON.stringify(lot),
    note: `${lotNo} Rev.${revision.revisionNo}: domestic ${domesticFinalQty}, SCM ${scmFinalQty}`,
  });

  saveState();
  app.currentAllocation = [];
  app.editingLotId = null;
  lastCalculatedDiaKey = null;
  allocationManuallyEdited = false;
  $("confirmLotBtn").textContent = "ยืนยัน Lot";
  $("confirmLotBtn").disabled = true;
  $("allocationStatus").textContent = "รอคำนวณ";
  $("allocationPanelTitle").textContent = "จัดสรรโควต้าเริ่มต้น (Quota)";
  $("finalConfirmLotBtn").hidden = true;
  $("lotOverviewPanel").hidden = true;
  $("editingLotBadge").hidden = true;
  $("startNewLotBtn").hidden = true;
  renderAll();
  setView("history");
  showToast(`บันทึก Rev.${revision.revisionNo} ของ ${lotNo} แล้ว`);
}

// Separate from saving a revision - stamps the lot as fully wrapped up (real
// production and distribution finished) so History/Dashboard can show a
// distinct "closed" state from "has revisions but still in progress". Not a
// hard lock: saveLotRevision() still allows further edits afterward, just
// with an extra confirm() warning since the lot was already declared done.
function confirmLotFinal() {
  const lotId = app.editingLotId;
  const lot = app.state.lots.find((l) => l.id === lotId);
  if (!lot) return;
  if (!lot.revisions || !lot.revisions.length) {
    showToast("ต้องมีอย่างน้อย 1 Rev. ก่อนยืนยันปิด Lot");
    return;
  }
  if (lot.finalConfirmedAt) {
    showToast("Lot นี้ปิดสมบูรณ์แล้ว");
    return;
  }
  const ok = confirm(
    "ยืนยันว่า Lot นี้ผลิตและแบ่งของจริงเสร็จสมบูรณ์แล้ว?\nจะใช้ Rev. ล่าสุดเป็นยอดปิด Lot",
  );
  if (!ok) return;

  const now = new Date().toISOString();
  lot.finalConfirmedAt = now;
  app.state.auditLog.push({
    id: uid("AUDIT"),
    time: now,
    action: "confirm_lot_final",
    tableName: "ProductionLots",
    recordId: lotId,
    note: `${lot.lotNo} ปิด Lot สมบูรณ์ (อิง Rev.${lot.revisions.length})`,
  });
  saveState();
  $("finalConfirmLotBtn").disabled = true;
  $("finalConfirmLotBtn").textContent = "✓ ปิด Lot แล้ว";
  renderLotOverview(lot);
  renderAll();
  showToast(`ปิด Lot ${lot.lotNo} สมบูรณ์แล้ว`);
}

// excludeLotId leaves out a lot's own posted receipts - used while editing a
// confirmed lot so its own prior contribution isn't counted as "already
// received" against itself when recomputing suggestions.
// A lot's numbers only count as "received" for future cumulative balancing
// once at least one Rev. (real post-production split) has been recorded -
// the frozen Quota/plan alone never counts, so a still-pending lot never
// distorts the next lot's target. Counts as soon as a Rev. is saved, even
// before the lot is finally confirmed closed (finalConfirmedAt).
function isLotActual(lotId) {
  const lot = app.state.lots.find((l) => l.id === lotId);
  if (!lot) return false;
  if (lot.revisions && lot.revisions.length) return true;
  return !!lot.actualConfirmedAt; // legacy fallback for lots saved before the revision model
}

function receivedTotals(month, dia, excludeLotId) {
  const result = { Project: 0, Retail: 0, Direct: 0, Export: 0, CAB_SCSC: 0, CAB_NTS: 0 };
  app.state.receivedLedger
    .filter(
      (row) =>
        row.month === month &&
        row.dia === dia &&
        row.status === "posted" &&
        row.lotId !== excludeLotId &&
        isLotActual(row.lotId),
    )
    .forEach((row) => {
      result[row.channel] = (result[row.channel] || 0) + numberValue(row.qty);
    });
  return result;
}

function renderHistory() {
  const month = $("historyMonth").value || currentMonth();
  if (renderHistory.lastMonth !== month) {
    // New month filter - jump back to page 1 instead of leaving the user
    // stranded on whatever page they'd scrolled to for the previous month.
    pageState.historyLots = 1;
    pageState.historyReceived = 1;
    pageState.historyAudit = 1;
    renderHistory.lastMonth = month;
  }

  const lots = app.state.lots.filter((lot) => lot.month === month).slice().reverse();
  const lotsPage = paginate("historyLots", lots);
  $("historyLots").innerHTML =
    lotsPage.pageRows
      .map((lot) => {
        const planQty = numberValue(lot.planQty ?? lot.actualQty ?? lot.lotQty);
        const currentQty = numberValue(lot.actualQty ?? lot.lotQty);
        const diff = currentQty - planQty;
        return `<tr>
          <td class="text">${escapeHtml(lot.lotNo)}</td>
          <td>${escapeHtml(lot.dia)}</td>
          <td>${fmtQty(planQty)}</td>
          <td>${fmtQty(currentQty)}${
            diff !== 0
              ? `<br><span class="qty-diff ${diff > 0 ? "up" : "down"}">${diff > 0 ? "+" : ""}${fmtQty(diff)}</span>`
              : ""
          }</td>
          <td>${fmtQty(lot.priorityQty)}</td>
          <td>${fmtQty(lot.domesticFinalQty)}</td>
          <td>${fmtQty(lot.scmFinalQty)}</td>
          <td class="text">${lotStatusBadge(lot)}</td>
          <td class="text">${new Date(lot.confirmedAt).toLocaleString("th-TH")}</td>
          <td><button type="button" class="ghost edit-lot-btn" data-lot-id="${lot.id}">แก้ไข</button></td>
        </tr>`;
      })
      .join("") || emptyRow(10, "ยังไม่มีประวัติ Lot");
  document.querySelectorAll(".edit-lot-btn").forEach((button) => {
    button.addEventListener("click", () => editLot(button.dataset.lotId));
  });
  renderPager("historyLotsPager", "historyLots", lotsPage.page, lotsPage.totalPages, renderHistory);

  const receivedRows = app.state.receivedLedger
    .filter((row) => row.month === month)
    .slice()
    .reverse();
  const receivedPage = paginate("historyReceived", receivedRows);
  $("historyReceived").innerHTML =
    receivedPage.pageRows
      .map(
        (row) => `<tr>
          <td class="text">${escapeHtml(row.lotNo)}</td>
          <td>${escapeHtml(row.dia)}</td>
          <td class="text">${channelName(row.channel)}</td>
          <td>${fmtQty(row.qty)}</td>
          <td class="text">${sourceTypeLabel(row.sourceType)}</td>
        </tr>`,
      )
      .join("") || emptyRow(5, "ยังไม่มีข้อมูลการรับสินค้า");
  renderPager("historyReceivedPager", "historyReceived", receivedPage.page, receivedPage.totalPages, renderHistory);

  // SCM Buffer is just the amount a lot set aside, kept in sync with that
  // lot's own SCM Buffer field (confirmLot/saveLotRevision update it in place).
  // To move buffer tons to a real channel, edit the lot and change the
  // numbers directly - there's no separate distribute step to track here.
  $("historyScm").innerHTML =
    app.state.scmLedger
      .filter((row) => row.month === month && row.movementType === "reserve")
      .slice()
      .reverse()
      .map(
        (row) => `<tr>
          <td class="text">${escapeHtml(row.lotNo)}</td>
          <td>${escapeHtml(row.dia)}</td>
          <td>${fmtQty(row.qty)}</td>
        </tr>`,
      )
      .join("") || emptyRow(3, "ยังไม่มีข้อมูล SCM Buffer");

  const auditRows = app.state.auditLog.slice().reverse();
  const auditPage = paginate("historyAudit", auditRows);
  $("historyAudit").innerHTML =
    auditPage.pageRows
      .map(
        (row) => `<tr>
          <td class="text">${new Date(row.time).toLocaleString("th-TH")}</td>
          <td class="text">${actionLabel(row.action)}</td>
          <td class="text">${escapeHtml(row.recordId)}</td>
          <td class="text">${escapeHtml(row.note)}</td>
        </tr>`,
      )
      .join("") || emptyRow(4, "ยังไม่มีบันทึกการตรวจสอบ");
  renderPager("historyAuditPager", "historyAudit", auditPage.page, auditPage.totalPages, renderHistory);
}

function exportJson() {
  const blob = new Blob([JSON.stringify(app.state, null, 2)], { type: "application/json" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = `demand-allocation-export-${new Date().toISOString().slice(0, 10)}.json`;
  link.click();
  URL.revokeObjectURL(link.href);
}

function resetLocalData() {
  const warning = serverReachable
    ? `เชื่อมต่อ server กลางอยู่ - การล้างข้อมูลนี้จะล้างแค่ cache ในเครื่องนี้ แล้วดึงข้อมูลจาก server กลางกลับมาใหม่ทันที (ไม่ได้ลบข้อมูลจริงบน server) ดำเนินการต่อหรือไม่?`
    : "ล้างข้อมูลทดลองทั้งหมดใน browser นี้หรือไม่?";
  if (!confirm(warning)) return;
  localStorage.removeItem(STORAGE_KEY);
  app.state = loadState();
  app.currentAllocation = [];
  app.selectedLotDias = [];
  lastLotDiaOptionsKey = null;
  clearPreview();
  renderAll();
  showToast("ล้างข้อมูล local แล้ว");
  if (serverReachable) pullFromServer();
}

function emptyRow(colspan, message) {
  return `<tr><td class="text" colspan="${colspan}">${escapeHtml(message)}</td></tr>`;
}

function escapeHtml(value) {
  return textValue(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function escapeAttr(value) {
  return escapeHtml(value);
}

function showToast(message) {
  const toast = $("toast");
  toast.textContent = message;
  toast.classList.add("show");
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => toast.classList.remove("show"), 2600);
}
