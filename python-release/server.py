import csv
import io
import json
import mimetypes
import os
import re
import sqlite3
import urllib.request
import uuid
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.path.join(BASE_DIR, "ather_dock.db")
PUBLIC_DIR = os.path.join(BASE_DIR, "public")
DESIGNATED_DOCKS = [f"DOCK-{i}" for i in range(40, 49) if i != 43]
IST = timezone(timedelta(hours=5, minutes=30))

# (request body key, dock_sessions column). All four are mandatory before COMPLETE at the Loading Gate.
METADATA_FIELDS = [
    ("billingDocNumber", "billing_doc_number"),
    ("stoNumber", "sto_number"),
    ("obdNumber", "obd_number"),
    ("truckNumber", "truck_number"),
]
METADATA_LABELS = ["Billing Doc #", "STO #", "OBD #", "Truck #"]

MIME_OVERRIDES = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
}


def now_ist() -> str:
    return datetime.now(IST).isoformat(timespec="seconds")


def get_db():
    conn = sqlite3.connect(DB_PATH, timeout=15)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode = WAL;")
    conn.execute("PRAGMA foreign_keys = ON;")
    return conn


def ensure_column(conn, table: str, column: str, col_def: str):
    cols = [r["name"] for r in conn.execute(f"PRAGMA table_info({table})").fetchall()]
    if column not in cols:
        conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {col_def}")


def init_db():
    with get_db() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS part_master (
              part_number TEXT PRIMARY KEY,
              description TEXT NOT NULL,
              default_pack_qty INTEGER NOT NULL DEFAULT 1,
              is_active INTEGER NOT NULL DEFAULT 1,
              updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS dock_sessions (
              session_id TEXT PRIMARY KEY,
              dock_number TEXT NOT NULL,
              status TEXT NOT NULL,
              billing_doc_number TEXT,
              sto_number TEXT,
              obd_number TEXT,
              truck_number TEXT,
              created_at TEXT NOT NULL,
              locked_at TEXT,
              completed_at TEXT
            );

            CREATE TABLE IF NOT EXISTS scan_lines (
              scan_id TEXT PRIMARY KEY,
              session_id TEXT NOT NULL,
              part_number TEXT NOT NULL,
              quantity INTEGER NOT NULL,
              entry_method TEXT NOT NULL DEFAULT 'LEGACY',
              scanned_at TEXT NOT NULL,
              FOREIGN KEY (session_id) REFERENCES dock_sessions(session_id)
            );
            """
        )
        ensure_column(conn, "dock_sessions", "billing_doc_number", "TEXT")
        ensure_column(conn, "dock_sessions", "sto_number", "TEXT")
        ensure_column(conn, "scan_lines", "entry_method", "TEXT NOT NULL DEFAULT 'LEGACY'")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_sessions_dock_created ON dock_sessions(dock_number, created_at)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_sessions_status ON dock_sessions(status)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_scan_lines_session ON scan_lines(session_id)")
        ensure_column(conn, "dock_sessions", "lock_note", "TEXT")
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS picklists (
              picklist_id TEXT PRIMARY KEY,
              file_name TEXT,
              status TEXT NOT NULL DEFAULT 'ACTIVE',
              uploaded_at TEXT NOT NULL,
              closed_at TEXT
            );

            CREATE TABLE IF NOT EXISTS picklist_lines (
              picklist_id TEXT NOT NULL,
              part_number TEXT NOT NULL,
              part_name TEXT,
              required_qty INTEGER NOT NULL,
              pss_qty INTEGER,
              pss_type TEXT,
              priority TEXT,
              line_order INTEGER NOT NULL,
              PRIMARY KEY (picklist_id, part_number),
              FOREIGN KEY (picklist_id) REFERENCES picklists(picklist_id)
            );
            """
        )
        ensure_column(conn, "picklists", "final_result", "TEXT")
        ensure_column(conn, "picklists", "carried_to", "TEXT")
        ensure_column(conn, "picklist_lines", "carry_qty", "INTEGER NOT NULL DEFAULT 0")
        ensure_column(conn, "picklist_lines", "carry_from", "TEXT")

        cnt = conn.execute("SELECT COUNT(*) AS cnt FROM part_master").fetchone()["cnt"]
        if cnt == 0:
            ts = now_ist()
            samples = [
                ("ATH-450X-MTR01", "PMSM Traction Motor Assembly 6.4kW", 1, ts),
                ("ATH-BAT-37KWH", "3.7 kWh Li-Ion Battery Pack Gen 4", 1, ts),
                ("ATH-CHAS-MAIN", "Hybrid Aluminum Main Frame Chassis", 1, ts),
                ("ATH-DASH-7IN", "7-Inch TFT Touchscreen Dashboard Cluster", 4, ts),
                ("ATH-CHGR-700W", "Ather Duo Portable Charger 700W", 5, ts),
                ("ATH-BRK-DISC200", "200mm Hydraulic Front Brake Disc", 10, ts),
                ("ATH-SUSP-MONO", "Rear Monoshock Suspension Unit", 4, ts),
                ("ATH-HARN-HV01", "High Voltage Main Wiring Harness", 6, ts),
                ("ATH-TYRE-9090", "90/90-12 Tubeless Front Tyre MRF", 5, ts),
                ("ATH-MIR-SET02", "Rear View Mirror Assembly LH/RH Pair", 10, ts),
            ]
            conn.executemany(
                "INSERT OR IGNORE INTO part_master (part_number, description, default_pack_qty, updated_at) VALUES (?, ?, ?, ?)",
                samples,
            )


def normalize_dock(raw: str) -> str:
    clean = str(raw or "").strip().upper()
    if not clean:
        raise ValueError("Dock number is required.")
    dock = f"DOCK-{clean}" if re.fullmatch(r"\d+", clean) else clean
    if dock not in DESIGNATED_DOCKS:
        raise ValueError(f"Invalid dock {dock}. Allowed docks: {', '.join(DESIGNATED_DOCKS)}")
    return dock


