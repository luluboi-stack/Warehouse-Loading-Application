import React, { useEffect, useRef, useState } from "react";
import * as XLSX from "xlsx";

const API = "/api/v1";

interface PartItem {
  part_number: string;
  description: string;
  default_pack_qty?: number;
}

interface ScanLine {
  scan_id: string;
  part_number: string;
  description: string;
  quantity: number;
  scanned_at: string;
  entry_method?: "BARCODE_SCAN" | "DROPDOWN_SELECT" | "MANUAL_TYPED" | "LEGACY";
}

interface ConsolidatedLine {
  part_number: string;
  description: string;
  total_quantity: number;
  scan_count: number;
}

interface DockBundle {
  dockNumber: string;
  session: {
    session_id: string;
    dock_number: string;
    status: "STAGING" | "READY_FOR_LOADING" | "KEPT";
    billing_doc_number: string | null;
    sto_number: string | null;
    obd_number: string | null;
    truck_number: string | null;
  } | null;
  rawLines: ScanLine[];
  consolidated: ConsolidatedLine[];
}

function formatISTTime(raw?: string | null): string {
  if (!raw) return "-";
  const normalized = raw.includes("T") ? raw : raw.replace(" ", "T") + "Z";
  const d = new Date(normalized);
  if (isNaN(d.getTime())) return raw;
  return d.toLocaleTimeString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  }) + " IST";
}

function formatISTDateTime(raw?: string | null): string {
  if (!raw) return "-";
  const normalized = raw.includes("T") ? raw : raw.replace(" ", "T") + "Z";
  const d = new Date(normalized);
  if (isNaN(d.getTime())) return raw;
  return d.toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  }) + " IST";
}

type TabKey = "DASHBOARD" | "STAGING" | "LOADING" | "PARTS" | "HISTORY" | "ANALYTICS";

const DOCK_LIST = ["DOCK-40", "DOCK-41", "DOCK-42", "DOCK-44", "DOCK-45", "DOCK-46", "DOCK-47", "DOCK-48"];

const STATUS_LABELS: Record<string, string> = {
  IDLE: "Idle",
  STAGING: "Scanning",
  READY_FOR_LOADING: "Staged · Ready",
  KEPT: "Loading (Kept)",
  COMPLETED: "Completed",
  VOIDED: "Voided",
};

function todayIST(): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
}

function daysAgoIST(days: number): string {
  return new Date(Date.now() - days * 86400000).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
}

function minutesSince(raw?: string | null): string {
  if (!raw) return "-";
  const normalized = raw.includes("T") ? raw : raw.replace(" ", "T") + "Z";
  const d = new Date(normalized);
  if (isNaN(d.getTime())) return "-";
  const mins = Math.max(0, Math.floor((Date.now() - d.getTime()) / 60000));
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  return `${h}h ${mins % 60}m`;
}

function renderMethodBadge(method?: string) {
  const m = method || "LEGACY";
  if (m === "BARCODE_SCAN") {
    return <span style={{ background: "#dcfce7", color: "#166534", padding: "2px 6px", borderRadius: 4, fontSize: 10, fontWeight: 700, marginLeft: 6 }}>SCAN</span>;
  }
  if (m === "DROPDOWN_SELECT") {
    return <span style={{ background: "#fef3c7", color: "#92400e", padding: "2px 6px", borderRadius: 4, fontSize: 10, fontWeight: 700, marginLeft: 6 }}>DROPDOWN</span>;
  }
  if (m === "MANUAL_TYPED") {
    return <span style={{ background: "#e2e8f0", color: "#334155", padding: "2px 6px", borderRadius: 4, fontSize: 10, fontWeight: 700, marginLeft: 6 }}>TYPED</span>;
  }
  return null;
}

function extractMaterialAndDescription(rows: any[][]): PartItem[] {
  if (!rows || rows.length === 0) return [];
  let headerRowIdx = -1;
  let matCol = -1;
  let descCol = -1;

  for (let r = 0; r < Math.min(rows.length, 10); r++) {
    const normalized = rows[r].map((cell) => String(cell || "").trim().toLowerCase());
    const foundMat = normalized.findIndex(
      (h) => h === "material" || h === "part number" || h === "part_number" || h === "material code" || h === "part code"
    );
    const foundDesc = normalized.findIndex(
      (h) => h === "material description" || h === "description" || h === "part description"
    );
    if (foundMat !== -1 && foundDesc !== -1) {
      headerRowIdx = r;
      matCol = foundMat;
      descCol = foundDesc;
      break;
    }
  }

  const startRow = headerRowIdx !== -1 ? headerRowIdx + 1 : 0;
  if (matCol === -1 || descCol === -1) {
    matCol = 0;
    const sampleCols = rows[0]?.length || 0;
    descCol = sampleCols >= 4 ? 3 : 1;
  }

  const uniqueMap = new Map<string, string>();
  for (let i = startRow; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    const mat = String(row[matCol] || "").trim().toUpperCase();
    const desc = String(row[descCol] || "").trim();
    if (!mat || !desc || mat === "MATERIAL") continue;
    uniqueMap.set(mat, desc);
  }

  return Array.from(uniqueMap.entries()).map(([part_number, description]) => ({
    part_number,
    description,
  }));
}

interface PicklistRow {
  part_number: string;
  part_name: string;
  required_qty: number;
  pss_qty?: number | null;
  pss_type?: string;
  priority?: string;
}

const PICK_STATUS: Record<string, { label: string; cls: string }> = {
  MATCH: { label: "✓ Match", cls: "pk-match" },
  SHORT: { label: "Short", cls: "pk-short" },
  MISSING: { label: "Missing", cls: "pk-missing" },
  EXCESS: { label: "Excess", cls: "pk-excess" },
  NOT_ON_PICKLIST: { label: "Not on picklist", cls: "pk-extra" },
};

function extractPicklist(rows: any[][]): PicklistRow[] {
  if (!rows || rows.length === 0) return [];
  const norm = (c: any) => String(c ?? "").trim().toLowerCase();
  let headerIdx = -1;
  let partCol = -1, qtyCol = -1, nameCol = -1, pssQtyCol = -1, pssTypeCol = -1, prioCol = -1;
  for (let r = 0; r < Math.min(rows.length, 10); r++) {
    const h = (rows[r] || []).map(norm);
    const p = h.findIndex((x) => ["part id", "part number", "part_number", "material", "part no", "part"].includes(x));
    const q = h.findIndex((x) => ["need to be picked", "required qty", "picklist qty", "qty to pick", "quantity", "qty"].includes(x));
    if (p !== -1 && q !== -1) {
      headerIdx = r;
      partCol = p;
      qtyCol = q;
      nameCol = h.findIndex((x) => ["part name", "material description", "description"].includes(x));
      pssQtyCol = h.indexOf("pss qty");
      pssTypeCol = h.indexOf("pss type");
      prioCol = h.indexOf("priority");
      break;
    }
  }
  if (headerIdx === -1) return [];
  const out: PicklistRow[] = [];
  for (let i = headerIdx + 1; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    const pn = String(row[partCol] ?? "").trim().toUpperCase();
    const qty = Number(String(row[qtyCol] ?? "").replace(/,/g, ""));
    if (!pn || isNaN(qty)) continue;
    out.push({
      part_number: pn,
      part_name: nameCol !== -1 ? String(row[nameCol] ?? "").trim() : "",
      required_qty: qty,
      pss_qty: pssQtyCol !== -1 && row[pssQtyCol] !== "" ? Number(row[pssQtyCol]) : null,
      pss_type: pssTypeCol !== -1 ? String(row[pssTypeCol] ?? "").trim() : "",
      priority: prioCol !== -1 ? String(row[prioCol] ?? "").trim() : "",
    });
  }
  return out;
}

