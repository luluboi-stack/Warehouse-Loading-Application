# CLAUDE.md — Ather Dock & Loading Operations

## 1. System Overview

Local, offline-first warehouse dock staging and loading verification system built for Ather Energy shopfloor operations.

- **Live Server URL:** `http://192.168.225.52:8080`
- **Host Machine:** Windows 10/11 VM (`192.168.225.52`), user `abhinav.krishna`
- **App Directory (Windows):** `C:\Users\abhinav.krishna\ather-dock`
- **Source Repo (Mac):** `~/Desktop/ather-dock-scanner` (GitHub: `luluboi-stack/Warehouse-Loading-Application`, branch `main`)
- **Stack:**
  - **Backend:** Python 3 standard library (`ThreadingHTTPServer` + `sqlite3`, zero third-party pip dependencies) in `server.py`
  - **Frontend:** React + TypeScript + Vite (`frontend/src/App.tsx`), compiled to static assets in `public/` (`python-release/public/`)
  - **Database:** SQLite (`ather_dock.db` in WAL mode) stored locally on the Windows host (never committed to Git)

---

## 2. Active Dock Configuration

- **Designated Docks:** `DOCK-40`, `DOCK-41`, `DOCK-42`, `DOCK-44`, `DOCK-45`, `DOCK-46`, `DOCK-47`, `DOCK-48` (`DOCK-43` is excluded).
- Defined in `server.py` as:

  ```python
  DESIGNATED_DOCKS = [f"DOCK-{i}" for i in range(40, 49) if i != 43]
  ```

---

## 3. Core Business Rules & Field Permissions

1. **Two-Stage Workflow:**
   - **1. Staging Bay (`STAGING`):** Operators select a dock, scan or select valid SAP Material Part Numbers (`part_master`), and enter pack quantities. SU barcodes (8–14 digit numeric strings) are explicitly rejected.
   - **2. Loading Gate (`READY_FOR_LOADING` / `KEPT`):** Once staging is locked via **Lock & Ready for Loading**, line items are read-only and consolidated by `part_number` (preserving first-scanned order) with one-click **Copy Parts** and **Copy Qtys** buttons for SAP entry.