def get_docks_overview():
    with get_db() as conn:
        rows = conn.execute(
            """SELECT ds.dock_number, ds.status, ds.session_id, ds.billing_doc_number, ds.sto_number,
                      ds.obd_number, ds.truck_number, ds.created_at, ds.locked_at, ds.lock_note,
                      (SELECT COUNT(*) FROM scan_lines WHERE session_id = ds.session_id) AS line_count,
                      (SELECT COUNT(DISTINCT part_number) FROM scan_lines WHERE session_id = ds.session_id) AS part_count,
                      COALESCE((SELECT SUM(quantity) FROM scan_lines WHERE session_id = ds.session_id), 0) AS total_qty,
                      (SELECT MAX(scanned_at) FROM scan_lines WHERE session_id = ds.session_id) AS last_scan_at
               FROM dock_sessions ds
               WHERE ds.status IN ('STAGING', 'READY_FOR_LOADING', 'KEPT')
               ORDER BY ds.created_at ASC"""
        ).fetchall()
    active_map = {r["dock_number"]: dict(r) for r in rows}
    keys = ("session_id", "billing_doc_number", "sto_number", "obd_number", "truck_number",
            "created_at", "locked_at", "last_scan_at", "lock_note")
    result = []
    for dock in DESIGNATED_DOCKS:
        a = active_map.get(dock)
        item = {"dock_number": dock, "status": a["status"] if a else "IDLE"}
        for k in keys:
            item[k] = a[k] if a else None
        item["line_count"] = a["line_count"] if a else 0
        item["part_count"] = a["part_count"] if a else 0
        item["total_qty"] = a["total_qty"] if a else 0
        result.append(item)
    return result


def get_dashboard():
    docks = get_docks_overview()
    today = datetime.now(IST).strftime("%Y-%m-%d")
    with get_db() as conn:
        done = conn.execute(
            """SELECT COUNT(*) AS loads,
                      COALESCE(SUM((SELECT SUM(quantity) FROM scan_lines WHERE session_id = ds.session_id)), 0) AS units
               FROM dock_sessions ds
               WHERE ds.status = 'COMPLETED' AND substr(ds.completed_at, 1, 10) = ?""",
            (today,),
        ).fetchone()
    counts = {s: 0 for s in ("IDLE", "STAGING", "READY_FOR_LOADING", "KEPT")}
    for d in docks:
        counts[d["status"]] = counts.get(d["status"], 0) + 1
    return {
        "date": today,
        "summary": {
            "scanning": counts["STAGING"],
            "ready": counts["READY_FOR_LOADING"],
            "kept": counts["KEPT"],
            "idle": counts["IDLE"],
            "completedToday": done["loads"] or 0,
            "unitsCompletedToday": done["units"] or 0,
        },
        "docks": docks,
        "picklist": get_picklist_comparison(),
        "previousPicklist": get_previous_picklist(),
    }


AUDIT_STATUSES = ("STAGING", "READY_FOR_LOADING", "KEPT", "COMPLETED", "VOIDED")


def build_audit_filter(qs):
    """Build WHERE clause for audit queries from query-string params.

    Params: dock, from, to (YYYY-MM-DD, IST session start date), status, q (search).
    """
    where, params = [], []
    dock = (qs.get("dock", [""])[0]).strip()
    if dock and dock.upper() != "ALL":
        where.append("ds.dock_number = ?")
        params.append(normalize_dock(dock))
    date_from = (qs.get("from", [""])[0]).strip()
    date_to = (qs.get("to", [""])[0]).strip()
    for val in (date_from, date_to):
        if val and not re.fullmatch(r"\d{4}-\d{2}-\d{2}", val):
            raise ValueError("Dates must be in YYYY-MM-DD format.")
    if date_from:
        where.append("substr(ds.created_at, 1, 10) >= ?")
        params.append(date_from)
    if date_to:
        where.append("substr(ds.created_at, 1, 10) <= ?")
        params.append(date_to)
    status = (qs.get("status", [""])[0]).strip().upper()
    if status and status != "ALL":
        if status not in AUDIT_STATUSES:
            raise ValueError("Invalid status filter.")
        where.append("ds.status = ?")
        params.append(status)
    q = (qs.get("q", [""])[0]).strip().upper()
    if q:
        like = f"%{q}%"
        where.append(
            """(UPPER(COALESCE(ds.billing_doc_number, '')) LIKE ? OR UPPER(COALESCE(ds.sto_number, '')) LIKE ?
                OR UPPER(COALESCE(ds.obd_number, '')) LIKE ? OR UPPER(COALESCE(ds.truck_number, '')) LIKE ?
                OR EXISTS (SELECT 1 FROM scan_lines s2 WHERE s2.session_id = ds.session_id AND s2.part_number LIKE ?))"""
        )
        params.extend([like] * 5)
    clause = ("WHERE " + " AND ".join(where)) if where else ""
    return clause, params


def get_audit_sessions(qs):
    clause, params = build_audit_filter(qs)
    try:
        page = max(1, int(qs.get("page", ["1"])[0]))
        page_size = min(200, max(1, int(qs.get("pageSize", ["50"])[0])))
    except ValueError:
        raise ValueError("page and pageSize must be numbers.")
    with get_db() as conn:
        total = conn.execute(f"SELECT COUNT(*) AS cnt FROM dock_sessions ds {clause}", params).fetchone()["cnt"]
        rows = conn.execute(
            f"""SELECT ds.*,
                       (SELECT COUNT(*) FROM scan_lines WHERE session_id = ds.session_id) AS line_count,
                       (SELECT COUNT(DISTINCT part_number) FROM scan_lines WHERE session_id = ds.session_id) AS part_count,
                       COALESCE((SELECT SUM(quantity) FROM scan_lines WHERE session_id = ds.session_id), 0) AS total_qty
                FROM dock_sessions ds
                {clause}
                ORDER BY ds.created_at DESC
                LIMIT ? OFFSET ?""",
            params + [page_size, (page - 1) * page_size],
        ).fetchall()
    return {"total": total, "page": page, "pageSize": page_size, "rows": [dict(r) for r in rows]}


def get_session_detail(session_id: str):
    with get_db() as conn:
        sess = conn.execute("SELECT * FROM dock_sessions WHERE session_id = ?", (session_id,)).fetchone()
        if not sess:
            raise ValueError("Session not found.")
        raw_rows = conn.execute(
            """SELECT sl.scan_id, sl.part_number, COALESCE(pm.description, '') AS description, sl.quantity,
                      sl.entry_method, sl.scanned_at
               FROM scan_lines sl
               LEFT JOIN part_master pm ON pm.part_number = sl.part_number
               WHERE sl.session_id = ?
               ORDER BY sl.rowid ASC""",
            (session_id,),
        ).fetchall()
        cons_rows = conn.execute(
            """SELECT sl.part_number, COALESCE(pm.description, '') AS description,
                      CAST(SUM(sl.quantity) AS INTEGER) AS total_quantity, COUNT(sl.scan_id) AS scan_count
               FROM scan_lines sl
               LEFT JOIN part_master pm ON pm.part_number = sl.part_number
               WHERE sl.session_id = ?
               GROUP BY sl.part_number
               ORDER BY MIN(sl.rowid) ASC""",
            (session_id,),
        ).fetchall()
    return {"session": dict(sess), "rawLines": [dict(r) for r in raw_rows], "consolidated": [dict(r) for r in cons_rows]}