export default function App() {
  const [tab, setTab] = useState<TabKey>("STAGING");
  const [docksOverview, setDocksOverview] = useState<any[]>([]);
  const [selectedDock, setSelectedDock] = useState<string>("");
  const [dockInputText, setDockInputText] = useState<string>("");
  const [bundle, setBundle] = useState<DockBundle | null>(null);
  const [errorMsg, setErrorMsg] = useState<string>("");
  const [infoMsg, setInfoMsg] = useState<string>("");
  const [warnMsg, setWarnMsg] = useState<string>("");
  // part_number -> picklist line, for the active picklist (null = no active picklist)
  const [pickMap, setPickMap] = useState<Record<string, any> | null>(null);
  const [copiedField, setCopiedField] = useState<"PARTS" | "QTYS" | null>(null);

  const [partQuery, setPartQuery] = useState<string>("");
  const [partMatches, setPartMatches] = useState<PartItem[]>([]);
  const [showDropdown, setShowDropdown] = useState<boolean>(false);
  const [selectedPart, setSelectedPart] = useState<PartItem | null>(null);
  const [qtyInput, setQtyInput] = useState<string>("");
  const [entryMethod, setEntryMethod] = useState<"BARCODE_SCAN" | "DROPDOWN_SELECT" | "MANUAL_TYPED">("MANUAL_TYPED");
  const firstKeyTimeRef = useRef<number | null>(null);

  const [billingDocInput, setBillingDocInput] = useState<string>("");
  const [stoInput, setStoInput] = useState<string>("");
  const [obdInput, setObdInput] = useState<string>("");
  const [truckInput, setTruckInput] = useState<string>("");

  const [allParts, setAllParts] = useState<PartItem[]>([]);
  const [pasteText, setPasteText] = useState<string>("");
  const [parsedPreview, setParsedPreview] = useState<PartItem[]>([]);
  const [importFileName, setImportFileName] = useState<string>("");
  const [importMode, setImportMode] = useState<"MERGE" | "REPLACE">("MERGE");
  const [isImporting, setIsImporting] = useState<boolean>(false);
  const [dashboard, setDashboard] = useState<any>(null);
  const [pickPreview, setPickPreview] = useState<PicklistRow[]>([]);
  const [pickFileName, setPickFileName] = useState<string>("");
  const [pickError, setPickError] = useState<string>("");
  const [pickUploading, setPickUploading] = useState<boolean>(false);
  const [pickFilter, setPickFilter] = useState<string>("ALL");
  const [showPickUpload, setShowPickUpload] = useState<boolean>(false);
  const [auditView, setAuditView] = useState<"SESSIONS" | "PICKLISTS">("SESSIONS");
  const [picklistHistory, setPicklistHistory] = useState<any[]>([]);
  const [expandedPicklistId, setExpandedPicklistId] = useState<string | null>(null);
  const [expandedPicklist, setExpandedPicklist] = useState<any>(null);
  const [histPickFilter, setHistPickFilter] = useState<string>("NOT_SCANNED");
  const [partSearch, setPartSearch] = useState<string>("");
  const [partSearchResult, setPartSearchResult] = useState<any>(null);
  const [partSearchError, setPartSearchError] = useState<string>("");
  const [lockIssues, setLockIssues] = useState<any[] | null>(null);
  const [lockReason, setLockReason] = useState<string>("");
  const [auditDock, setAuditDock] = useState<string>("ALL");
  const [auditFrom, setAuditFrom] = useState<string>(todayIST());
  const [auditTo, setAuditTo] = useState<string>(todayIST());
  const [auditStatus, setAuditStatus] = useState<string>("ALL");
  const [auditQuery, setAuditQuery] = useState<string>("");
  const [auditPage, setAuditPage] = useState<number>(1);
  const [auditData, setAuditData] = useState<{ total: number; page: number; pageSize: number; rows: any[] } | null>(null);
  const [expandedSessionId, setExpandedSessionId] = useState<string | null>(null);
  const [expandedDetail, setExpandedDetail] = useState<any>(null);
  const [analyticsData, setAnalyticsData] = useState<any>(null);

  const partInputRef = useRef<HTMLInputElement>(null);
  const qtyInputRef = useRef<HTMLInputElement>(null);
  const billingInputRef = useRef<HTMLInputElement>(null);
  const stoInputRef = useRef<HTMLInputElement>(null);
  const obdInputRef = useRef<HTMLInputElement>(null);
  const truckInputRef = useRef<HTMLInputElement>(null);

  const loadPickMap = async (): Promise<Record<string, any> | null> => {
    try {
      const res = await fetch(`${API}/picklist`);
      if (!res.ok) return pickMap;
      const data = await res.json();
      if (!data.picklist) {
        setPickMap(null);
        return null;
      }
      const map: Record<string, any> = {};
      for (const l of data.lines || []) map[l.part_number] = l;
      setPickMap(map);
      return map;
    } catch {
      return pickMap;
    }
  };

  const loadOverview = async () => {
    try {
      const res = await fetch(`${API}/docks/overview`);
      if (res.ok) setDocksOverview(await res.json());
    } catch {}
    loadPickMap();
  };

  const loadPartsList = async (q = "") => {
    try {
      const res = await fetch(`${API}/parts/search?q=${encodeURIComponent(q)}`);
      if (res.ok) {
        const data = await res.json();
        if (q) setPartMatches(data);
        else setAllParts(data);
      }
    } catch {}
  };

  const buildAuditParams = (overrides: Record<string, string> = {}) => {
    const params = new URLSearchParams({
      dock: auditDock,
      from: auditFrom,
      to: auditTo,
      status: auditStatus,
      q: auditQuery.trim(),
      ...overrides,
    });
    return params;
  };

  const loadAudit = async (page = 1, overrides: Record<string, string> = {}) => {
    setErrorMsg("");
    try {
      const params = buildAuditParams({ page: String(page), pageSize: "50", ...overrides });
      const res = await fetch(`${API}/audit/sessions?${params.toString()}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to load audit history");
      setAuditData(data);
      setAuditPage(page);
      setExpandedSessionId(null);
      setExpandedDetail(null);
    } catch (err: any) {
      setErrorMsg(err.message);
    }
  };

  const toggleSessionDetail = async (sessionId: string) => {
    if (expandedSessionId === sessionId) {
      setExpandedSessionId(null);
      setExpandedDetail(null);
      return;
    }
    setExpandedSessionId(sessionId);
    setExpandedDetail(null);
    try {
      const res = await fetch(`${API}/sessions/${sessionId}`);
      if (res.ok) setExpandedDetail(await res.json());
    } catch {}
  };

  const exportAuditCSV = () => {
    const params = buildAuditParams();
    window.location.href = `${API}/audit/export?${params.toString()}`;
  };

  const openDockAudit = (dock: string) => {
    const from = daysAgoIST(6);
    const to = todayIST();
    setAuditDock(dock);
    setAuditFrom(from);
    setAuditTo(to);
    setAuditStatus("ALL");
    setAuditQuery("");
    setTab("HISTORY");
    loadAudit(1, { dock, from, to, status: "ALL", q: "" });
  };

  const handlePicklistFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    setPickError("");
    setPickPreview([]);
    if (!file) return;
    setPickFileName(file.name);
    const reader = new FileReader();
    reader.onload = (evt) => {
      try {
        const data = new Uint8Array(evt.target?.result as ArrayBuffer);
        const wb = XLSX.read(data, { type: "array" });
        const sheet = wb.Sheets[wb.SheetNames[0]];
        const rows = XLSX.utils.sheet_to_json<any[]>(sheet, { header: 1, defval: "" });
        const parsed = extractPicklist(rows);
        if (parsed.length === 0) setPickError("Couldn't find 'Part ID' and 'Need to be Picked' columns in this file.");
        setPickPreview(parsed);
      } catch {
        setPickError("Couldn't read this file. Use .xlsx, .xls or .csv.");
      }
    };
    reader.readAsArrayBuffer(file);
    e.target.value = "";
  };

  const uploadPicklist = async () => {
    if (pickPreview.length === 0) return;
    const sm = dashboard?.picklist?.summary;
    const notDone = sm ? sm.short + sm.missing : 0;
    if (
      dashboard?.picklist?.picklist &&
      !window.confirm(
        `This closes the current picklist and starts counting the new one from now.` +
          (notDone ? `\n\n${notDone} part(s) on the current picklist are not fully scanned. Their remaining qty will be carried over to the new picklist and tagged "Carry-over".` : "") +
          `\n\nContinue?`
      )
    ) return;
    setPickUploading(true);
    setPickError("");
    try {
      const res = await fetch(`${API}/picklist/upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fileName: pickFileName, lines: pickPreview }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Upload failed");
      setPickPreview([]);
      setPickFileName("");
      setShowPickUpload(false);
      loadDashboard();
    } catch (err: any) {
      setPickError(err.message);
    } finally {
      setPickUploading(false);
    }
  };

  const closePicklist = async () => {
    if (!window.confirm("Close this picklist? The dashboard will ask for the next picklist.")) return;
    await fetch(`${API}/picklist/close`, { method: "POST" });
    loadDashboard();
  };

  const exportPicklistCSV = (lines: any[] = dashboard?.picklist?.lines || [], name = "picklist-vs-staged") => {
    const header = ["Part ID", "Part Name", "Picklist Qty", "Staged Qty", "Difference", "Status", "Docks"];
    const esc = (v: any) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const rows = lines.map((l: any) => [
      l.part_number,
      esc(l.part_name),
      l.required_qty,
      l.staged_qty,
      l.diff,
      PICK_STATUS[l.status]?.label.replace("✓ ", "") || l.status,
      esc(Object.entries(l.docks || {}).map(([d, q]) => `${d}:${q}`).join(" ")),
    ]);
    const csv = [header.join(","), ...rows.map((r: any[]) => r.join(","))].join("\n");
    const blob = new Blob(["\ufeff" + csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${name}-${todayIST()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const loadPicklistHistory = async () => {
    try {
      const res = await fetch(`${API}/picklists`);
      if (res.ok) setPicklistHistory(await res.json());
    } catch {}
  };

  const togglePicklistDetail = async (id: string) => {
    if (expandedPicklistId === id) {
      setExpandedPicklistId(null);
      setExpandedPicklist(null);
      return;
    }
    setExpandedPicklistId(id);
    setExpandedPicklist(null);
    setHistPickFilter("NOT_SCANNED");
    try {
      const res = await fetch(`${API}/picklists/${id}`);
      if (res.ok) setExpandedPicklist(await res.json());
    } catch {}
  };

  const runPartSearch = async (raw?: string) => {
    const q = (raw ?? partSearch).trim();
    setPartSearchError("");
    if (q.length < 2) {
      setPartSearchResult(null);
      return;
    }
    try {
      const res = await fetch(`${API}/picklist/search?q=${encodeURIComponent(q)}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Search failed");
      setPartSearchResult(data);
    } catch (err: any) {
      setPartSearchError(err.message);
    }
  };

  const loadDashboard = async () => {
    try {
      const res = await fetch(`${API}/dashboard`);
      if (res.ok) setDashboard(await res.json());
    } catch {}
  };

  const loadAnalytics = async () => {
    try {
      const res = await fetch(`${API}/analytics/scans`);
      if (res.ok) setAnalyticsData(await res.json());
    } catch {}
  };

  useEffect(() => {
    loadOverview();
    loadPartsList();
  }, []);

  useEffect(() => {
    if (tab !== "DASHBOARD") return;
    loadDashboard();
    const timer = setInterval(loadDashboard, 5000);
    return () => clearInterval(timer);
  }, [tab]);

  useEffect(() => {
    const timer = setInterval(async () => {
      loadOverview();
      if (!selectedDock) return;
      try {
        const res = await fetch(`${API}/docks/${selectedDock}/active`);
        if (res.ok) {
          const updated: DockBundle = await res.json();
          setBundle(updated);
          if (document.activeElement !== billingInputRef.current) {
            setBillingDocInput(updated.session?.billing_doc_number || "");
          }
          if (document.activeElement !== stoInputRef.current) {
            setStoInput(updated.session?.sto_number || "");
          }
          if (document.activeElement !== obdInputRef.current) {
            setObdInput(updated.session?.obd_number || "");
          }
          if (document.activeElement !== truckInputRef.current) {
            setTruckInput(updated.session?.truck_number || "");
          }
        }
      } catch {}
    }, 2000);
    return () => clearInterval(timer);
  }, [selectedDock]);

  const copyAlignedColumn = async (values: Array<string | number>, field: "PARTS" | "QTYS") => {
    if (values.length === 0) return;
    const payload = values.join("\n");
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(payload);
      } else {
        const textArea = document.createElement("textarea");
        textArea.value = payload;
        textArea.style.position = "fixed";
        textArea.style.left = "-9999px";
        document.body.appendChild(textArea);
        textArea.focus();
        textArea.select();
        document.execCommand("copy");
        document.body.removeChild(textArea);
      }
      setCopiedField(field);
      setTimeout(() => setCopiedField(null), 2000);
    } catch {
      setErrorMsg("Unable to access clipboard. Please check browser permissions.");
    }
  };

  const handleSelectDock = async (dockRaw: string, forTab: TabKey = tab) => {
    setErrorMsg("");
    setInfoMsg("");
    setWarnMsg("");
    const clean = dockRaw.trim().toUpperCase();
    if (!clean) return;
    const dock = /^\d+$/.test(clean) ? `DOCK-${clean}` : clean;

    try {
      const endpoint = forTab === "STAGING" ? `${API}/docks/${dock}/session` : `${API}/docks/${dock}/active`;
      const method = forTab === "STAGING" ? "POST" : "GET";
      const res = await fetch(endpoint, { method });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to load dock");

      setSelectedDock(data.dockNumber);
      setDockInputText(data.dockNumber);
      setBundle(data);
      setBillingDocInput(data.session?.billing_doc_number || "");
      setStoInput(data.session?.sto_number || "");
      setObdInput(data.session?.obd_number || "");
      setTruckInput(data.session?.truck_number || "");
      loadOverview();
      if (forTab === "STAGING" && data.session?.status === "STAGING") {
        setTimeout(() => partInputRef.current?.focus(), 50);
      }
    } catch (err: any) {
      setErrorMsg(err.message);
    }
  };

  // Dashboard tile click: open the live screen for the dock's current stage.
  const openDockProcess = (d: any) => {
    if (d.status === "READY_FOR_LOADING" || d.status === "KEPT") {
      setTab("LOADING");
      handleSelectDock(d.dock_number, "LOADING");
      return;
    }
    setTab("STAGING");
    if (d.status === "STAGING") {
      handleSelectDock(d.dock_number, "STAGING");
      return;
    }
    // Idle dock: pre-select it but don't open a session until the operator presses Load.
    setSelectedDock("");
    setBundle(null);
    setBillingDocInput("");
    setStoInput("");
    setObdInput("");
    setTruckInput("");
    setDockInputText(d.dock_number);
    setErrorMsg("");
    setInfoMsg(`${d.dock_number} is idle. Press Load to start staging on this dock.`);
    setTimeout(() => document.querySelector<HTMLInputElement>(".context-grid input")?.focus(), 50);
  };

  const handlePartInputChange = async (val: string) => {
    const now = performance.now();
    if (!partQuery && val.length > 0) {
      firstKeyTimeRef.current = now;
    } else if (!val) {
      firstKeyTimeRef.current = null;
    }

    setPartQuery(val);
    setErrorMsg("");
    const trimmed = val.trim().toUpperCase();
    if (!trimmed) {
      setPartMatches([]);
      setShowDropdown(false);
      setSelectedPart(null);
      setEntryMethod("MANUAL_TYPED");
      return;
    }

    if (/^\d{8,14}$/.test(trimmed)) {
      setShowDropdown(false);
      setSelectedPart(null);
      setErrorMsg("SU barcode detected! Please type or select a valid Part Number from the dropdown.");
      return;
    }

    const res = await fetch(`${API}/parts/search?q=${encodeURIComponent(trimmed)}`);
    if (res.ok) {
      const matches: PartItem[] = await res.json();
      setPartMatches(matches);
      setShowDropdown(matches.length > 0);

      const exact = matches.find((m) => m.part_number.toUpperCase() === trimmed);
      if (exact) {
        const elapsed = firstKeyTimeRef.current ? now - firstKeyTimeRef.current : 9999;
        const detectedMethod = trimmed.length >= 4 && elapsed <= 180 ? "BARCODE_SCAN" : "MANUAL_TYPED";
        setSelectedPart(exact);
        setPartQuery(exact.part_number);
        setEntryMethod(detectedMethod);
        setShowDropdown(false);
        setErrorMsg("");
        setQtyInput("");
        setTimeout(() => qtyInputRef.current?.focus(), 20);
      }
    }
  };

  const selectPartFromDropdown = (part: PartItem) => {
    setSelectedPart(part);
    setPartQuery(part.part_number);
    setEntryMethod("DROPDOWN_SELECT");
    setShowDropdown(false);
    setErrorMsg("");
    setQtyInput("");
    setTimeout(() => qtyInputRef.current?.focus(), 20);
  };

  const handleAddScan = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!bundle?.session) return;
    setErrorMsg("");
    const code = (selectedPart?.part_number || partQuery).trim().toUpperCase();
    if (/^\d{8,14}$/.test(code)) {
      setErrorMsg("SU barcode not allowed. Type or select a Part Number from Part Master.");
      setPartQuery("");
      partInputRef.current?.focus();
      return;
    }

    try {
      const res = await fetch(`${API}/sessions/${bundle.session.session_id}/scans`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          partNumber: code,
          quantity: Number(qtyInput),
          entryMethod,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);

      setBundle(data);
      setPartQuery("");
      setSelectedPart(null);
      setQtyInput("");
      setEntryMethod("MANUAL_TYPED");
      firstKeyTimeRef.current = null;
      partInputRef.current?.focus();

      // Warn right away if this part is not on the active picklist or now exceeds it.
      const map = await loadPickMap();
      const line = map ? map[code] : undefined;
      if (map && (!line || line.status === "NOT_ON_PICKLIST")) {
        setWarnMsg(`⚠ ${code} is NOT on the active picklist. Check with the supervisor before loading it.`);
      } else if (line && line.status === "EXCESS") {
        setWarnMsg(`⚠ ${code} is now over the picklist qty: ${line.staged_qty} staged vs ${line.required_qty} on picklist (+${line.diff}).`);
      } else {
        setWarnMsg("");
      }
    } catch (err: any) {
      setErrorMsg(err.message);
    }
  };

  const handleDeleteScan = async (scanId: string) => {
    if (!bundle?.session) return;
    const res = await fetch(`${API}/sessions/${bundle.session.session_id}/scans/${scanId}`, { method: "DELETE" });
    if (res.ok) setBundle(await res.json());
  };

  const handleLockStaging = async (mismatchReason = "") => {
    if (!bundle?.session) return;
    setErrorMsg("");
    try {
      await fetch(`${API}/sessions/${bundle.session.session_id}/metadata`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          billingDocNumber: billingDocInput,
          stoNumber: stoInput,
          obdNumber: obdInput,
        }),
      });
      const res = await fetch(`${API}/sessions/${bundle.session.session_id}/lock`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mismatchReason }),
      });
      const data = await res.json();
      if (res.status === 409 && data.picklistIssues) {
        setLockIssues(data.picklistIssues);
        return;
      }
      if (!res.ok) throw new Error(data.error);
      setLockIssues(null);
      setLockReason("");
      setBundle(data);
      loadOverview();
    } catch (err: any) {
      setErrorMsg(err.message);
    }
  };

  const handleSaveMetadata = async (field: "billing" | "sto" | "obd" | "truck") => {
    if (!bundle?.session) return;
    setErrorMsg("");
    const payload: any = {};
    if (field === "billing") payload.billingDocNumber = billingDocInput;
    if (field === "sto") payload.stoNumber = stoInput;
    if (field === "obd") payload.obdNumber = obdInput;
    if (field === "truck") payload.truckNumber = truckInput;

    const res = await fetch(`${API}/sessions/${bundle.session.session_id}/metadata`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (res.ok) setBundle(data);
    else setErrorMsg(data.error || "Failed to update metadata");
  };

  const handleFinalizeLoading = async (action: "COMPLETE" | "KEEP" | "VOID") => {
    if (!bundle?.session) return;
    setErrorMsg("");
    if (action === "COMPLETE") {
      const missing = [
        ["Billing Doc #", billingDocInput],
        ["STO #", stoInput],
        ["OBD #", obdInput],
        ["Truck #", truckInput],
      ]
        .filter(([, v]) => !String(v).trim())
        .map(([label]) => label);
      if (missing.length > 0) {
        setErrorMsg(`Fill all mandatory fields before completing: ${missing.join(", ")}.`);
        return;
      }
    }
    const res = await fetch(`${API}/sessions/${bundle.session.session_id}/finalize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action,
        billingDocNumber: billingDocInput,
        stoNumber: stoInput,
        obdNumber: obdInput,
        truckNumber: truckInput,
      }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setErrorMsg(data.error || "Failed to update loading status");
      return;
    }
    if (res.ok) {
      const updated = await res.json();
      setBundle(updated);
      loadOverview();
      if (action === "COMPLETE" || action === "VOID") {
        setSelectedDock("");
        setDockInputText("");
        setBillingDocInput("");
        setStoInput("");
        setObdInput("");
        setTruckInput("");
      }
    }
  };

  const handleExcelFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setImportFileName(file.name);
    setPasteText("");
    const reader = new FileReader();
    reader.onload = (evt) => {
      const data = new Uint8Array(evt.target?.result as ArrayBuffer);
      const workbook = XLSX.read(data, { type: "array" });
      const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json<any[]>(firstSheet, { header: 1 });
      setParsedPreview(extractMaterialAndDescription(rows));
    };
    reader.readAsArrayBuffer(file);
  };

  const handlePasteChange = (val: string) => {
    setPasteText(val);
    setImportFileName("");
    const lines = val.split(/\r?\n/).filter((l) => l.trim());
    const rows = lines.map((line) => (line.includes("\t") ? line.split("\t") : line.split(",")));
    setParsedPreview(extractMaterialAndDescription(rows));
  };

  const handleConfirmImport = async () => {
    if (parsedPreview.length === 0) return;
    setIsImporting(true);
    try {
      const res = await fetch(`${API}/parts/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parts: parsedPreview, mode: importMode }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Import failed");
      alert(`Successfully imported ${data.importedCount} unique Material + Description records!`);
      setParsedPreview([]);
      setPasteText("");
      setImportFileName("");
      loadPartsList();
    } catch (err: any) {
      alert("Import Error: " + err.message);
    } finally {
      setIsImporting(false);
    }
  };

  const downloadAnalyticsCSV = () => {
    if (!analyticsData?.recentLogs) return;
    const header = ["Timestamp (IST)", "Dock", "Part Number", "Material Description", "Quantity", "Entry Method"];
    const rows = analyticsData.recentLogs.map((r: any) => [
      formatISTDateTime(r.scanned_at),
      r.dock_number,
      r.part_number,
      `"${String(r.description || "").replace(/"/g, '""')}"`,
      r.quantity,
      r.entry_method || "LEGACY",
    ]);
    const csv = [header.join(","), ...rows.map((r: any[]) => r.join(","))].join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `ather-scan-log-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const filterPickLines = (lines: any[], f: string) =>
    (lines || []).filter((l: any) =>
      f === "ALL" ? true : f === "ISSUES" ? l.status !== "MATCH" : f === "NOT_SCANNED" ? l.status === "SHORT" || l.status === "MISSING" : f === "CARRY" ? (l.carry_qty || 0) > 0 : l.status === f
    );

  // Picklist flag for a part on the Staging / Loading screens.
  const pickFlagOf = (part: string): "NOT_ON_PICKLIST" | "EXCESS" | null => {
    if (!pickMap) return null;
    const l = pickMap[part];
    if (!l || l.status === "NOT_ON_PICKLIST") return "NOT_ON_PICKLIST";
    if (l.status === "EXCESS") return "EXCESS";
    return null;
  };

  const renderPickFlag = (part: string) => {
    const f = pickFlagOf(part);
    if (f === "NOT_ON_PICKLIST") return <span className="pk-badge pk-extra" style={{ marginLeft: 6 }}>Not on picklist</span>;
    if (f === "EXCESS") return <span className="pk-badge pk-excess" style={{ marginLeft: 6 }}>Over picklist +{pickMap?.[part]?.diff}</span>;
    return null;
  };

  const pickRowClass = (part: string) => {
    const f = pickFlagOf(part);
    return f === "NOT_ON_PICKLIST" ? "extra-row" : f === "EXCESS" ? "excess-row" : "";
  };

  const renderPickTable = (lines: any[], maxHeight = 380) => (
    <div className="table-wrap" style={{ maxHeight }}>
      <table>
        <thead>
          <tr><th>Part ID</th><th>Part Name</th><th>Picklist Qty</th><th>Staged Qty</th><th>Diff</th><th>Status</th><th>Staged on Docks</th></tr>
        </thead>
        <tbody>
          {lines.map((l: any) => (
            <tr
              key={l.part_number}
              className={l.status === "NOT_ON_PICKLIST" ? "extra-row" : l.status === "EXCESS" ? "excess-row" : (l.carry_remaining || 0) > 0 ? "carry-row" : ""}
            >
              <td className="mono">
                {l.part_number}
                {(l.carry_qty || 0) > 0 && (
                  <span
                    className={`pk-badge ${(l.carry_remaining || 0) > 0 ? "pk-carry" : "pk-match"}`}
                    style={{ marginLeft: 6 }}
                    title={`Carried over from ${l.carry_from || "previous picklist"}`}
                  >
                    {(l.carry_remaining || 0) > 0 ? `Carry-over ${l.carry_remaining} left` : "Carry-over ✓"}
                  </span>
                )}
              </td>
              <td>{l.part_name}</td>
              <td className="mono">
                {(l.carry_qty || 0) > 0 ? (
                  <>
                    {l.required_qty}
                    <div style={{ fontSize: 11, color: "var(--muted)", fontWeight: 600 }}>
                      {l.new_qty} new + {l.carry_qty} carry-over
                    </div>
                  </>
                ) : (
                  l.required_qty
                )}
              </td>
              <td className="mono">{l.staged_qty}</td>
              <td className="mono" style={{ color: l.diff < 0 ? "var(--danger)" : l.diff > 0 ? "var(--amber)" : "inherit" }}>
                {l.diff > 0 ? `+${l.diff}` : l.diff}
              </td>
              <td><span className={`pk-badge ${PICK_STATUS[l.status]?.cls}`}>{PICK_STATUS[l.status]?.label}</span></td>
              <td style={{ fontSize: 12 }}>
                {Object.entries(l.docks || {}).map(([d, q]) => `${String(d).replace("DOCK-", "")}: ${q}`).join(" · ") || "-"}
              </td>
            </tr>
          ))}
          {lines.length === 0 && (
            <tr><td colSpan={7} style={{ textAlign: "center", padding: 20, color: "var(--muted)" }}>Nothing in this filter.</td></tr>
          )}
        </tbody>
      </table>
    </div>
  );

  const session = bundle?.session;
  const consolidatedList = bundle?.consolidated || [];
  const isStagingEditable = tab === "STAGING" && session?.status === "STAGING";
  const isTruckEditable = tab === "LOADING" && Boolean(session) && session?.status !== "STAGING";
  const isHeaderEditable = isStagingEditable || isTruckEditable;
  const headerPlaceholder = (text: string) => (isHeaderEditable ? text : session ? "Locked" : "Select a dock");
  const req = isTruckEditable ? <span style={{ color: "var(--danger)" }}> *</span> : null;

  return (
    <div>
      <header className="topbar">
        <div className="brand">
          <span className="dot" />
          <span>ATHER DOCK & LOADING OPERATIONS</span>
        </div>
        <div className="nav-tabs">
          <button className={`nav-btn ${tab === "DASHBOARD" ? "active" : ""}`} onClick={() => setTab("DASHBOARD")}>
            Dashboard
          </button>
          <button className={`nav-btn ${tab === "STAGING" ? "active" : ""}`} onClick={() => setTab("STAGING")}>
            1. Staging Bay
          </button>
          <button className={`nav-btn ${tab === "LOADING" ? "active" : ""}`} onClick={() => setTab("LOADING")}>
            2. Loading Gate
          </button>
          <button className={`nav-btn ${tab === "PARTS" ? "active" : ""}`} onClick={() => { setTab("PARTS"); loadPartsList(); }}>
            Part Master Import
          </button>
          <button className={`nav-btn ${tab === "HISTORY" ? "active" : ""}`} onClick={() => { setTab("HISTORY"); loadAudit(1); }}>
            Audit History
          </button>
          <button className={`nav-btn ${tab === "ANALYTICS" ? "active" : ""}`} onClick={() => { setTab("ANALYTICS"); loadAnalytics(); }}>
            Scan Analytics
          </button>
        </div>
      </header>

      <div className="container">
        {(tab === "STAGING" || tab === "LOADING") && (
          <>
            <div className="card" style={{ marginBottom: 14 }}>
              <div className="context-grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(175px, 1fr))" }}>
                <div>
                  <label>Select / Scan Dock Number</label>
                  <div style={{ display: "flex", gap: 6 }}>
                    <input
                      value={dockInputText}
                      onChange={(e) => setDockInputText(e.target.value)}
                      onKeyDown={(e) => e.key === "Enter" && handleSelectDock(dockInputText)}
                      placeholder="e.g. DOCK-45"
                    />
                    <button className="btn btn-dark" onClick={() => handleSelectDock(dockInputText)}>Load</button>
                  </div>
                  <div className="dock-chips">
                    {docksOverview.map((d) => (
                      <button
                        key={d.dock_number}
                        className={`chip ${selectedDock === d.dock_number ? "active" : ""} ${d.status === "READY_FOR_LOADING" ? "ready" : ""}`}
                        onClick={() => handleSelectDock(d.dock_number)}
                      >
                        {d.dock_number.replace("DOCK-", "")}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label>Active Dock & Status</label>
                  <input value={selectedDock || "NONE SELECTED"} disabled style={{ marginBottom: 6 }} />
                  <div className={`status-pill st-${session?.status || "IDLE"}`}>
                    {session?.status ? session.status.replace(/_/g, " ") : "CLEAN / IDLE"}
                  </div>
                </div>

                <div>
                  <label>Billing Document #{req}</label>
                  <input
                    ref={billingInputRef}
                    value={billingDocInput}
                    disabled={!isHeaderEditable}
                    onChange={(e) => setBillingDocInput(e.target.value)}
                    onBlur={() => handleSaveMetadata("billing")}
                    onKeyDown={(e) => e.key === "Enter" && handleSaveMetadata("billing")}
                    placeholder={headerPlaceholder("Enter Billing Doc #")}
                  />
                </div>

                <div>
                  <label>STO Number{req}</label>
                  <input
                    ref={stoInputRef}
                    value={stoInput}
                    disabled={!isHeaderEditable}
                    onChange={(e) => setStoInput(e.target.value)}
                    onBlur={() => handleSaveMetadata("sto")}
                    onKeyDown={(e) => e.key === "Enter" && handleSaveMetadata("sto")}
                    placeholder={headerPlaceholder("Enter STO #")}
                  />
                </div>

                <div>
                  <label>SAP OBD Number{req}</label>
                  <input
                    ref={obdInputRef}
                    value={obdInput}
                    disabled={!isHeaderEditable}
                    onChange={(e) => setObdInput(e.target.value)}
                    onBlur={() => handleSaveMetadata("obd")}
                    onKeyDown={(e) => e.key === "Enter" && handleSaveMetadata("obd")}
                    placeholder={headerPlaceholder("Enter SAP OBD #")}
                  />
                </div>

                <div>
                  <label>Truck Number (Loading Gate){req}</label>
                  <input
                    ref={truckInputRef}
                    value={truckInput}
                    disabled={!isTruckEditable}
                    onChange={(e) => setTruckInput(e.target.value)}
                    onBlur={() => handleSaveMetadata("truck")}
                    onKeyDown={(e) => e.key === "Enter" && handleSaveMetadata("truck")}
                    placeholder={isTruckEditable ? "TN-70-XX-0000" : "Editable at Loading Gate"}
                  />
                </div>
              </div>

              {errorMsg && <div className="error-box">{errorMsg}</div>}
              {infoMsg && !errorMsg && <div className="info-box">{infoMsg}</div>}
              {warnMsg && <div className="warn-box">{warnMsg}</div>}

              {lockIssues && (
                <div className="modal-backdrop">
                  <div className="modal">
                    <h3 style={{ marginTop: 0, color: "var(--danger)" }}>⚠ {selectedDock} doesn't match the picklist</h3>
                    <p style={{ fontSize: 13, color: "var(--slate)" }}>
                      These parts on this dock are not on the picklist, or take the total staged quantity above it. Enter a reason to lock anyway. The dock is flagged on the Dashboard and an alert is sent to Google Chat if it's set up.
                    </p>
                    <div className="table-wrap" style={{ maxHeight: 260 }}>
                      <table>
                        <thead><tr><th>Part ID</th><th>Part Name</th><th>Picklist</th><th>Staged (all docks)</th><th>Issue</th></tr></thead>
                        <tbody>
                          {lockIssues.map((i: any) => (
                            <tr key={i.part_number}>
                              <td className="mono">{i.part_number}</td>
                              <td>{i.part_name}</td>
                              <td className="mono">{i.required_qty}</td>
                              <td className="mono">{i.staged_qty}</td>
                              <td><span className={`pk-badge ${PICK_STATUS[i.status]?.cls}`}>{i.status === "EXCESS" ? `Excess +${i.diff}` : "Not on picklist"}</span></td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <label style={{ marginTop: 12 }}>Reason (required)</label>
                    <textarea
                      rows={2}
                      value={lockReason}
                      onChange={(e) => setLockReason(e.target.value)}
                      style={{ width: "100%", padding: 10, borderRadius: 8, border: "1.5px solid var(--border)", fontSize: 14 }}
                      placeholder="e.g. Extra qty requested by supervisor"
                      autoFocus
                    />
                    <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 12 }}>
                      <button className="btn btn-outline" onClick={() => { setLockIssues(null); setLockReason(""); }}>Cancel</button>
                      <button className="btn btn-danger" disabled={!lockReason.trim()} onClick={() => handleLockStaging(lockReason.trim())}>Lock anyway</button>
                    </div>
                  </div>
                </div>
              )}

              {tab === "STAGING" && (
                <form className="scan-bar" onSubmit={handleAddScan}>
                  <div className="dropdown-wrap">
                    <label>Scan Part Barcode or Type Part #</label>
                    <input
                      ref={partInputRef}
                      value={partQuery}
                      disabled={!isStagingEditable}
                      onChange={(e) => handlePartInputChange(e.target.value)}
                      placeholder={isStagingEditable ? "Scan part barcode or type to search..." : "Select a dock to scan"}
                    />
                    {showDropdown && (
                      <div className="dropdown-menu">
                        {partMatches.map((pm) => (
                          <div key={pm.part_number} className="dd-row" onClick={() => selectPartFromDropdown(pm)}>
                            <div>
                              <div className="mono">{pm.part_number}</div>
                              <div style={{ fontSize: 12, color: "var(--muted)" }}>{pm.description}</div>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div>
                    <label>Material Description (Backend Mapped)</label>
                    <input value={selectedPart?.description || ""} disabled placeholder="Auto-filled from Part Master" />
                  </div>

                  <div>
                    <label>Quantity</label>
                    <input
                      ref={qtyInputRef}
                      type="number"
                      min="1"
                      value={qtyInput}
                      disabled={!isStagingEditable}
                      onChange={(e) => setQtyInput(e.target.value)}
                      placeholder="Qty"
                    />
                  </div>

                  <button type="submit" className="btn btn-green" disabled={!isStagingEditable}>
                    + Add
                  </button>

                  <button
                    type="button"
                    className="btn btn-dark"
                    disabled={!isStagingEditable || (bundle?.rawLines.length || 0) === 0}
                    onClick={() => handleLockStaging()}
                  >
                    Lock & Ready for Loading
                  </button>
                </form>
              )}
            </div>

            <div className="split-panes">
              <div className="card">
                <div className="pane-header">
                  <span className="pane-title">Individual Scanned Line Items ({bundle?.rawLines.length || 0})</span>
                </div>
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>#</th>
                        <th>Part Number</th>
                        <th>Description</th>
                        <th>Qty</th>
                        <th>Time (IST)</th>
                        {isStagingEditable && <th>Action</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {(bundle?.rawLines || []).map((row, idx) => (
                        <tr key={row.scan_id} className={pickRowClass(row.part_number)}>
                          <td>{(bundle?.rawLines.length || 0) - idx}</td>
                          <td className="mono">
                            {row.part_number}
                            {renderMethodBadge(row.entry_method)}
                            {renderPickFlag(row.part_number)}
                          </td>
                          <td>{row.description}</td>
                          <td className="mono">{row.quantity}</td>
                          <td style={{ color: "var(--muted)", fontSize: 12 }}>{formatISTTime(row.scanned_at)}</td>
                          {isStagingEditable && (
                            <td>
                              <button className="btn btn-danger" style={{ height: 28, padding: "0 8px" }} onClick={() => handleDeleteScan(row.scan_id)}>
                                ✕
                              </button>
                            </td>
                          )}
                        </tr>
                      ))}
                      {(!bundle?.rawLines || bundle.rawLines.length === 0) && (
                        <tr><td colSpan={6} style={{ textAlign: "center", padding: 28, color: "var(--muted)" }}>No line items on this dock.</td></tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="card">
                <div className="pane-header">
                  <div>
                    <span className="pane-title">Consolidated Dock Manifest ({consolidatedList.length} SKUs)</span>
                    <div className="mono" style={{ fontSize: 12, color: "var(--green-dark)", marginTop: 2 }}>
                      Total Units: {consolidatedList.reduce((sum, r) => sum + r.total_quantity, 0)}
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: 8 }}>
                    <button
                      type="button"
                      className="btn btn-outline"
                      style={{ height: 34, padding: "0 12px", fontSize: 12 }}
                      disabled={consolidatedList.length === 0}
                      onClick={() => copyAlignedColumn(consolidatedList.map((c) => c.part_number), "PARTS")}
                    >
                      {copiedField === "PARTS" ? `✓ Copied ${consolidatedList.length} Parts` : "Copy Parts"}
                    </button>
                    <button
                      type="button"
                      className="btn btn-outline"
                      style={{ height: 34, padding: "0 12px", fontSize: 12 }}
                      disabled={consolidatedList.length === 0}
                      onClick={() => copyAlignedColumn(consolidatedList.map((c) => c.total_quantity), "QTYS")}
                    >
                      {copiedField === "QTYS" ? `✓ Copied ${consolidatedList.length} Qtys` : "Copy Qtys"}
                    </button>
                  </div>
                </div>
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Part Number</th>
                        <th>Material Description</th>
                        <th>Scans</th>
                        <th>Consolidated Qty</th>
                      </tr>
                    </thead>
                    <tbody>
                      {consolidatedList.map((c) => (
                        <tr key={c.part_number} className={pickRowClass(c.part_number)}>
                          <td className="mono">
                            {c.part_number}
                            {renderPickFlag(c.part_number)}
                          </td>
                          <td>{c.description}</td>
                          <td>{c.scan_count}</td>
                          <td className="mono" style={{ fontSize: 15, color: "#065f46" }}>{c.total_quantity}</td>
                        </tr>
                      ))}
                      {consolidatedList.length === 0 && (
                        <tr><td colSpan={4} style={{ textAlign: "center", padding: 28, color: "var(--muted)" }}>Consolidated totals appear here.</td></tr>
                      )}
                    </tbody>
                  </table>
                </div>

                {tab === "LOADING" && session && (
                  <div className="loading-footer">
                    <span style={{ fontSize: 12, color: "var(--muted)", fontWeight: 700 }}>
                      Post-Loading Actions for {session.dock_number}:
                    </span>
                    <div style={{ display: "flex", gap: 8 }}>
                      <button className="btn btn-green" onClick={() => handleFinalizeLoading("COMPLETE")}>
                        Complete Loading (Clear Screen)
                      </button>
                      <button className="btn btn-outline" onClick={() => handleFinalizeLoading("KEEP")}>
                        Keep Data (Until Next Batch)
                      </button>
                      <button className="btn btn-danger" onClick={() => handleFinalizeLoading("VOID")}>
                        Delete Data
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </>
        )}

        {tab === "PARTS" && (
          <div className="split-panes">
            <div className="card">
              <h3 style={{ marginTop: 0 }}>SAP Material Master Import</h3>
              <p style={{ fontSize: 13, color: "var(--muted)", marginBottom: 12 }}>
                Upload your SAP Excel/CSV sheet (<code>.xlsx</code>, <code>.xls</code>, <code>.csv</code>) or paste rows directly from Excel. Only <b>Material</b> and <b>Material Description</b> are extracted.
              </p>

              <div style={{ marginBottom: 12, padding: 12, background: "#f8fafc", border: "1.5px dashed var(--border)", borderRadius: 8 }}>
                <label>Option A: Upload SAP Sheet (.xlsx / .xls / .csv)</label>
                <input
                  type="file"
                  accept=".xlsx,.xls,.csv,.tsv,.txt"
                  onChange={handleExcelFileUpload}
                  style={{ padding: "8px 10px", height: "auto" }}
                />
                {importFileName && (
                  <div style={{ fontSize: 12, color: "var(--green-dark)", fontWeight: 700, marginTop: 6 }}>
                    Loaded file: {importFileName}
                  </div>
                )}
              </div>

              <label>Option B: Paste Directly from Excel / SAP Export</label>
              <textarea
                rows={5}
                style={{ width: "100%", padding: 10, borderRadius: 8, border: "1.5px solid var(--border)", fontFamily: "monospace", fontSize: 12 }}
                placeholder={"Material\tPlant\tValuation Type\tMaterial Description\n340A0000505D\tW004\t\tSHLDR BOLT HEX SKT HD M8X1.25X32-10.9 PT"}
                value={pasteText}
                onChange={(e) => handlePasteChange(e.target.value)}
              />

              {parsedPreview.length > 0 && (
                <div style={{ marginTop: 12 }}>
                  <div style={{ fontSize: 12, fontWeight: 700, color: "#065f46", marginBottom: 6 }}>
                    Extracted {parsedPreview.length} unique parts (showing first 5):
                  </div>
                  <table>
                    <thead>
                      <tr><th>Material (Extracted)</th><th>Material Description (Extracted)</th></tr>
                    </thead>
                    <tbody>
                      {parsedPreview.slice(0, 5).map((item) => (
                        <tr key={item.part_number}>
                          <td className="mono">{item.part_number}</td>
                          <td>{item.description}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              <div style={{ display: "flex", gap: 10, marginTop: 14 }}>
                <select value={importMode} onChange={(e) => setImportMode(e.target.value as "MERGE" | "REPLACE")} style={{ width: 220 }}>
                  <option value="MERGE">Merge / Update Existing</option>
                  <option value="REPLACE">Replace Entire Catalog</option>
                </select>
                <button
                  className="btn btn-green"
                  disabled={parsedPreview.length === 0 || isImporting}
                  onClick={handleConfirmImport}
                >
                  {isImporting ? "Importing..." : `Import ${parsedPreview.length} Parts to DB`}
                </button>
              </div>
            </div>

            <div className="card">
              <h3 style={{ marginTop: 0 }}>Active Part Master ({allParts.length} latest shown)</h3>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr><th>Material</th><th>Material Description</th></tr>
                  </thead>
                  <tbody>
                    {allParts.map((p) => (
                      <tr key={p.part_number}>
                        <td className="mono">{p.part_number}</td>
                        <td>{p.description}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {tab === "DASHBOARD" && (
          <div>
            <div className="dash-summary">
              <div className="dash-kpi st-STAGING"><div className="kpi-label">Scanning</div><div className="kpi-value">{dashboard?.summary?.scanning ?? 0}</div></div>
              <div className="dash-kpi st-READY_FOR_LOADING"><div className="kpi-label">Staged · Ready</div><div className="kpi-value">{dashboard?.summary?.ready ?? 0}</div></div>
              <div className="dash-kpi st-KEPT"><div className="kpi-label">Loading (Kept)</div><div className="kpi-value">{dashboard?.summary?.kept ?? 0}</div></div>
              <div className="dash-kpi st-IDLE"><div className="kpi-label">Idle Docks</div><div className="kpi-value">{dashboard?.summary?.idle ?? 0}</div></div>
              <div className="dash-kpi"><div className="kpi-label">Loads Completed Today</div><div className="kpi-value">{dashboard?.summary?.completedToday ?? 0}</div></div>
              <div className="dash-kpi"><div className="kpi-label">Units Completed Today</div><div className="kpi-value">{dashboard?.summary?.unitsCompletedToday ?? 0}</div></div>
            </div>

            {(() => {
              const pk = dashboard?.picklist;
              const active = pk?.picklist;
              const sm = pk?.summary;
              const lines = filterPickLines(pk?.lines || [], pickFilter);
              return (
                <div className="card" style={{ marginBottom: 16 }}>
                  <div className="pane-header">
                    <div>
                      <span className="pane-title">Picklist vs Staged (all docks)</span>
                      <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 2 }}>
                        {active
                          ? <>Active: <b>{active.file_name || "picklist"}</b> · uploaded {formatISTDateTime(active.uploaded_at)} · counting scans since upload</>
                          : "No active picklist. Upload one to compare against what's staged."}
                      </div>
                    </div>
                    <div style={{ display: "flex", gap: 8 }}>
                      {active && <button className="btn btn-outline" onClick={() => exportPicklistCSV()}>Export CSV</button>}
                      {active && <button className="btn btn-outline" onClick={closePicklist}>Close picklist</button>}
                      <button className="btn btn-dark" onClick={() => setShowPickUpload((v) => !v)}>
                        {active ? "Upload next picklist" : "Upload picklist"}
                      </button>
                    </div>
                  </div>

                  <form
                    className="part-search"
                    onSubmit={(e) => { e.preventDefault(); runPartSearch(); }}
                  >
                    <input
                      value={partSearch}
                      onChange={(e) => setPartSearch(e.target.value)}
                      placeholder="🔍 Scan or type a part number / name: is it on the picklist, was it scanned or loaded, which dock?"
                    />
                    <button type="submit" className="btn btn-dark">Search</button>
                    {partSearchResult && (
                      <button type="button" className="btn btn-outline" onClick={() => { setPartSearch(""); setPartSearchResult(null); }}>Clear</button>
                    )}
                  </form>
                  {partSearchError && <div className="error-box">{partSearchError}</div>}
                  {partSearchResult && (
                    <div className="search-results">
                      {partSearchResult.results.length === 0 && (
                        <div style={{ padding: 10, color: "var(--muted)", fontWeight: 700 }}>
                          No part matches "{partSearch}" in Part Master or the picklist.
                        </div>
                      )}
                      {partSearchResult.results.map((r: any) => {
                        const remaining = Math.max(0, r.required_qty - r.scanned_qty);
                        return (
                          <div key={r.part_number} className={`search-card ${r.on_picklist ? "" : r.scanned_qty > 0 ? "extra-row" : ""}`}>
                            <div className="search-head">
                              <div>
                                <span className="mono" style={{ fontSize: 16 }}>{r.part_number}</span>
                                <span style={{ marginLeft: 8, color: "var(--slate)" }}>{r.part_name}</span>
                              </div>
                              <div style={{ display: "flex", gap: 6 }}>
                                {r.on_picklist
                                  ? <span className="pk-badge pk-match">On picklist</span>
                                  : <span className="pk-badge pk-extra">Not on picklist</span>}
                                {r.status && PICK_STATUS[r.status] && r.status !== "NOT_ON_PICKLIST" && (
                                  <span className={`pk-badge ${PICK_STATUS[r.status].cls}`}>{PICK_STATUS[r.status].label}</span>
                                )}
                                {r.carry_qty > 0 && (
                                  <span className="pk-badge pk-carry">Carry-over {r.carry_remaining > 0 ? `${r.carry_remaining} left` : "✓"}</span>
                                )}
                              </div>
                            </div>
                            <div className="search-stats">
                              <div><div className="kpi-label">Picklist qty</div><div className="mono">{r.on_picklist ? r.required_qty : "-"}{r.carry_qty > 0 && <span style={{ fontSize: 11, color: "var(--muted)" }}> (incl. {r.carry_qty} carry)</span>}</div></div>
                              <div><div className="kpi-label">Scanned</div><div className="mono">{r.scanned_qty}</div></div>
                              <div><div className="kpi-label">Scanning now</div><div className="mono">{r.staging_qty}</div></div>
                              <div><div className="kpi-label">Staged · Ready</div><div className="mono">{r.ready_qty}</div></div>
                              <div><div className="kpi-label">Loaded</div><div className="mono">{r.loaded_qty}</div></div>
                              <div><div className="kpi-label">Still to scan</div><div className="mono" style={{ color: remaining > 0 ? "var(--danger)" : undefined }}>{r.on_picklist ? remaining : "-"}</div></div>
                            </div>
                            {r.sessions.length > 0 ? (
                              <table>
                                <thead><tr><th>Dock</th><th>Stage</th><th>Qty</th><th>Scans</th><th>Last Scan (IST)</th><th></th></tr></thead>
                                <tbody>
                                  {r.sessions.map((x: any) => (
                                    <tr key={x.session_id}>
                                      <td className="mono">{x.dock_number}</td>
                                      <td><span className={`tile-pill st-${x.status}`}>{x.status === "COMPLETED" ? "Loaded" : STATUS_LABELS[x.status] || x.status}</span></td>
                                      <td className="mono">{x.qty}</td>
                                      <td>{x.scans}</td>
                                      <td style={{ fontSize: 12 }}>{formatISTDateTime(x.last_scan)}</td>
                                      <td>
                                        {x.status === "COMPLETED" ? (
                                          <button type="button" className="tile-link" onClick={() => openDockAudit(x.dock_number)}>History</button>
                                        ) : (
                                          <button type="button" className="tile-link" onClick={() => openDockProcess({ dock_number: x.dock_number, status: x.status })}>Open dock</button>
                                        )}
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            ) : (
                              <div style={{ fontSize: 12, color: "var(--muted)", fontWeight: 700 }}>
                                Not scanned on any dock {partSearchResult.picklist ? "since this picklist was uploaded" : "today"}.
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {(showPickUpload || !active) && (
                    <div className="pick-upload">
                      <div style={{ flex: 1 }}>
                        <label>Picklist file (.xlsx / .xls / .csv) with "Part ID" and "Need to be Picked" columns</label>
                        <input type="file" accept=".xlsx,.xls,.csv" onChange={handlePicklistFile} style={{ padding: "8px 10px", height: "auto" }} />
                        {pickPreview.length > 0 && (
                          <div style={{ fontSize: 12, color: "var(--green-dark)", fontWeight: 700, marginTop: 6 }}>
                            {pickFileName}: {pickPreview.length} parts, {pickPreview.reduce((s, r) => s + r.required_qty, 0)} units to pick
                          </div>
                        )}
                        {pickError && <div className="error-box" style={{ marginTop: 8, marginBottom: 0 }}>{pickError}</div>}
                      </div>
                      <button className="btn btn-green" disabled={pickPreview.length === 0 || pickUploading} onClick={uploadPicklist}>
                        {pickUploading ? "Uploading..." : `Upload ${pickPreview.length || ""} parts`}
                      </button>
                    </div>
                  )}

                  {active && sm && sm.short + sm.missing === 0 && (
                    <div className="pick-done">
                      ✓ Every part on this picklist has been staged
                      {sm.excess + sm.notOnPicklist > 0 ? ` (with ${sm.excess + sm.notOnPicklist} excess / extra part${sm.excess + sm.notOnPicklist > 1 ? "s" : ""})` : ""}.
                      {" "}Once loading is finished, click <b>Upload next picklist</b>.
                    </div>
                  )}

                  {active && sm && (
                    <>
                      <div className="pick-summary">
                        <div className="pick-progress">
                          <div className="kpi-label">Picked vs picklist</div>
                          <div className="kpi-value">{sm.progressPct}%</div>
                          <div className="bar"><div style={{ width: `${Math.min(100, sm.progressPct)}%` }} /></div>
                        </div>
                        {[
                          ["ALL", `All (${sm.parts + sm.notOnPicklist})`],
                          ["ISSUES", `Issues (${sm.short + sm.missing + sm.excess + sm.notOnPicklist})`],
                          ["MATCH", `✓ Match (${sm.match})`],
                          ["SHORT", `Short (${sm.short})`],
                          ["MISSING", `Missing (${sm.missing})`],
                          ["EXCESS", `Excess (${sm.excess})`],
                          ["NOT_ON_PICKLIST", `Not on picklist (${sm.notOnPicklist})`],
                          ...(sm.carryParts ? [["CARRY", `Carry-over (${sm.carryOpenParts} of ${sm.carryParts} open)`]] : []),
                        ].map(([k, label]) => (
                          <button key={k} className={`chip ${pickFilter === k ? "active" : ""}`} onClick={() => setPickFilter(k)}>{label}</button>
                        ))}
                      </div>
                      {renderPickTable(lines)}
                    </>
                  )}
                </div>
              );
            })()}

            {dashboard?.picklist?.picklist && (() => {
              const pk = dashboard.picklist;
              const bad = (pk.lines || []).filter((l: any) => l.status === "NOT_ON_PICKLIST" || l.status === "EXCESS");
              if (bad.length === 0) return null;
              const extra = bad.filter((l: any) => l.status === "NOT_ON_PICKLIST");
              const over = bad.filter((l: any) => l.status === "EXCESS");
              return (
                <div className="card extra-panel" style={{ marginBottom: 16 }}>
                  <div className="pane-header">
                    <div>
                      <span className="pane-title">
                        ⚠ Staged but not on the picklist: {extra.length} part{extra.length === 1 ? "" : "s"}
                        {over.length > 0 && ` · Over picklist qty: ${over.length} part${over.length === 1 ? "" : "s"}`}
                      </span>
                      <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 2 }}>
                        These were scanned since the picklist was uploaded. Check them before the truck is loaded.
                      </div>
                    </div>
                    <button className="btn btn-outline" onClick={() => exportPicklistCSV(bad, "not-on-picklist")}>Export CSV</button>
                  </div>
                  <div className="table-wrap" style={{ maxHeight: 260 }}>
                    <table>
                      <thead>
                        <tr><th>Part ID</th><th>Part Name</th><th>Issue</th><th>Picklist Qty</th><th>Staged Qty</th><th>Extra Qty</th><th>Staged on Docks</th></tr>
                      </thead>
                      <tbody>
                        {bad.map((l: any) => (
                          <tr key={l.part_number} className={l.status === "NOT_ON_PICKLIST" ? "extra-row" : "excess-row"}>
                            <td className="mono">{l.part_number}</td>
                            <td>{l.part_name}</td>
                            <td><span className={`pk-badge ${PICK_STATUS[l.status]?.cls}`}>{l.status === "NOT_ON_PICKLIST" ? "Not on picklist" : "Over picklist"}</span></td>
                            <td className="mono">{l.required_qty}</td>
                            <td className="mono">{l.staged_qty}</td>
                            <td className="mono" style={{ color: "var(--danger)" }}>+{l.staged_qty - l.required_qty}</td>
                            <td style={{ fontSize: 12, fontWeight: 700 }}>
                              {Object.entries(l.docks || {}).map(([d, q]) => `${d}: ${q}`).join(" · ") || "-"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              );
            })()}

            {dashboard?.picklist?.summary?.carryParts > 0 && (() => {
              const pk = dashboard.picklist;
              const sm = pk.summary;
              const open = (pk.lines || []).filter((l: any) => (l.carry_remaining || 0) > 0);
              const from = (pk.lines || []).find((l: any) => l.carry_from)?.carry_from || "previous picklist";
              return (
                <div className={`card ${open.length ? "prev-pick-warn" : "carry-done"}`} style={{ marginBottom: 16 }}>
                  <div className="pane-header">
                    <div>
                      <span className="pane-title">
                        {open.length
                          ? `⚠ Carry-over from previous picklist: ${open.length} of ${sm.carryParts} parts still to scan (${sm.carryOpenQty} units)`
                          : `✓ All ${sm.carryParts} carry-over parts from the previous picklist are scanned`}
                      </span>
                      <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 2 }}>
                        Missed on {from}, added to the current picklist. Scans on these parts clear the carry-over first.
                      </div>
                    </div>
                    {open.length > 0 && (
                      <button className="btn btn-outline" onClick={() => exportPicklistCSV(open, "carry-over-open")}>Export CSV</button>
                    )}
                  </div>
                  {open.length > 0 && (
                    <div className="table-wrap" style={{ maxHeight: 260 }}>
                      <table>
                        <thead>
                          <tr><th>Part ID</th><th>Part Name</th><th>Carried Over</th><th>Scanned So Far</th><th>Still to Scan</th><th>Also on New Picklist</th><th>Staged on Docks</th></tr>
                        </thead>
                        <tbody>
                          {open.map((l: any) => (
                            <tr key={l.part_number}>
                              <td className="mono">{l.part_number}</td>
                              <td>{l.part_name}</td>
                              <td className="mono">{l.carry_qty}</td>
                              <td className="mono">{l.carry_cleared}</td>
                              <td className="mono" style={{ color: "var(--danger)" }}>{l.carry_remaining}</td>
                              <td className="mono">{l.new_qty > 0 ? `Yes, +${l.new_qty}` : "No"}</td>
                              <td style={{ fontSize: 12 }}>
                                {Object.entries(l.docks || {}).map(([d, q]) => `${String(d).replace("DOCK-", "")}: ${q}`).join(" · ") || "-"}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              );
            })()}

            {dashboard?.previousPicklist && !dashboard.previousPicklist.carriedForward && (() => {
              const prev = dashboard.previousPicklist;
              const un = prev.unscanned || [];
              return (
                <div className={`card ${un.length ? "prev-pick-warn" : ""}`} style={{ marginBottom: 16 }}>
                  <div className="pane-header">
                    <div>
                      <span className="pane-title">
                        {un.length ? `⚠ Not scanned from previous picklist (${un.length} part${un.length > 1 ? "s" : ""})` : "✓ Previous picklist fully scanned"}
                      </span>
                      {un.length > 0 && (
                        <div style={{ fontSize: 12, color: "var(--danger)", fontWeight: 700, marginTop: 2 }}>
                          These will be carried over automatically when the next picklist is uploaded.
                        </div>
                      )}
                      <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 2 }}>
                        {prev.picklist?.file_name || "picklist"} · uploaded {formatISTDateTime(prev.picklist?.uploaded_at)} · closed {formatISTDateTime(prev.picklist?.closed_at)} · {prev.summary?.progressPct}% picked
                      </div>
                    </div>
                    <div style={{ display: "flex", gap: 8 }}>
                      {un.length > 0 && <button className="btn btn-outline" onClick={() => exportPicklistCSV(un, "not-scanned-previous-picklist")}>Export CSV</button>}
                      <button className="btn btn-outline" onClick={() => { setTab("HISTORY"); setAuditView("PICKLISTS"); loadPicklistHistory(); }}>All picklists</button>
                    </div>
                  </div>
                  {un.length > 0 && renderPickTable(un, 260)}
                </div>
              );
            })()}

            <div className="dash-grid">
              {(dashboard?.docks || []).map((d: any) => (
                <div key={d.dock_number} className={`dock-tile tile-${d.status} ${dashboard?.picklist?.dockFlags?.[d.dock_number] ? "tile-flag" : ""}`} onClick={() => openDockProcess(d)}
                  title={d.status === "READY_FOR_LOADING" || d.status === "KEPT" ? "Open Loading Gate for this dock" : "Open Staging Bay for this dock"}
                >
                  <div className="tile-head">
                    <span className="tile-dock">{d.dock_number}</span>
                    <span className={`tile-pill st-${d.status}`}>{STATUS_LABELS[d.status] || d.status}</span>
                  </div>
                  {dashboard?.picklist?.dockFlags?.[d.dock_number] && (
                    <div className="tile-alert">
                      ⚠ Picklist:{" "}
                      {[
                        dashboard.picklist.dockFlags[d.dock_number].notOnPicklist ? `${dashboard.picklist.dockFlags[d.dock_number].notOnPicklist} not on picklist` : "",
                        dashboard.picklist.dockFlags[d.dock_number].excess ? `${dashboard.picklist.dockFlags[d.dock_number].excess} excess` : "",
                      ].filter(Boolean).join(" · ")}
                      <div className="tile-alert-parts">
                        {(dashboard.picklist.dockFlags[d.dock_number].parts || []).slice(0, 4).map((x: any) => (
                          <div key={x.part_number}>
                            {x.part_number} · {x.qty} {x.status === "NOT_ON_PICKLIST" ? "(not on picklist)" : "(over picklist)"}
                          </div>
                        ))}
                        {(dashboard.picklist.dockFlags[d.dock_number].parts || []).length > 4 && (
                          <div>+{dashboard.picklist.dockFlags[d.dock_number].parts.length - 4} more</div>
                        )}
                      </div>
                      {d.lock_note && <div style={{ fontWeight: 600 }}>Reason: {d.lock_note}</div>}
                    </div>
                  )}
                  {d.status === "IDLE" ? (
                    <div className="tile-empty">No active load</div>
                  ) : (
                    <>
                      <div className="tile-stats">
                        <div><div className="kpi-label">Lines</div><div className="mono">{d.line_count}</div></div>
                        <div><div className="kpi-label">Parts</div><div className="mono">{d.part_count}</div></div>
                        <div><div className="kpi-label">Units</div><div className="mono">{d.total_qty}</div></div>
                      </div>
                      <div className="tile-meta">
                        <div>Opened {formatISTTime(d.created_at)} · {minutesSince(d.created_at)} ago</div>
                        {d.locked_at && <div>Locked {formatISTTime(d.locked_at)} · {minutesSince(d.locked_at)} ago</div>}
                        <div>Last scan {d.last_scan_at ? formatISTTime(d.last_scan_at) : "-"}</div>
                        {(d.obd_number || d.truck_number) && (
                          <div className="mono">OBD {d.obd_number || "-"} · Truck {d.truck_number || "-"}</div>
                        )}
                      </div>
                    </>
                  )}
                  <div className="tile-foot">
                    <span>{d.status === "READY_FOR_LOADING" || d.status === "KEPT" ? "Open Loading Gate >" : d.status === "STAGING" ? "Open Staging Bay >" : "Start staging >"}</span>
                    <button
                      type="button"
                      className="tile-link"
                      onClick={(e) => { e.stopPropagation(); openDockAudit(d.dock_number); }}
                    >
                      History
                    </button>
                  </div>
                </div>
              ))}
            </div>
            <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 10 }}>
              Refreshes every 5 seconds. Click a dock to open its Staging or Loading screen. Use "History" on a tile for its audit history.
            </div>
          </div>
        )}

        {tab === "HISTORY" && (
          <div className="audit-switch">
            <button className={`chip ${auditView === "SESSIONS" ? "active" : ""}`} onClick={() => setAuditView("SESSIONS")}>Dock sessions</button>
            <button className={`chip ${auditView === "PICKLISTS" ? "active" : ""}`} onClick={() => { setAuditView("PICKLISTS"); loadPicklistHistory(); }}>Picklists</button>
          </div>
        )}

        {tab === "HISTORY" && auditView === "PICKLISTS" && (
          <div className="card">
            <div className="pane-header">
              <h3 style={{ margin: 0 }}>Picklist History</h3>
              <span style={{ fontSize: 12, color: "var(--muted)" }}>Click a picklist to see which parts were not scanned</span>
            </div>
            <div className="table-wrap" style={{ maxHeight: 700 }}>
              <table>
                <thead>
                  <tr>
                    <th></th><th>File</th><th>Status</th><th>Uploaded (IST)</th><th>Closed (IST)</th><th>Parts</th>
                    <th>Picked %</th><th>✓ Match</th><th>Short</th><th>Missing</th><th>Excess</th><th>Not on picklist</th><th>Carry-over</th>
                  </tr>
                </thead>
                <tbody>
                  {picklistHistory.map((p) => (
                    <React.Fragment key={p.picklist_id}>
                      <tr className="audit-row" onClick={() => togglePicklistDetail(p.picklist_id)}>
                        <td>{expandedPicklistId === p.picklist_id ? "▾" : "▸"}</td>
                        <td>{p.file_name || "-"}</td>
                        <td>{p.status === "ACTIVE" ? <span className="pk-badge pk-match">Active</span> : "Closed"}</td>
                        <td style={{ fontSize: 12 }}>{formatISTDateTime(p.uploaded_at)}</td>
                        <td style={{ fontSize: 12 }}>{formatISTDateTime(p.closed_at)}</td>
                        <td className="mono">{p.parts}</td>
                        <td className="mono">{p.summary ? `${p.summary.progressPct}%` : "-"}</td>
                        <td className="mono">{p.summary?.match ?? "-"}</td>
                        <td className="mono" style={{ color: p.summary?.short ? "var(--amber)" : undefined }}>{p.summary?.short ?? "-"}</td>
                        <td className="mono" style={{ color: p.summary?.missing ? "var(--danger)" : undefined }}>{p.summary?.missing ?? "-"}</td>
                        <td className="mono">{p.summary?.excess ?? "-"}</td>
                        <td className="mono">{p.summary?.notOnPicklist ?? "-"}</td>
                        <td style={{ fontSize: 12 }}>
                          {p.summary?.carryParts
                            ? <span className={`pk-badge ${p.summary.carryOpenParts ? "pk-carry" : "pk-match"}`}>{p.summary.carryOpenParts ? `${p.summary.carryOpenParts} of ${p.summary.carryParts} open` : `${p.summary.carryParts} cleared`}</span>
                            : "-"}
                          {p.carried_to && <div style={{ color: "var(--muted)", marginTop: 2 }}>Missed parts carried forward</div>}
                        </td>
                      </tr>
                      {expandedPicklistId === p.picklist_id && (
                        <tr>
                          <td colSpan={13} style={{ background: "#f8fafc" }}>
                            {!expandedPicklist ? (
                              <div style={{ padding: 10, color: "var(--muted)" }}>Loading…</div>
                            ) : (
                              <>
                                <div className="pick-summary" style={{ marginTop: 6 }}>
                                  {[
                                    ["NOT_SCANNED", `Not scanned (${filterPickLines(expandedPicklist.lines, "NOT_SCANNED").length})`],
                                    ["ISSUES", `All issues (${filterPickLines(expandedPicklist.lines, "ISSUES").length})`],
                                    ["ALL", `All (${expandedPicklist.lines.length})`],
                                    ...(filterPickLines(expandedPicklist.lines, "CARRY").length ? [["CARRY", `Carry-over (${filterPickLines(expandedPicklist.lines, "CARRY").length})`]] : []),
                                  ].map(([k, label]) => (
                                    <button key={k} className={`chip ${histPickFilter === k ? "active" : ""}`} onClick={() => setHistPickFilter(k)}>{label}</button>
                                  ))}
                                  <button
                                    className="btn btn-outline"
                                    style={{ height: 30, marginLeft: "auto" }}
                                    onClick={() => exportPicklistCSV(filterPickLines(expandedPicklist.lines, histPickFilter), `picklist-${(p.file_name || "result").replace(/\.[^.]+$/, "")}`)}
                                  >
                                    Export CSV
                                  </button>
                                </div>
                                {renderPickTable(filterPickLines(expandedPicklist.lines, histPickFilter), 420)}
                              </>
                            )}
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  ))}
                  {picklistHistory.length === 0 && (
                    <tr><td colSpan={13} style={{ textAlign: "center", padding: 28, color: "var(--muted)" }}>No picklists uploaded yet.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {tab === "HISTORY" && auditView === "SESSIONS" && (
          <div className="card">
            <div className="pane-header">
              <h3 style={{ margin: 0 }}>Audit History</h3>
              <button className="btn btn-outline" onClick={exportAuditCSV}>Export CSV (all scan lines)</button>
            </div>

            <form
              className="audit-filters"
              onSubmit={(e) => { e.preventDefault(); loadAudit(1); }}
            >
              <div>
                <label>Dock</label>
                <select value={auditDock} onChange={(e) => setAuditDock(e.target.value)}>
                  <option value="ALL">All docks</option>
                  {DOCK_LIST.map((d) => <option key={d} value={d}>{d}</option>)}
                </select>
              </div>
              <div>
                <label>From (IST)</label>
                <input type="date" value={auditFrom} onChange={(e) => setAuditFrom(e.target.value)} />
              </div>
              <div>
                <label>To (IST)</label>
                <input type="date" value={auditTo} onChange={(e) => setAuditTo(e.target.value)} />
              </div>
              <div>
                <label>Status</label>
                <select value={auditStatus} onChange={(e) => setAuditStatus(e.target.value)}>
                  <option value="ALL">All</option>
                  <option value="STAGING">Scanning</option>
                  <option value="READY_FOR_LOADING">Staged · Ready</option>
                  <option value="KEPT">Loading (Kept)</option>
                  <option value="COMPLETED">Completed</option>
                  <option value="VOIDED">Voided</option>
                </select>
              </div>
              <div>
                <label>Search (Billing / STO / OBD / Truck / Part)</label>
                <input value={auditQuery} onChange={(e) => setAuditQuery(e.target.value)} placeholder="Type and press Enter" />
              </div>
              <button type="submit" className="btn btn-dark">Apply</button>
            </form>

            <div className="audit-presets">
              <button type="button" className="chip" onClick={() => { const t = todayIST(); setAuditFrom(t); setAuditTo(t); loadAudit(1, { from: t, to: t }); }}>Today</button>
              <button type="button" className="chip" onClick={() => { const f = daysAgoIST(6), t = todayIST(); setAuditFrom(f); setAuditTo(t); loadAudit(1, { from: f, to: t }); }}>Last 7 days</button>
              <button type="button" className="chip" onClick={() => { const f = daysAgoIST(29), t = todayIST(); setAuditFrom(f); setAuditTo(t); loadAudit(1, { from: f, to: t }); }}>Last 30 days</button>
              <button type="button" className="chip" onClick={() => { setAuditFrom(""); setAuditTo(""); loadAudit(1, { from: "", to: "" }); }}>All dates</button>
            </div>

            {errorMsg && <div className="error-box">{errorMsg}</div>}

            <div className="table-wrap" style={{ maxHeight: 640 }}>
              <table>
                <thead>
                  <tr>
                    <th></th>
                    <th>Dock</th>
                    <th>Status</th>
                    <th>Billing Doc #</th>
                    <th>STO #</th>
                    <th>OBD #</th>
                    <th>Truck #</th>
                    <th>Lines</th>
                    <th>Parts</th>
                    <th>Units</th>
                    <th>Started (IST)</th>
                    <th>Locked (IST)</th>
                    <th>Closed (IST)</th>
                  </tr>
                </thead>
                <tbody>
                  {(auditData?.rows || []).map((h) => (
                    <React.Fragment key={h.session_id}>
                      <tr className="audit-row" onClick={() => toggleSessionDetail(h.session_id)}>
                        <td>{expandedSessionId === h.session_id ? "▾" : "▸"}</td>
                        <td className="mono">{h.dock_number}</td>
                        <td>{STATUS_LABELS[h.status] || h.status}</td>
                        <td className="mono">{h.billing_doc_number || "-"}</td>
                        <td className="mono">{h.sto_number || "-"}</td>
                        <td className="mono">{h.obd_number || "-"}</td>
                        <td className="mono">{h.truck_number || "-"}</td>
                        <td className="mono">{h.line_count}</td>
                        <td className="mono">{h.part_count}</td>
                        <td className="mono">{h.total_qty}</td>
                        <td style={{ fontSize: 12 }}>{formatISTDateTime(h.created_at)}</td>
                        <td style={{ fontSize: 12 }}>{formatISTDateTime(h.locked_at)}</td>
                        <td style={{ fontSize: 12 }}>{formatISTDateTime(h.completed_at)}</td>
                      </tr>
                      {expandedSessionId === h.session_id && (
                        <tr>
                          <td colSpan={13} style={{ background: "#f8fafc" }}>
                            {!expandedDetail ? (
                              <div style={{ padding: 10, color: "var(--muted)" }}>Loading scan lines…</div>
                            ) : (
                              <div className="split-panes">
                                <div>
                                  <div className="pane-title" style={{ marginBottom: 6 }}>All Scanned Lines ({expandedDetail.rawLines.length})</div>
                                  <table>
                                    <thead>
                                      <tr><th>#</th><th>Part Number</th><th>Description</th><th>Qty</th><th>Method</th><th>Scanned (IST)</th></tr>
                                    </thead>
                                    <tbody>
                                      {expandedDetail.rawLines.map((r: any, i: number) => (
                                        <tr key={r.scan_id}>
                                          <td>{i + 1}</td>
                                          <td className="mono">{r.part_number}</td>
                                          <td>{r.description}</td>
                                          <td className="mono">{r.quantity}</td>
                                          <td>{renderMethodBadge(r.entry_method)}</td>
                                          <td style={{ fontSize: 12 }}>{formatISTDateTime(r.scanned_at)}</td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                </div>
                                <div>
                                  <div className="pane-title" style={{ marginBottom: 6 }}>Consolidated ({expandedDetail.consolidated.length} SKUs)</div>
                                  <table>
                                    <thead>
                                      <tr><th>Part Number</th><th>Description</th><th>Scans</th><th>Qty</th></tr>
                                    </thead>
                                    <tbody>
                                      {expandedDetail.consolidated.map((c: any) => (
                                        <tr key={c.part_number}>
                                          <td className="mono">{c.part_number}</td>
                                          <td>{c.description}</td>
                                          <td>{c.scan_count}</td>
                                          <td className="mono">{c.total_quantity}</td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                </div>
                              </div>
                            )}
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  ))}
                  {auditData && auditData.rows.length === 0 && (
                    <tr><td colSpan={13} style={{ textAlign: "center", padding: 28, color: "var(--muted)" }}>No dock sessions match these filters.</td></tr>
                  )}
                </tbody>
              </table>
            </div>

            {auditData && auditData.total > 0 && (
              <div className="audit-pager">
                <span>
                  Showing {(auditData.page - 1) * auditData.pageSize + 1}–{Math.min(auditData.page * auditData.pageSize, auditData.total)} of {auditData.total} sessions
                </span>
                <div style={{ display: "flex", gap: 8 }}>
                  <button className="btn btn-outline" disabled={auditPage <= 1} onClick={() => loadAudit(auditPage - 1)}>‹ Prev</button>
                  <button className="btn btn-outline" disabled={auditPage * auditData.pageSize >= auditData.total} onClick={() => loadAudit(auditPage + 1)}>Next ›</button>
                </div>
              </div>
            )}
          </div>
        )}

        {tab === "ANALYTICS" && (
          <div>
            <div className="card" style={{ marginBottom: 14 }}>
              <div className="pane-header">
                <div>
                  <h3 style={{ margin: 0 }}>Barcode Scan vs. Manual Selection Analytics</h3>
                  <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 2 }}>
                    Identifies SKUs frequently entered via dropdown/typing due to missing or unreadable shopfloor barcode labels.
                  </div>
                </div>
                <button className="btn btn-outline" onClick={downloadAnalyticsCSV}>
                  Export CSV Log
                </button>
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12, marginTop: 12 }}>
                <div style={{ padding: 12, background: "#f0fdf4", borderRadius: 8, border: "1px solid #bbf7d0" }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: "#166534" }}>BARCODE SCAN RATE</div>
                  <div className="mono" style={{ fontSize: 22, fontWeight: 800, color: "#14532d" }}>
                    {analyticsData?.summary?.scanRate ?? 0}%
                  </div>
                </div>
                <div style={{ padding: 12, background: "#f8fafc", borderRadius: 8, border: "1px solid var(--border)" }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: "var(--muted)" }}>BARCODE SCANS</div>
                  <div className="mono" style={{ fontSize: 22, fontWeight: 800 }}>
                    {analyticsData?.summary?.barcodeScans ?? 0}
                  </div>
                </div>
                <div style={{ padding: 12, background: "#fffbeb", borderRadius: 8, border: "1px solid #fde68a" }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: "#92400e" }}>DROPDOWN SELECTED</div>
                  <div className="mono" style={{ fontSize: 22, fontWeight: 800, color: "#78350f" }}>
                    {analyticsData?.summary?.dropdownSelects ?? 0}
                  </div>
                </div>
                <div style={{ padding: 12, background: "#f8fafc", borderRadius: 8, border: "1px solid var(--border)" }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: "var(--muted)" }}>MANUAL TYPED</div>
                  <div className="mono" style={{ fontSize: 22, fontWeight: 800 }}>
                    {analyticsData?.summary?.manualTyped ?? 0}
                  </div>
                </div>
              </div>
            </div>

            <div className="split-panes">
              <div className="card">
                <h4 style={{ marginTop: 0 }}>Parts Requiring Label Check (Sorted by Manual/Dropdown Count)</h4>
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Part Number</th>
                        <th>Description</th>
                        <th>Barcode Scans</th>
                        <th>Dropdown / Typed</th>
                        <th>Manual %</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(analyticsData?.byPart || []).map((p: any) => (
                        <tr key={p.part_number}>
                          <td className="mono">{p.part_number}</td>
                          <td>{p.description}</td>
                          <td className="mono" style={{ color: "#166534" }}>{p.barcode_count}</td>
                          <td className="mono" style={{ color: p.manual_count > 0 ? "#b45309" : "inherit", fontWeight: 700 }}>
                            {p.manual_count}
                          </td>
                          <td className="mono">{p.manual_pct}%</td>
                        </tr>
                      ))}
                      {(!analyticsData?.byPart || analyticsData.byPart.length === 0) && (
                        <tr><td colSpan={5} style={{ textAlign: "center", padding: 24, color: "var(--muted)" }}>No scan telemetry recorded yet.</td></tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="card">
                <h4 style={{ marginTop: 0 }}>Recent Entry Method Log (Last 100 Entries)</h4>
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Time (IST)</th>
                        <th>Dock</th>
                        <th>Part Number</th>
                        <th>Qty</th>
                        <th>Method</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(analyticsData?.recentLogs || []).map((r: any) => (
                        <tr key={r.scan_id}>
                          <td style={{ fontSize: 12, color: "var(--muted)" }}>{formatISTDateTime(r.scanned_at)}</td>
                          <td className="mono">{r.dock_number}</td>
                          <td className="mono">{r.part_number}</td>
                          <td className="mono">{r.quantity}</td>
                          <td>{renderMethodBadge(r.entry_method)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