2. **Metadata Fields (Billing Doc #, STO #, OBD #, Truck #):**
   - `billing_doc_number`, `sto_number` and `obd_number` are editable during `STAGING` and at **2. Loading Gate** (`READY_FOR_LOADING` / `KEPT`).
   - `truck_number` is editable only at **2. Loading Gate** (`READY_FOR_LOADING` / `KEPT`).
   - All four are **mandatory** before `COMPLETE` (enforced in the UI and in `POST /finalize`). `KEEP` and `VOID` do not require them.
   - Scan lines stay read-only once staging is locked.
3. **Timestamps (IST):**
   - All backend timestamps are generated in IST (`Asia/Kolkata`, `UTC+05:30`) as ISO-8601 strings (`now_ist()`).
   - Frontend renders all timestamps explicitly in `Asia/Kolkata` (12-hour AM/PM IST). Legacy SQLite rows without timezone offsets are treated as UTC and converted to IST on display.
4. **Input Telemetry (`entry_method`):**
   - Every `scan_lines` row records how the part was entered:
     - `BARCODE_SCAN`: Full valid part number entered in `<= 180 ms` (HID barcode scanner burst).
     - `DROPDOWN_SELECT`: Operator typed a partial string and clicked a match in the autocomplete dropdown.
     - `MANUAL_TYPED`: Operator typed the full part number manually at human typing speed.
     - `LEGACY`: Historical rows created prior to telemetry tracking.
   - Surfaced in the **Scan Analytics** tab (5th top tab) with barcode scan rate KPIs, SKUs sorted by manual/dropdown frequency (to flag damaged shopfloor labels), and CSV log export.
5. **UI Tabs:** Dashboard (live dock tiles, refreshes every 5 s, click a tile for that dock's audit), 1. Staging Bay, 2. Loading Gate, Part Master Import, Audit History (dock / date range / status / search filters, 50 per page, click a row for all scan lines, CSV export), Scan Analytics.
6. **SAP `MM60` Part Master Import:**
   - Accepts `.xlsx`, `.xls`, `.csv`, `.tsv`, or direct Excel copy-paste.
   - Extracts Material (`part_number`) and Material Description (`description`), deduplicating by `part_number` with `MERGE` (upsert) or `REPLACE` modes.

7. **Picklist vs Staged (Dashboard):**
   - One `ACTIVE` picklist covers all docks. Upload on the Dashboard (`.xlsx` / `.xls` / `.csv`); columns read: `Part ID` → part, `Need to be Picked` → required qty (also `Part Name`, `PSS Qty`, `PSS Type`, `Priority`). Duplicate parts are summed. Uploading a new one closes the old one; **Close picklist** closes it without a replacement.
   - Staged qty = all scan lines scanned since the picklist was uploaded, in any session that is not `VOIDED`, summed across docks.
   - Per-part status: `MATCH`, `SHORT`, `MISSING` (nothing staged), `EXCESS`, `NOT_ON_PICKLIST`. Dashboard shows progress %, filter chips, per-dock breakdown and CSV export.
   - **At Lock:** if the dock has parts that are not on the picklist or push the total above it, `PATCH /lock` returns `409` with `picklistIssues`. The UI asks for a reason, resends with `mismatchReason`, the session stores it in `lock_note`, the dock tile is flagged red on the Dashboard, and a Google Chat alert is sent.
   - **Google Chat webhook:** env var `GCHAT_WEBHOOK_URL` or a file `gchat_webhook.txt` next to `server.py` on the Windows host (never commit it). Must start with `https://chat.googleapis.com/`; if missing, alerts are skipped and only the Dashboard shows the flag.
   - Picklist parts still have to exist in `part_master` to be scanned.
   - **Closing / next picklist:** uploading the next picklist (or **Close picklist**) closes the active one and saves its final result as JSON in `picklists.final_result`. The Dashboard then shows **Not scanned from previous picklist** (its `SHORT` + `MISSING` parts), and **Audit History → Picklists** lists every picklist with its counts and a per-part view (Not scanned / All issues / All) with CSV export. A green banner appears when every part on the active picklist is staged.
   - **Carry-over:** when the next picklist is uploaded, the remaining qty (`required - staged`) of every `SHORT` / `MISSING` part on the last closed, not-yet-carried picklist is added to the new picklist (`picklist_lines.carry_qty`, `carry_from`; the old picklist gets `carried_to`). If the part is also on the new picklist, `required_qty = new + carry`. Staged qty clears the carry-over first (`carry_cleared`, `carry_remaining`). The Dashboard shows a red **Carry-over from previous picklist** panel listing only parts still to scan, which turns green when all are cleared; rows are tagged **Carry-over** in the picklist table and in Audit History → Picklists (filter chip **Carry-over**). Unfinished carry-over is carried again to the following picklist.

---

## 4. SQLite Database Schema (`ather_dock.db`)

- `part_master`: `part_number TEXT PRIMARY KEY`, `description TEXT NOT NULL`, `default_pack_qty INTEGER`, `is_active INTEGER`, `updated_at TEXT`
- `dock_sessions`: `session_id TEXT PRIMARY KEY`, `dock_number TEXT`, `status TEXT` (`STAGING`, `READY_FOR_LOADING`, `KEPT`, `COMPLETED`, `VOIDED`), `billing_doc_number TEXT`, `sto_number TEXT`, `obd_number TEXT`, `truck_number TEXT`, `created_at TEXT`, `locked_at TEXT`, `completed_at TEXT`, `lock_note TEXT` (picklist mismatch reason)
- `picklists`: `picklist_id TEXT PRIMARY KEY`, `file_name TEXT`, `status TEXT` (`ACTIVE` / `CLOSED`), `uploaded_at TEXT`, `closed_at TEXT`, `final_result TEXT` (JSON snapshot saved on close), `carried_to TEXT` (picklist its missed parts were carried into)
- `picklist_lines`: `picklist_id`, `part_number`, `part_name`, `required_qty INTEGER`, `pss_qty`, `pss_type`, `priority`, `line_order`, `carry_qty INTEGER` (qty carried from previous picklist), `carry_from TEXT` (PK `picklist_id, part_number`)
- `scan_lines`: `scan_id TEXT PRIMARY KEY`, `session_id TEXT`, `part_number TEXT`, `quantity INTEGER`, `entry_method TEXT`, `scanned_at TEXT`

---

## 5. API Endpoints (`server.py` on Port `8080`)

- `GET /api/v1/docks/overview` — Status of all designated docks (`40–48`, excl. `43`)
- `POST /api/v1/docks/<dock>/session` — Open or resume active `STAGING` session
- `GET /api/v1/docks/<dock>/active` — Fetch active session, raw scan lines, and consolidated totals
- `POST /api/v1/sessions/<id>/scans` — Add a scanned/selected part line (`STAGING` only)
- `DELETE /api/v1/sessions/<id>/scans/<scan_id>` — Remove a mistaken scan line (`STAGING` only)
- `PATCH /api/v1/sessions/<id>/lock` — Lock session (`STAGING` -> `READY_FOR_LOADING`)
- `PATCH /api/v1/sessions/<id>/metadata` — Update `billingDocNumber`, `stoNumber`, `obdNumber`, `truckNumber` (`READY_FOR_LOADING` / `KEPT` only)
- `POST /api/v1/sessions/<id>/finalize` — `COMPLETE`, `KEEP`, or `VOID` a session at Loading Gate
- `GET /api/v1/parts/search?q=<query>` — Search active `part_master`
- `POST /api/v1/parts/import` — Bulk `MERGE` or `REPLACE` import into `part_master`
- `GET /api/v1/history` — Last 100 `COMPLETED` / `VOIDED` sessions (legacy; UI now uses `/audit/sessions`)
- `GET /api/v1/dashboard` — Per-dock tiles (status, lines, parts, units, opened/locked/last scan) + today's counts
- `GET /api/v1/audit/sessions?dock=&from=&to=&status=&q=&page=&pageSize=` — Paged session history (all statuses). `from`/`to` are `YYYY-MM-DD` on session start date (IST); `q` searches Billing/STO/OBD/Truck/part
- `GET /api/v1/audit/export?<same filters>` — CSV of every scan line for the filtered sessions
- `GET /api/v1/picklist` — Active picklist vs staged comparison (summary, lines, per-dock flags)
- `POST /api/v1/picklist/upload` — `{fileName, lines:[{part_number, part_name, required_qty, ...}]}`; replaces the active picklist
- `POST /api/v1/picklist/close` — Close the active picklist (saves its final result)
- `GET /api/v1/picklists` — All picklists (newest first) with summary counts
- `GET /api/v1/picklists/<id>` — One picklist's comparison (live if active, saved result if closed)
- `PATCH /api/v1/sessions/<id>/lock` body `{mismatchReason}` — `409` + `picklistIssues` if the dock mismatches and no reason is given
- `GET /api/v1/sessions/<id>` — One session with all raw scan lines and consolidated totals
- `GET /api/v1/analytics/scans` — Barcode vs. manual entry metrics and per-part breakdown

---

## 6. Build & Deployment Workflow

### 6.1 Build & Push (Mac Terminal)

```bash
cd ~/Desktop/ather-dock-scanner/frontend && npm run build
cd ~/Desktop/ather-dock-scanner
rm -rf python-release/public && mkdir -p python-release/public
cp -R frontend/dist/* python-release/public/
git add -f frontend/src/App.tsx python-release CLAUDE.md
git commit -m "chore: update build"
git push origin main
```

### 6.2 Deploy on Windows Server (`192.168.225.52` PowerShell — preserves `ather_dock.db`)

```powershell
$appDir = "$HOME\ather-dock"
Copy-Item "$appDir\ather_dock.db" "$appDir\ather_dock_backup_$(Get-Date -Format 'yyyyMMdd_HHmmss').db" -Force
Stop-ScheduledTask -TaskName "AtherDockServer" -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like "*ather-dock\server.py*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Invoke-WebRequest -Uri "https://github.com/luluboi-stack/Warehouse-Loading-Application/archive/refs/heads/main.zip" -OutFile "$env:TEMP\ather-repo.zip"
Expand-Archive -Path "$env:TEMP\ather-repo.zip" -DestinationPath "$env:TEMP\ather-extract" -Force
Remove-Item -Path "$appDir\public" -Recurse -Force -ErrorAction SilentlyContinue
Copy-Item -Path "$env:TEMP\ather-extract\Warehouse-Loading-Application-main\python-release\*" -Destination $appDir -Recurse -Force
Remove-Item -Path "$env:TEMP\ather-repo.zip", "$env:TEMP\ather-extract" -Recurse -Force
Start-ScheduledTask -TaskName "AtherDockServer"
```