def get_audit_export_csv(qs) -> str:
    clause, params = build_audit_filter(qs)
    with get_db() as conn:
        rows = conn.execute(
            f"""SELECT ds.dock_number, ds.status, ds.billing_doc_number, ds.sto_number, ds.obd_number, ds.truck_number,
                       ds.created_at, ds.locked_at, ds.completed_at,
                       sl.part_number, COALESCE(pm.description, '') AS description, sl.quantity, sl.entry_method, sl.scanned_at
                FROM dock_sessions ds
                JOIN scan_lines sl ON sl.session_id = ds.session_id
                LEFT JOIN part_master pm ON pm.part_number = sl.part_number
                {clause}
                ORDER BY ds.created_at DESC, sl.rowid ASC""",
            params,
        ).fetchall()
    out = io.StringIO()
    writer = csv.writer(out)
    writer.writerow([
        "Dock", "Status", "Billing Doc #", "STO #", "OBD #", "Truck #", "Session Started", "Locked At",
        "Completed At", "Part Number", "Description", "Quantity", "Entry Method", "Scanned At",
    ])
    for r in rows:
        writer.writerow([r[k] if r[k] is not None else "" for k in r.keys()])
    return out.getvalue()


def get_active_bundle(dock_raw: str):
    dock_number = normalize_dock(dock_raw)
    with get_db() as conn:
        session_row = conn.execute(
            """SELECT * FROM dock_sessions
               WHERE dock_number = ? AND status IN ('STAGING', 'READY_FOR_LOADING', 'KEPT')
               ORDER BY created_at DESC LIMIT 1""",
            (dock_number,),
        ).fetchone()

        if not session_row:
            return {"dockNumber": dock_number, "session": None, "rawLines": [], "consolidated": []}

        session = dict(session_row)
        raw_rows = conn.execute(
            """SELECT sl.scan_id, sl.part_number, pm.description, sl.quantity, sl.entry_method, sl.scanned_at
               FROM scan_lines sl
               JOIN part_master pm ON pm.part_number = sl.part_number
               WHERE sl.session_id = ?
               ORDER BY sl.rowid DESC""",
            (session["session_id"],),
        ).fetchall()

        cons_rows = conn.execute(
            """SELECT sl.part_number,
                      pm.description,
                      CAST(SUM(sl.quantity) AS INTEGER) AS total_quantity,
                      COUNT(sl.scan_id) AS scan_count
               FROM scan_lines sl
               JOIN part_master pm ON pm.part_number = sl.part_number
               WHERE sl.session_id = ?
               GROUP BY sl.part_number, pm.description
               ORDER BY MIN(sl.rowid) ASC""",
            (session["session_id"],),
        ).fetchall()

    return {
        "dockNumber": dock_number,
        "session": session,
        "rawLines": [dict(r) for r in raw_rows],
        "consolidated": [dict(r) for r in cons_rows],
    }


def get_scan_analytics():
    with get_db() as conn:
        totals = conn.execute(
            """SELECT
                 COUNT(*) AS total_lines,
                 SUM(CASE WHEN entry_method = 'BARCODE_SCAN' THEN 1 ELSE 0 END) AS barcode_scans,
                 SUM(CASE WHEN entry_method = 'DROPDOWN_SELECT' THEN 1 ELSE 0 END) AS dropdown_selects,
                 SUM(CASE WHEN entry_method = 'MANUAL_TYPED' THEN 1 ELSE 0 END) AS manual_typed
               FROM scan_lines"""
        ).fetchone()

        total_lines = totals["total_lines"] or 0
        barcode_scans = totals["barcode_scans"] or 0
        dropdown_selects = totals["dropdown_selects"] or 0
        manual_typed = totals["manual_typed"] or 0
        tracked = barcode_scans + dropdown_selects + manual_typed
        scan_rate = round((barcode_scans / tracked) * 100, 1) if tracked > 0 else 0

        by_part_rows = conn.execute(
            """SELECT
                 sl.part_number,
                 pm.description,
                 SUM(CASE WHEN sl.entry_method = 'BARCODE_SCAN' THEN 1 ELSE 0 END) AS barcode_count,
                 SUM(CASE WHEN sl.entry_method IN ('DROPDOWN_SELECT', 'MANUAL_TYPED') THEN 1 ELSE 0 END) AS manual_count,
                 COUNT(*) AS total_count
               FROM scan_lines sl
               JOIN part_master pm ON pm.part_number = sl.part_number
               GROUP BY sl.part_number, pm.description
               ORDER BY manual_count DESC, total_count DESC
               LIMIT 100"""
        ).fetchall()

        by_part = []
        for r in by_part_rows:
            d = dict(r)
            d["manual_pct"] = round((d["manual_count"] / d["total_count"]) * 100, 1) if d["total_count"] > 0 else 0
            by_part.append(d)

        recent_rows = conn.execute(
            """SELECT
                 sl.scan_id,
                 ds.dock_number,
                 sl.part_number,
                 pm.description,
                 sl.quantity,
                 sl.entry_method,
                 sl.scanned_at
               FROM scan_lines sl
               JOIN dock_sessions ds ON ds.session_id = sl.session_id
               JOIN part_master pm ON pm.part_number = sl.part_number
               ORDER BY sl.rowid DESC
               LIMIT 100"""
        ).fetchall()

    return {
        "summary": {
            "totalLines": total_lines,
            "barcodeScans": barcode_scans,
            "dropdownSelects": dropdown_selects,
            "manualTyped": manual_typed,
            "scanRate": scan_rate,
        },
        "byPart": by_part,
        "recentLogs": [dict(r) for r in recent_rows],
    }


# ---------------------------------------------------------------------------
# Picklist vs Staged
# One ACTIVE picklist covers all docks. Staged qty = every scan line scanned
# since the picklist was uploaded, in any session that is not VOIDED.
# ---------------------------------------------------------------------------

def get_active_picklist(conn):
    return conn.execute(
        "SELECT * FROM picklists WHERE status = 'ACTIVE' ORDER BY uploaded_at DESC LIMIT 1"
    ).fetchone()


def classify(required: int, staged: int) -> str:
    if required <= 0:
        return "NOT_ON_PICKLIST"
    if staged == 0:
        return "MISSING"
    if staged < required:
        return "SHORT"
    if staged > required:
        return "EXCESS"
    return "MATCH"


def get_picklist_comparison(picklist_id: str = None):
    """Live comparison for the active picklist (or a given one).

    Closed picklists return the result saved when they were closed.
    """
    with get_db() as conn:
        if picklist_id:
            pl = conn.execute("SELECT * FROM picklists WHERE picklist_id = ?", (picklist_id,)).fetchone()
            if not pl:
                raise ValueError("Picklist not found.")
        else:
            pl = get_active_picklist(conn)
        if not pl:
            return {"picklist": None, "summary": None, "lines": [], "dockFlags": {}}
        pl = dict(pl)
        final = pl.pop("final_result", None)
        if pl["status"] != "ACTIVE" and final:
            saved = json.loads(final)
            saved["picklist"] = pl
            return saved
        req_rows = conn.execute(
            "SELECT * FROM picklist_lines WHERE picklist_id = ? ORDER BY line_order ASC", (pl["picklist_id"],)
        ).fetchall()
        staged_rows = conn.execute(
            """SELECT sl.part_number, ds.dock_number, CAST(SUM(sl.quantity) AS INTEGER) AS qty,
                      COALESCE(pm.description, '') AS description
               FROM scan_lines sl
               JOIN dock_sessions ds ON ds.session_id = sl.session_id
               LEFT JOIN part_master pm ON pm.part_number = sl.part_number
               WHERE ds.status != 'VOIDED' AND sl.scanned_at >= ? AND sl.scanned_at <= ?
               GROUP BY sl.part_number, ds.dock_number
               ORDER BY MIN(sl.rowid) ASC""",
            (pl["uploaded_at"], pl["closed_at"] or "9999"),
        ).fetchall()

    staged_total, staged_by_dock, desc = {}, {}, {}
    for r in staged_rows:
        staged_total[r["part_number"]] = staged_total.get(r["part_number"], 0) + r["qty"]
        staged_by_dock.setdefault(r["part_number"], {})[r["dock_number"]] = r["qty"]
        desc[r["part_number"]] = r["description"]

    lines, on_list = [], set()
    for r in req_rows:
        pn = r["part_number"]
        on_list.add(pn)
        staged = staged_total.get(pn, 0)
        carry = r["carry_qty"] or 0
        # Staged qty is applied to the carry-over first (it is the older demand).
        carry_cleared = min(staged, carry)
        lines.append({
            "part_number": pn,
            "part_name": r["part_name"] or desc.get(pn, ""),
            "required_qty": r["required_qty"],
            "new_qty": r["required_qty"] - carry,
            "carry_qty": carry,
            "carry_cleared": carry_cleared,
            "carry_remaining": carry - carry_cleared,
            "carry_from": r["carry_from"],
            "staged_qty": staged,
            "diff": staged - r["required_qty"],
            "status": classify(r["required_qty"], staged),
            "pss_type": r["pss_type"],
            "priority": r["priority"],
            "docks": staged_by_dock.get(pn, {}),
        })
    for pn, staged in staged_total.items():
        if pn in on_list:
            continue
        lines.append({
            "part_number": pn,
            "part_name": desc.get(pn, ""),
            "required_qty": 0,
            "new_qty": 0,
            "carry_qty": 0,
            "carry_cleared": 0,
            "carry_remaining": 0,
            "carry_from": None,
            "staged_qty": staged,
            "diff": staged,
            "status": "NOT_ON_PICKLIST",
            "pss_type": None,
            "priority": None,
            "docks": staged_by_dock.get(pn, {}),
        })

    counts = {k: 0 for k in ("MATCH", "SHORT", "MISSING", "EXCESS", "NOT_ON_PICKLIST")}
    for ln in lines:
        counts[ln["status"]] += 1
    total_required = sum(ln["required_qty"] for ln in lines)
    total_staged_on_list = sum(min(ln["staged_qty"], ln["required_qty"]) for ln in lines if ln["required_qty"] > 0)

    # Per-dock flags: parts this dock staged that are not on the picklist, or that push the total over.
    dock_flags = {}
    for ln in lines:
        if ln["status"] in ("NOT_ON_PICKLIST", "EXCESS"):
            for dock in ln["docks"]:
                f = dock_flags.setdefault(dock, {"notOnPicklist": 0, "excess": 0, "parts": []})
                f["notOnPicklist" if ln["status"] == "NOT_ON_PICKLIST" else "excess"] += 1
                f["parts"].append({"part_number": ln["part_number"], "status": ln["status"], "qty": ln["docks"][dock]})

    return {
        "picklist": pl,
        "summary": {
            "parts": len(req_rows),
            "match": counts["MATCH"],
            "short": counts["SHORT"],
            "missing": counts["MISSING"],
            "excess": counts["EXCESS"],
            "notOnPicklist": counts["NOT_ON_PICKLIST"],
            "requiredQty": total_required,
            "stagedQty": sum(staged_total.values()),
            "progressPct": round(total_staged_on_list * 100 / total_required, 1) if total_required else 0,
            "carryParts": sum(1 for ln in lines if ln["carry_qty"] > 0),
            "carryOpenParts": sum(1 for ln in lines if ln["carry_remaining"] > 0),
            "carryQty": sum(ln["carry_qty"] for ln in lines),
            "carryOpenQty": sum(ln["carry_remaining"] for ln in lines),
        },
        "lines": lines,
        "dockFlags": dock_flags,
    }


def search_picklist_part(q: str):
    """Find a part (by part number or name) against the active picklist.

    Returns, per matching part: whether it's on the picklist (qty, carry-over, status),
    and every dock session that scanned it since the picklist was uploaded
    (or today, if there is no active picklist), with qty and session status.
    COMPLETED sessions count as loaded.
    """
    q = (q or "").strip().upper()
    if len(q) < 2:
        raise ValueError("Type at least 2 characters.")
    comp = get_picklist_comparison()
    pl = comp["picklist"]
    since = pl["uploaded_at"] if pl else datetime.now(IST).strftime("%Y-%m-%d")
    by_part = {ln["part_number"]: ln for ln in comp["lines"]}
    like = f"%{q}%"
    with get_db() as conn:
        pm_rows = conn.execute(
            """SELECT part_number, description FROM part_master
               WHERE UPPER(part_number) LIKE ? OR UPPER(description) LIKE ? LIMIT 30""",
            (like, like),
        ).fetchall()
        pl_rows = conn.execute(
            """SELECT part_number, part_name FROM picklist_lines
               WHERE picklist_id = ? AND (UPPER(part_number) LIKE ? OR UPPER(COALESCE(part_name, '')) LIKE ?) LIMIT 30""",
            (pl["picklist_id"] if pl else "", like, like),
        ).fetchall()
        names = {r["part_number"]: r["description"] for r in pm_rows}
        for r in pl_rows:
            names.setdefault(r["part_number"], r["part_name"] or "")
        # Exact part numbers first, then picklist parts, then the rest.
        parts = sorted(names, key=lambda pn: (pn != q, pn not in by_part, pn))[:20]
        results = []
        for pn in parts:
            sess_rows = conn.execute(
                """SELECT ds.session_id, ds.dock_number, ds.status, ds.created_at, ds.completed_at,
                          CAST(SUM(sl.quantity) AS INTEGER) AS qty, COUNT(*) AS scans, MAX(sl.scanned_at) AS last_scan
                   FROM scan_lines sl JOIN dock_sessions ds ON ds.session_id = sl.session_id
                   WHERE sl.part_number = ? AND sl.scanned_at >= ? AND ds.status != 'VOIDED'
                   GROUP BY ds.session_id
                   ORDER BY last_scan DESC""",
                (pn, since),
            ).fetchall()
            sessions = [dict(r) for r in sess_rows]
            ln = by_part.get(pn)
            results.append({
                "part_number": pn,
                "part_name": names.get(pn) or (ln or {}).get("part_name", ""),
                "on_picklist": bool(ln and ln["required_qty"] > 0),
                "required_qty": ln["required_qty"] if ln else 0,
                "carry_qty": ln.get("carry_qty", 0) if ln else 0,
                "carry_remaining": ln.get("carry_remaining", 0) if ln else 0,
                "status": ln["status"] if ln else ("NOT_ON_PICKLIST" if sessions else ("NOT_SCANNED" if pl else None)),
                "scanned_qty": sum(x["qty"] for x in sessions),
                "staging_qty": sum(x["qty"] for x in sessions if x["status"] == "STAGING"),
                "ready_qty": sum(x["qty"] for x in sessions if x["status"] in ("READY_FOR_LOADING", "KEPT")),
                "loaded_qty": sum(x["qty"] for x in sessions if x["status"] == "COMPLETED"),
                "sessions": sessions,
            })
    return {"picklist": pl, "since": since, "results": results}


def get_session_picklist_issues(session_id: str):
    """Issues for one dock session against the active picklist (used at Lock)."""
    comp = get_picklist_comparison()
    if not comp["picklist"]:
        return None
    with get_db() as conn:
        sess = conn.execute("SELECT dock_number FROM dock_sessions WHERE session_id = ?", (session_id,)).fetchone()
        parts = [r["part_number"] for r in conn.execute(
            "SELECT DISTINCT part_number FROM scan_lines WHERE session_id = ?", (session_id,)
        ).fetchall()]
    by_part = {ln["part_number"]: ln for ln in comp["lines"]}
    issues = []
    for pn in parts:
        ln = by_part.get(pn)
        if ln and ln["status"] in ("NOT_ON_PICKLIST", "EXCESS"):
            issues.append({k: ln[k] for k in ("part_number", "part_name", "required_qty", "staged_qty", "diff", "status")})
    return {"dock": sess["dock_number"] if sess else None, "issues": issues, "summary": comp["summary"]}


def import_picklist(body):
    rows = body.get("lines") or []
    if not isinstance(rows, list) or not rows:
        raise ValueError("Picklist has no rows. Check that it has 'Part ID' and 'Need to be Picked' columns.")
    merged, order = {}, []
    for r in rows:
        pn = str(r.get("part_number") or "").strip().upper()
        if not pn:
            continue
        try:
            qty = int(float(str(r.get("required_qty") or "0").replace(",", "")))
        except ValueError:
            raise ValueError(f"Invalid quantity for part {pn}.")
        if qty < 0:
            raise ValueError(f"Negative quantity for part {pn}.")
        if pn not in merged:
            order.append(pn)
            pss = r.get("pss_qty")
            try:
                pss = int(float(str(pss).replace(",", ""))) if pss not in (None, "") else None
            except ValueError:
                pss = None
            merged[pn] = {
                "part_name": str(r.get("part_name") or "").strip(),
                "required_qty": 0,
                "pss_qty": pss,
                "pss_type": str(r.get("pss_type") or "").strip() or None,
                "priority": str(r.get("priority") or "").strip() or None,
            }
        merged[pn]["required_qty"] += qty
    if not merged:
        raise ValueError("No part numbers found in the picklist.")

    close_active_picklist()  # saves the old picklist's final result

    # Carry forward: the remaining qty of every SHORT / MISSING part on the last
    # closed picklist (not yet carried) is added to the new picklist as "Carry-over".
    carry_src = None
    with get_db() as conn:
        src = conn.execute(
            """SELECT picklist_id, file_name FROM picklists
               WHERE status = 'CLOSED' AND carried_to IS NULL AND final_result IS NOT NULL
               ORDER BY closed_at DESC LIMIT 1"""
        ).fetchone()
    carry = {}
    if src:
        carry_src = dict(src)
        prev = get_picklist_comparison(src["picklist_id"])
        for ln in prev["lines"]:
            if ln["status"] in ("SHORT", "MISSING") and ln["required_qty"] > ln["staged_qty"]:
                carry[ln["part_number"]] = (ln["required_qty"] - ln["staged_qty"], ln["part_name"])
    carry_label = (carry_src["file_name"] or "previous picklist") if carry_src else None
    for pn, (qty, name) in carry.items():
        if pn not in merged:
            order.append(pn)
            merged[pn] = {"part_name": name, "required_qty": 0, "pss_qty": None, "pss_type": None, "priority": None}
        merged[pn]["required_qty"] += qty
        merged[pn]["carry_qty"] = qty

    ts = now_ist()
    pid = str(uuid.uuid4())
    with get_db() as conn:
        if carry_src:
            conn.execute("UPDATE picklists SET carried_to = ? WHERE picklist_id = ?", (pid, carry_src["picklist_id"]))
        conn.execute(
            "INSERT INTO picklists (picklist_id, file_name, status, uploaded_at) VALUES (?, ?, 'ACTIVE', ?)",
            (pid, str(body.get("fileName") or "").strip() or None, ts),
        )
        conn.executemany(
            """INSERT INTO picklist_lines (picklist_id, part_number, part_name, required_qty, pss_qty, pss_type, priority,
                                          line_order, carry_qty, carry_from)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            [(pid, pn, merged[pn]["part_name"], merged[pn]["required_qty"], merged[pn]["pss_qty"],
              merged[pn]["pss_type"], merged[pn]["priority"], i, merged[pn].get("carry_qty", 0),
              carry_label if merged[pn].get("carry_qty") else None) for i, pn in enumerate(order)],
        )
    return {"picklistId": pid, "parts": len(order), "carryOverParts": len(carry)}


def close_active_picklist():
    """Close the active picklist and save its final picklist-vs-staged result."""
    comp = get_picklist_comparison()
    if not comp["picklist"]:
        return None
    ts = now_ist()
    final = {k: comp[k] for k in ("summary", "lines", "dockFlags")}
    with get_db() as conn:
        conn.execute(
            "UPDATE picklists SET status = 'CLOSED', closed_at = ?, final_result = ? WHERE picklist_id = ?",
            (ts, json.dumps(final), comp["picklist"]["picklist_id"]),
        )
    return comp["picklist"]["picklist_id"]


def list_picklists(limit: int = 50):
    with get_db() as conn:
        rows = conn.execute(
            """SELECT p.picklist_id, p.file_name, p.status, p.uploaded_at, p.closed_at, p.final_result, p.carried_to,
                      (SELECT COUNT(*) FROM picklist_lines WHERE picklist_id = p.picklist_id) AS parts,
                      (SELECT COALESCE(SUM(required_qty), 0) FROM picklist_lines WHERE picklist_id = p.picklist_id) AS required_qty
               FROM picklists p
               ORDER BY p.uploaded_at DESC
               LIMIT ?""",
            (limit,),
        ).fetchall()
    out = []
    for r in rows:
        d = dict(r)
        final = d.pop("final_result", None)
        if d["status"] == "ACTIVE":
            d["summary"] = get_picklist_comparison()["summary"]
        else:
            d["summary"] = json.loads(final)["summary"] if final else None
        out.append(d)
    return out


def get_previous_picklist():
    """Most recently closed picklist with its unscanned (short / missing) parts."""
    with get_db() as conn:
        row = conn.execute(
            "SELECT picklist_id FROM picklists WHERE status = 'CLOSED' AND final_result IS NOT NULL ORDER BY closed_at DESC LIMIT 1"
        ).fetchone()
    if not row:
        return None
    comp = get_picklist_comparison(row["picklist_id"])
    comp["unscanned"] = [ln for ln in comp["lines"] if ln["status"] in ("SHORT", "MISSING")]
    comp["carriedForward"] = bool(comp["picklist"].get("carried_to"))
    return comp


# ---------------------------------------------------------------------------
# Google Chat webhook (optional). Put the URL in env GCHAT_WEBHOOK_URL or in a
# file named gchat_webhook.txt next to server.py. If neither exists, alerts
# are skipped and only shown on the Dashboard.
# ---------------------------------------------------------------------------

def get_webhook_url():
    url = os.environ.get("GCHAT_WEBHOOK_URL", "").strip()
    if url:
        return url
    path = os.path.join(BASE_DIR, "gchat_webhook.txt")
    if os.path.isfile(path):
        with open(path, "r", encoding="utf-8") as f:
            return f.read().strip()
    return ""


def send_gchat_alert(text: str) -> bool:
    url = get_webhook_url()
    if not url.startswith("https://chat.googleapis.com/"):
        return False
    try:
        req = urllib.request.Request(
            url,
            data=json.dumps({"text": text}).encode("utf-8"),
            headers={"Content-Type": "application/json; charset=UTF-8"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=8) as resp:
            return 200 <= resp.status < 300
    except Exception as e:
        print(f"Google Chat alert failed: {e}")
        return False


def format_lock_alert(dock: str, reason: str, issues: list) -> str:
    lines = [f"*Picklist mismatch at lock: {dock}*", f"Reason: {reason or '-'}"]
    for i in issues[:25]:
        label = "Not on picklist" if i["status"] == "NOT_ON_PICKLIST" else f"Excess +{i['diff']}"
        lines.append(f"• {i['part_number']} ({i['part_name'] or '-'}): staged {i['staged_qty']}, picklist {i['required_qty']} → {label}")
    if len(issues) > 25:
        lines.append(f"…and {len(issues) - 25} more")
    lines.append(f"Time: {now_ist()}")
    return "\n".join(lines)


class AtherHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def send_json(self, status_code: int, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status_code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(body)

    def read_json(self):
        length = int(self.headers.get("Content-Length", 0))
        if length == 0:
            return {}
        raw = self.rfile.read(length).decode("utf-8")
        return json.loads(raw)

    def serve_static(self, req_path: str):
        clean_path = req_path.lstrip("/") or "index.html"
        target = os.path.normpath(os.path.join(PUBLIC_DIR, clean_path))
        if not target.startswith(PUBLIC_DIR) or not os.path.isfile(target):
            target = os.path.join(PUBLIC_DIR, "index.html")
        if not os.path.isfile(target):
            self.send_json(404, {"error": "Frontend build not found in public/ folder."})
            return

        ext = os.path.splitext(target)[1].lower()
        ctype = MIME_OVERRIDES.get(ext) or mimetypes.guess_type(target)[0] or "application/octet-stream"
        with open(target, "rb") as f:
            data = f.read()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()

    def do_GET(self):
        parsed = urlparse(self.path)
        path = unquote(parsed.path)
        qs = parse_qs(parsed.query)

        try:
            if path == "/api/v1/docks/overview":
                return self.send_json(200, get_docks_overview())

            m = re.fullmatch(r"/api/v1/docks/([^/]+)/active", path)
            if m:
                return self.send_json(200, get_active_bundle(m.group(1)))

            if path == "/api/v1/parts/search":
                q = (qs.get("q", [""])[0]).strip()
                with get_db() as conn:
                    if not q:
                        rows = conn.execute(
                            """SELECT part_number, description, default_pack_qty
                               FROM part_master WHERE is_active = 1
                               ORDER BY updated_at DESC, part_number ASC LIMIT 100"""
                        ).fetchall()
                    else:
                        like = f"%{q}%"
                        rows = conn.execute(
                            """SELECT part_number, description, default_pack_qty
                               FROM part_master
                               WHERE is_active = 1 AND (part_number LIKE ? OR description LIKE ?)
                               ORDER BY part_number ASC LIMIT 15""",
                            (like, like),
                        ).fetchall()
                return self.send_json(200, [dict(r) for r in rows])

            if path == "/api/v1/history":
                with get_db() as conn:
                    rows = conn.execute(
                        """SELECT ds.*,
                                  COALESCE((SELECT SUM(quantity) FROM scan_lines WHERE session_id = ds.session_id), 0) AS total_qty
                           FROM dock_sessions ds
                           WHERE status IN ('COMPLETED', 'VOIDED')
                           ORDER BY completed_at DESC LIMIT 100"""
                    ).fetchall()
                return self.send_json(200, [dict(r) for r in rows])

            if path == "/api/v1/analytics/scans":
                return self.send_json(200, get_scan_analytics())

            if path == "/api/v1/dashboard":
                return self.send_json(200, get_dashboard())

            if path == "/api/v1/picklist":
                return self.send_json(200, get_picklist_comparison())

            if path == "/api/v1/picklist/search":
                return self.send_json(200, search_picklist_part(qs.get("q", [""])[0]))

            if path == "/api/v1/picklists":
                return self.send_json(200, list_picklists())

            m = re.fullmatch(r"/api/v1/picklists/([^/]+)", path)
            if m:
                return self.send_json(200, get_picklist_comparison(m.group(1)))

            m = re.fullmatch(r"/api/v1/sessions/([^/]+)/picklist-check", path)
            if m:
                return self.send_json(200, get_session_picklist_issues(m.group(1)) or {"issues": [], "summary": None})

            if path == "/api/v1/audit/sessions":
                return self.send_json(200, get_audit_sessions(qs))

            if path == "/api/v1/audit/export":
                body = get_audit_export_csv(qs).encode("utf-8-sig")
                stamp = datetime.now(IST).strftime("%Y%m%d_%H%M")
                self.send_response(200)
                self.send_header("Content-Type", "text/csv; charset=utf-8")
                self.send_header("Content-Disposition", f'attachment; filename="ather-dock-audit-{stamp}.csv"')
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

            m = re.fullmatch(r"/api/v1/sessions/([^/]+)", path)
            if m:
                return self.send_json(200, get_session_detail(m.group(1)))

            return self.serve_static(path)
        except Exception as e:
            return self.send_json(400, {"error": str(e)})

    def do_POST(self):
        path = unquote(urlparse(self.path).path)
        try:
            body = self.read_json()

            m = re.fullmatch(r"/api/v1/docks/([^/]+)/session", path)
            if m:
                dock_number = normalize_dock(m.group(1))
                existing = get_active_bundle(dock_number)
                if existing["session"]:
                    return self.send_json(200, existing)
                with get_db() as conn:
                    conn.execute(
                        """INSERT INTO dock_sessions (session_id, dock_number, status, created_at)
                           VALUES (?, ?, 'STAGING', ?)""",
                        (str(uuid.uuid4()), dock_number, now_ist()),
                    )
                return self.send_json(201, get_active_bundle(dock_number))

            m = re.fullmatch(r"/api/v1/sessions/([^/]+)/scans", path)
            if m:
                session_id = m.group(1)
                with get_db() as conn:
                    sess = conn.execute("SELECT * FROM dock_sessions WHERE session_id = ?", (session_id,)).fetchone()
                    if not sess:
                        raise ValueError("Session not found.")
                    if sess["status"] != "STAGING":
                        raise ValueError("Dock is locked. Cannot add scans.")

                    code = str(body.get("partNumber", "")).strip().upper()
                    if not code or re.fullmatch(r"\d{8,14}", code):
                        raise ValueError("SU barcode rejected. Scan or select a valid Part Number.")

                    qty = int(body.get("quantity", 0))
                    if qty <= 0:
                        raise ValueError("Quantity must be a positive whole number.")

                    method = str(body.get("entryMethod", "MANUAL_TYPED")).strip().upper()
                    if method not in ("BARCODE_SCAN", "DROPDOWN_SELECT", "MANUAL_TYPED"):
                        method = "MANUAL_TYPED"

                    part = conn.execute(
                        "SELECT 1 FROM part_master WHERE part_number = ? AND is_active = 1", (code,)
                    ).fetchone()
                    if not part:
                        raise ValueError(f"Part {code} not found in Part Master.")

                    conn.execute(
                        """INSERT INTO scan_lines (scan_id, session_id, part_number, quantity, entry_method, scanned_at)
                           VALUES (?, ?, ?, ?, ?, ?)""",
                        (str(uuid.uuid4()), session_id, code, qty, method, now_ist()),
                    )
                    dock_num = sess["dock_number"]
                return self.send_json(201, get_active_bundle(dock_num))

            m = re.fullmatch(r"/api/v1/sessions/([^/]+)/finalize", path)
            if m:
                session_id = m.group(1)
                action = body.get("action")
                with get_db() as conn:
                    sess = conn.execute("SELECT * FROM dock_sessions WHERE session_id = ?", (session_id,)).fetchone()
                    if not sess:
                        raise ValueError("Session not found.")
                    if sess["status"] != "STAGING":
                        for key, col in METADATA_FIELDS:
                            if key in body:
                                val = str(body.get(key) or "").strip().upper() or None
                                conn.execute(f"UPDATE dock_sessions SET {col} = ? WHERE session_id = ?", (val, session_id))

                    ts = now_ist()
                    if action == "COMPLETE":
                        if sess["status"] == "STAGING":
                            raise ValueError("Lock staging before completing loading.")
                        current = conn.execute("SELECT * FROM dock_sessions WHERE session_id = ?", (session_id,)).fetchone()
                        missing = [label for (_, col), label in zip(METADATA_FIELDS, METADATA_LABELS) if not current[col]]
                        if missing:
                            raise ValueError("Fill all mandatory fields before completing: " + ", ".join(missing) + ".")
                        conn.execute(
                            "UPDATE dock_sessions SET status = 'COMPLETED', completed_at = ? WHERE session_id = ?",
                            (ts, session_id),
                        )
                    elif action == "KEEP":
                        conn.execute("UPDATE dock_sessions SET status = 'KEPT' WHERE session_id = ?", (session_id,))
                    elif action == "VOID":
                        conn.execute(
                            "UPDATE dock_sessions SET status = 'VOIDED', completed_at = ? WHERE session_id = ?",
                            (ts, session_id),
                        )
                    else:
                        raise ValueError("Invalid finalize action.")
                    dock_num = sess["dock_number"]
                return self.send_json(200, get_active_bundle(dock_num))

            if path == "/api/v1/picklist/upload":
                return self.send_json(201, import_picklist(body))

            if path == "/api/v1/picklist/close":
                close_active_picklist()
                return self.send_json(200, {"ok": True})

            if path == "/api/v1/parts/import":
                parts = body.get("parts") or []
                mode = body.get("mode", "MERGE")
                ts = now_ist()
                unique_map = {}
                for p in parts:
                    mat = str(p.get("part_number") or "").strip().upper()
                    desc = str(p.get("description") or "").strip()
                    if mat and desc:
                        unique_map[mat] = (mat, desc, ts)
                if not unique_map:
                    raise ValueError("No valid Material and Material Description pairs to import.")

                with get_db() as conn:
                    if mode == "REPLACE":
                        conn.execute("UPDATE part_master SET is_active = 0")
                    conn.executemany(
                        """INSERT INTO part_master (part_number, description, default_pack_qty, is_active, updated_at)
                           VALUES (?, ?, 1, 1, ?)
                           ON CONFLICT(part_number) DO UPDATE SET
                             description = excluded.description,
                             is_active = 1,
                             updated_at = excluded.updated_at""",
                        list(unique_map.values()),
                    )
                return self.send_json(200, {"success": True, "importedCount": len(unique_map)})

            return self.send_json(404, {"error": "Endpoint not found"})
        except Exception as e:
            return self.send_json(400, {"error": str(e)})

    def do_PATCH(self):
        path = unquote(urlparse(self.path).path)
        try:
            body = self.read_json()

            m = re.fullmatch(r"/api/v1/sessions/([^/]+)/lock", path)
            if m:
                session_id = m.group(1)
                with get_db() as conn:
                    sess = conn.execute("SELECT * FROM dock_sessions WHERE session_id = ?", (session_id,)).fetchone()
                    if not sess:
                        raise ValueError("Session not found.")
                    cnt = conn.execute("SELECT COUNT(*) AS cnt FROM scan_lines WHERE session_id = ?", (session_id,)).fetchone()["cnt"]
                    if cnt == 0:
                        raise ValueError("Scan at least one part before locking the dock.")
                    dock_num = sess["dock_number"]

                # Picklist check: warn, require a reason, then lock anyway and alert.
                check = get_session_picklist_issues(session_id)
                issues = check["issues"] if check else []
                reason = str(body.get("mismatchReason") or "").strip()
                if issues and not reason:
                    return self.send_json(409, {
                        "error": "Picklist mismatch. Enter a reason to lock anyway.",
                        "picklistIssues": issues,
                    })

                with get_db() as conn:
                    conn.execute(
                        "UPDATE dock_sessions SET status = 'READY_FOR_LOADING', locked_at = ?, lock_note = ? WHERE session_id = ?",
                        (now_ist(), reason if issues else None, session_id),
                    )
                if issues:
                    send_gchat_alert(format_lock_alert(dock_num, reason, issues))
                return self.send_json(200, get_active_bundle(dock_num))

            m = re.fullmatch(r"/api/v1/sessions/([^/]+)/metadata", path)
            if m:
                session_id = m.group(1)
                with get_db() as conn:
                    sess = conn.execute("SELECT * FROM dock_sessions WHERE session_id = ?", (session_id,)).fetchone()
                    if not sess:
                        raise ValueError("Session not found.")

                    if sess["status"] not in ("STAGING", "READY_FOR_LOADING", "KEPT"):
                        raise ValueError("This session is closed and can no longer be edited.")

                    # Billing Doc, STO and OBD: editable during Staging and at the Loading Gate.
                    for key, col in METADATA_FIELDS[:3]:
                        if key in body:
                            val = str(body.get(key) or "").strip().upper() or None
                            conn.execute(f"UPDATE dock_sessions SET {col} = ? WHERE session_id = ?", (val, session_id))

                    if "truckNumber" in body:
                        if sess["status"] == "STAGING":
                            raise ValueError("Truck Number can only be entered at the Loading Gate after staging is locked.")
                        truck = str(body.get("truckNumber") or "").strip().upper() or None
                        conn.execute("UPDATE dock_sessions SET truck_number = ? WHERE session_id = ?", (truck, session_id))

                    dock_num = sess["dock_number"]
                return self.send_json(200, get_active_bundle(dock_num))

            return self.send_json(404, {"error": "Endpoint not found"})
        except Exception as e:
            return self.send_json(400, {"error": str(e)})

    def do_DELETE(self):
        path = unquote(urlparse(self.path).path)
        try:
            m = re.fullmatch(r"/api/v1/sessions/([^/]+)/scans/([^/]+)", path)
            if m:
                session_id, scan_id = m.group(1), m.group(2)
                with get_db() as conn:
                    sess = conn.execute("SELECT * FROM dock_sessions WHERE session_id = ?", (session_id,)).fetchone()
                    if not sess or sess["status"] != "STAGING":
                        raise ValueError("Cannot delete scan from locked session.")
                    conn.execute("DELETE FROM scan_lines WHERE scan_id = ? AND session_id = ?", (scan_id, session_id))
                    dock_num = sess["dock_number"]
                return self.send_json(200, get_active_bundle(dock_num))

            return self.send_json(404, {"error": "Endpoint not found"})
        except Exception as e:
            return self.send_json(400, {"error": str(e)})


if __name__ == "__main__":
    init_db()
    port = int(os.environ.get("PORT", "8080"))
    httpd = ThreadingHTTPServer(("0.0.0.0", port), AtherHandler)
    print(f"Ather Dock Python Server running on http://0.0.0.0:{port}")
    httpd.serve_forever()
