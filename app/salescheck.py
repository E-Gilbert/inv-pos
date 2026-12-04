"""Sales check: sales recorded on another POS (Oracle MICROS) against the stock records.

Three figures per tracked stock item and day:

    physical use      opening + additions (+ adjustments) - closing        from the stock records
    manager's figure  "system sales" typed on the manager's sheet          day_stock.sold
    calculated        MICROS quantity sold x what each item takes          pos_sales x pos_recipe_lines

Quantities the manager's notes account for (barista sodas, waste, compensation, exchanges) and any
recorded waste come off physical use. Stock that disappears between one day's closing and the next
day's opening is added back, because it left the store without being counted as use on either day.
The result is "left for sales", the figure the other two are compared with.

MICROS items are kept apart from the INV-POS menu: they are matched by MICROS object number and
menu level, so the report can be imported exactly as printed.

Report reader: "Subtotal By Family Group" (MI_S002) exported as Excel, CSV, PDF or text, or pasted
as text. One report per business day ("Period From" = "To").
"""
import csv
import hashlib
import io
import json
import re
from collections import defaultdict
from datetime import date, datetime, timedelta
from statistics import median

from .importer import ImportErrors

LEVELS = {"regular": None, "reg": "Reg", "dbl/lrg": "Dbl/Lrg", "dbllrg": "Dbl/Lrg", "dbl": "Dbl/Lrg",
          "large": "Large", "lrg": "Large", "small": "Small", "sml": "Small", "med": "Medium", "medium": "Medium"}
NUMBER_RE = re.compile(r"^\d{5,9}$")
PERIOD_RE = re.compile(r"Period\s*From\s*:?\s*(\d{1,2}/\d{1,2}/\d{2,4})\s*To\s*:?\s*(\d{1,2}/\d{1,2}/\d{2,4})", re.I)
UNITS = {"kg": ("g", 1000), "g": ("g", 1), "l": ("ml", 1000), "ml": ("ml", 1), "pcs": ("pcs", 1),
         "pc": ("pcs", 1), "piece": ("pcs", 1), "pieces": ("pcs", 1), "bottle": ("pcs", 1), "bottles": ("pcs", 1)}
STATUSES = ("recipe", "none", "review", "new")
EPS = 1e-9


# ---------------------------------------------------------------- report reader

def _num(tok):
    """'2,033.91' -> 2033.91; '3' -> 3.0; anything else -> None."""
    if tok is None:
        return None
    if isinstance(tok, (int, float)):
        return float(tok)
    t = str(tok).strip().replace(",", "")
    if not t or t.endswith("%"):
        return None
    try:
        return float(t)
    except ValueError:
        return None


def _is_int_token(tok):
    t = str(tok).strip().replace(",", "")
    return bool(re.fullmatch(r"-?\d+", t))


def _date(s):
    m, d, y = (int(x) for x in s.split("/"))
    if y < 100:
        y += 2000
    return date(y, m, d).isoformat()


def item_code(number, name, level):
    base = number if number else re.sub(r"\s+", " ", name.strip()).lower()
    return f"{base}/{level}" if level else base


def display_name(name, level):
    return f"{name} ({level})" if level else name


def _rows_from_file(data: bytes, filename: str):
    """Return (rows as lists of cell strings, plain text of the whole report)."""
    f = (filename or "").lower()
    if f.endswith((".xlsx", ".xlsm")) or data[:2] == b"PK":
        from openpyxl import load_workbook
        wb = load_workbook(io.BytesIO(data), read_only=True, data_only=True)
        rows = []
        for ws in wb.worksheets:
            for r in ws.iter_rows(values_only=True):
                cells = ["" if v is None else (str(v) if not isinstance(v, float) else repr(v)) for v in r]
                if any(c.strip() for c in cells):
                    rows.append(cells)
        return rows, "\n".join(" ".join(c for c in r if c.strip()) for r in rows)
    if f.endswith(".pdf") or data[:4] == b"%PDF":
        try:
            from pypdf import PdfReader
        except ImportError as e:  # pragma: no cover - dependency is in requirements.txt
            raise ValueError("PDF reports can't be read on this server. Export the report as Excel or CSV.") from e
        text = "\n".join((p.extract_text() or "") for p in PdfReader(io.BytesIO(data)).pages)
        return [line.split() for line in text.splitlines() if line.strip()], text
    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError:
        text = data.decode("latin-1")
    if f.endswith(".csv") or re.search(r"(^|,)\s*\"?sales qty\"?\s*(,|$)", text[:5000], re.I | re.M):
        rows = [r for r in csv.reader(io.StringIO(text)) if any(c.strip() for c in r)]
        return rows, "\n".join(" ".join(c for c in r if c.strip()) for r in rows)
    if "\t" in text:
        rows = [line.split("\t") for line in text.splitlines() if line.strip()]
        return rows, text
    return [line.split() for line in text.splitlines() if line.strip()], text


def _header_map(row):
    keys = [re.sub(r"\s+", " ", str(c or "")).strip().lower() for c in row]
    if "sales qty" not in keys or not any(k.startswith("menu item") for k in keys):
        return None
    m = {}
    for i, k in enumerate(keys):
        if k.startswith("menu item"):
            m.setdefault("item", i)
        elif k == "mlvl":
            m["level"] = i
        elif k == "price":
            m["price"] = i
        elif k == "sales qty":
            m["qty"] = i
        elif k == "rtn qty":
            m["rtn"] = i
        elif k == "gross sales":
            m["gross"] = i
    return m


def _split_item(text):
    """'1001001 Full Breakfast' -> ('1001001', 'Full Breakfast')."""
    parts = str(text or "").strip().split(None, 1)
    if parts and NUMBER_RE.match(parts[0]):
        return parts[0], (parts[1].strip() if len(parts) > 1 else "")
    return None, str(text or "").strip()


def _parse_text_line(tokens):
    """One printed report line -> dict or None. Layout after the menu level:
    [price] sales-qty %ttl rtn-qty %ttl gross %ttl item-disc %ttl net %ttl"""
    for i, t in enumerate(tokens):
        lvl = t.lower().replace(" ", "")
        if lvl not in LEVELS:
            continue
        rest = tokens[i + 1:]
        if not rest or _num(rest[0]) is None:
            continue
        head = tokens[:i]
        number = head[0] if head and NUMBER_RE.match(head[0]) else None
        name = " ".join(head[1:] if number else head).strip()
        if "." in rest[0] and len(rest) > 1 and _is_int_token(rest[1]):
            price, qty, after = _num(rest[0]), _num(rest[1]), rest[2:]
        elif _is_int_token(rest[0]):
            price, qty, after = None, _num(rest[0]), rest[1:]
        else:
            return None
        plain = [_num(a) for a in after if _num(a) is not None]
        rtn = plain[0] if plain else None
        gross = plain[1] if len(plain) > 1 else None
        return {"number": number, "name": name, "level": LEVELS[lvl], "price": price, "qty": qty, "rtn": rtn, "gross": gross}
    return None


def parse_report(data: bytes, filename: str = ""):
    """Read a MICROS 'Subtotal By Family Group' report. Returns
    {period_from, period_to, items: [...], issues: [...], sha256}. Never touches the database."""
    rows, text = _rows_from_file(data, filename)
    m = PERIOD_RE.search(re.sub(r"\s+", " ", text))
    period = (_date(m.group(1)), _date(m.group(2))) if m else (None, None)
    issues = []
    lines = []          # parsed item lines in report order
    families = []       # (index of first line not yet assigned, family name)
    pending_from = 0

    header = None
    prev = None
    for cells in rows:
        h = _header_map(cells)
        if h:
            header = h
            continue
        joined = " ".join(str(c).strip() for c in cells if str(c).strip())
        low = joined.lower()
        if low.startswith("grand total"):
            break
        tm = re.match(r"^total\s+(.+?)(?:\s+[\d,.]+.*)?$", joined, re.I)
        if tm and not re.match(r"^total net sales", low):
            fam = tm.group(1).strip()
            for ln in lines[pending_from:]:
                ln["family"] = fam
            pending_from = len(lines)
            continue
        rec = None
        if header and "qty" in header:
            def cell(key):
                i = header.get(key)
                return cells[i] if i is not None and i < len(cells) else ""
            lvl_raw = str(cell("level")).strip().lower().replace(" ", "")
            qty = _num(cell("qty"))
            if qty is not None and (lvl_raw in LEVELS or not lvl_raw):
                number, name = _split_item(cell("item"))
                if not number:
                    for c in cells[:header.get("item", 0)]:
                        if NUMBER_RE.match(str(c).strip()):
                            number = str(c).strip()
                rec = {"number": number, "name": name, "level": LEVELS.get(lvl_raw), "price": _num(cell("price")),
                       "qty": qty, "rtn": _num(cell("rtn")), "gross": _num(cell("gross"))}
        if rec is None:
            rec = _parse_text_line(joined.split())
        if rec is None:
            continue
        if not rec["name"] and not rec["number"]:
            if not prev:
                continue
            rec["number"], rec["name"] = prev["number"], prev["name"]   # another menu level of the item above
        prev = rec
        lines.append(rec)

    merged = {}
    for ln in lines:
        code = item_code(ln["number"], ln["name"], ln["level"])
        if code in merged:
            merged[code]["qty"] += ln["qty"] or 0
            merged[code]["gross"] = (merged[code]["gross"] or 0) + (ln["gross"] or 0)
            continue
        merged[code] = {"code": code, "number": ln["number"], "name": ln["name"], "level": ln["level"],
                        "display": display_name(ln["name"], ln["level"]), "family": ln.get("family"),
                        "price": ln["price"], "qty": ln["qty"] or 0, "gross": ln["gross"], "rtn": ln["rtn"]}
    items = [it for it in merged.values() if it["qty"]]

    # Quantity check: quantity x price against gross sales, using the report's own tax ratio.
    ratios = [it["price"] * it["qty"] / it["gross"] for it in items if it["price"] and it["gross"] and it["qty"]]
    ratio = median(ratios) if ratios else None
    for it in items:
        it["checked"] = None
        if ratio and it["price"] and it["gross"]:
            expect = it["price"] * it["qty"] / ratio
            it["checked"] = abs(expect - it["gross"]) <= max(1.0, it["gross"] * 0.005)
            if not it["checked"]:
                issues.append({"level": "warning", "item": it["display"],
                               "message": f"Quantity {it['qty']:g} at {it['price']:g} doesn't match gross sales {it['gross']:,.2f}."})
        if it.get("rtn"):
            issues.append({"level": "info", "item": it["display"], "message": f"{it['rtn']:g} returned on the report."})
    if not items:
        issues.append({"level": "error", "item": None,
                       "message": "No menu items were found. Export the 'Subtotal By Family Group' report as Excel or CSV and try again."})
    if not period[0]:
        issues.append({"level": "info", "item": None, "message": "The report period wasn't found; choose the business date."})
    return {"period_from": period[0], "period_to": period[1], "items": items, "issues": issues,
            "tax_ratio": round(ratio, 4) if ratio else None,
            "total_qty": sum(it["qty"] for it in items), "sha256": hashlib.sha256(data).hexdigest()}


# ---------------------------------------------------------------- MICROS items and their recipes

def _find_item(c, code, number, name, level):
    row = c.execute("SELECT * FROM pos_items WHERE code = ?", (code,)).fetchone()
    if row or not number:
        return row
    # A recipe file may name an item without its MICROS number; the report then supplies it.
    row = c.execute("SELECT * FROM pos_items WHERE code = ?", (item_code(None, name, level),)).fetchone()
    if row:
        c.execute("UPDATE pos_items SET code = ?, number = ? WHERE id = ?", (code, number, row["id"]))
        row = c.execute("SELECT * FROM pos_items WHERE id = ?", (row["id"],)).fetchone()
    return row


def _ensure_item(c, it, seen_on=None):
    row = _find_item(c, it["code"], it.get("number"), it["name"], it.get("level"))
    if row:
        last = row["last_seen"]
        if seen_on and (not last or last < seen_on):
            last = seen_on
        c.execute("UPDATE pos_items SET name = ?, family = COALESCE(?, family), price = COALESCE(?, price), last_seen = ? WHERE id = ?",
                  (it["name"], it.get("family"), it.get("price"), last, row["id"]))
        return row["id"], False
    iid = c.execute("""INSERT INTO pos_items(code, number, name, level, family, price, status, first_seen, last_seen)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (it["code"], it.get("number"), it["name"], it.get("level"), it.get("family"), it.get("price"),
                     it.get("status") or "new", seen_on, seen_on)).lastrowid
    return iid, True


def _ingredients_by_name(c):
    return {r["name"].strip().lower(): r for r in c.execute("SELECT id, name, unit FROM ingredients")}


def _table_from_file(data: bytes, filename: str):
    f = (filename or "").lower()
    if f.endswith((".xlsx", ".xlsm")) or data[:2] == b"PK":
        from openpyxl import load_workbook
        ws = load_workbook(io.BytesIO(data), read_only=True, data_only=True).worksheets[0]
        it = ws.iter_rows(values_only=True)
        head = [str(h or "").strip().lower() for h in next(it, [])]
        return [dict(zip(head, ["" if v is None else str(v).strip() for v in r])) for r in it]
    text = data.decode("utf-8-sig", errors="replace")
    return [{(k or "").strip().lower(): (v or "").strip() for k, v in r.items()} for r in csv.DictReader(io.StringIO(text))]


def import_recipes(c, data: bytes, filename, staff_id, commit=False):
    """Recipe file, one row per MICROS item and stock item:
        number, level, name, family, status, stock_item, qty, unit, note
    status: recipe (rows with stock_item, qty, unit) | none (takes no tracked stock) | review.
    Items in the file get exactly what the file says; other items are left alone. All-or-nothing."""
    from .db import audit
    rows = _table_from_file(data, filename)
    if not rows or "name" not in rows[0] or "status" not in rows[0]:
        raise ValueError("The recipe file needs the columns: number, level, name, status, stock_item, qty, unit.")
    ings = _ingredients_by_name(c)
    errors, plan = [], {}
    for n, r in enumerate(rows, start=2):
        name = r.get("name", "")
        if not name:
            continue
        number = r.get("number") or None
        if number and number.endswith(".0"):
            number = number[:-2]
        lvl_raw = (r.get("level") or "").strip().lower().replace(" ", "")
        if lvl_raw and lvl_raw not in LEVELS:
            errors.append(f"Row {n} ({name}): menu level '{r.get('level')}' isn't a MICROS level.")
            continue
        level = LEVELS.get(lvl_raw) if lvl_raw else None
        status = (r.get("status") or "").strip().lower()
        if status not in ("recipe", "none", "review"):
            errors.append(f"Row {n} ({name}): status must be recipe, none or review.")
            continue
        code = item_code(number, name, level)
        p = plan.setdefault(code, {"code": code, "number": number, "name": name, "level": level,
                                   "family": r.get("family") or None, "status": status, "lines": {},
                                   "note": r.get("note") or None})
        if p["status"] != status:
            errors.append(f"Row {n} ({name}): the item has two different statuses in the file.")
            continue
        if status != "recipe":
            continue
        stock = (r.get("stock_item") or "").strip()
        ing = ings.get(stock.lower())
        if not ing:
            errors.append(f"Row {n} ({name}): stock item '{stock}' doesn't exist. Import the stock records first.")
            continue
        qty = _num(r.get("qty"))
        unit = UNITS.get((r.get("unit") or "").strip().lower())
        if qty is None or qty <= 0:
            errors.append(f"Row {n} ({name}): quantity for {stock} must be more than 0.")
            continue
        if not unit or unit[0] != ing["unit"]:
            errors.append(f"Row {n} ({name}): {stock} is kept in {ing['unit']}; unit '{r.get('unit')}' doesn't fit.")
            continue
        if ing["id"] in p["lines"]:
            errors.append(f"Row {n} ({name}): {stock} is listed twice for this item.")
            continue
        p["lines"][ing["id"]] = round(qty * unit[1], 6)
    for p in plan.values():
        if p["status"] == "recipe" and not p["lines"]:
            errors.append(f"{p['name']}: status is recipe but no stock items are given.")
    if errors:
        raise ImportErrors(errors)
    summary = {"items": len(plan), "recipe": sum(1 for p in plan.values() if p["status"] == "recipe"),
               "none": sum(1 for p in plan.values() if p["status"] == "none"),
               "review": sum(1 for p in plan.values() if p["status"] == "review"),
               "lines": sum(len(p["lines"]) for p in plan.values()), "created": 0, "changed": []}
    if not commit:
        return {"commit": False, **summary}
    for p in plan.values():
        iid, created = _ensure_item(c, p)
        summary["created"] += created
        old = {r["ingredient_id"]: r["qty"] for r in c.execute(
            "SELECT ingredient_id, qty FROM pos_recipe_lines WHERE pos_item_id = ?", (iid,))}
        old_status = c.execute("SELECT status FROM pos_items WHERE id = ?", (iid,)).fetchone()["status"]
        c.execute("DELETE FROM pos_recipe_lines WHERE pos_item_id = ?", (iid,))
        for ing_id, q in p["lines"].items():
            c.execute("INSERT INTO pos_recipe_lines(pos_item_id, ingredient_id, qty) VALUES (?, ?, ?)", (iid, ing_id, q))
        c.execute("UPDATE pos_items SET status = ?, note = COALESCE(?, note), family = COALESCE(family, ?) WHERE id = ?",
                  (p["status"], p["note"], p["family"], iid))
        if not created and (old != p["lines"] or old_status != p["status"]):
            summary["changed"].append(display_name(p["name"], p["level"]))
    audit(c, staff_id, "pos.recipes_import", "pos_items", None, summary | {"filename": filename})
    return {"commit": True, **summary}


def export_recipes(c):
    out = io.StringIO()
    w = csv.writer(out)
    w.writerow(["number", "level", "name", "family", "status", "stock_item", "qty", "unit", "note"])
    for it in c.execute("SELECT * FROM pos_items ORDER BY family, name, level"):
        lines = c.execute("""SELECT i.name, i.unit, l.qty FROM pos_recipe_lines l JOIN ingredients i ON i.id = l.ingredient_id
                             WHERE l.pos_item_id = ? ORDER BY i.name""", (it["id"],)).fetchall()
        base = [it["number"] or "", it["level"] or "", it["name"], it["family"] or ""]
        if not lines:
            w.writerow(base + [it["status"] if it["status"] != "new" else "review", "", "", "", it["note"] or ""])
        for ln in lines:
            unit, scale = {"g": ("kg", 1000), "ml": ("L", 1000)}.get(ln["unit"], ("pcs", 1))
            w.writerow(base + ["recipe", ln["name"], f"{ln['qty'] / scale:g}", unit, it["note"] or ""])
    return out.getvalue()


def list_items(c, days=30):
    since = (date.today() - timedelta(days=days)).isoformat()
    sold = {r["pos_item_id"]: r["q"] for r in c.execute(
        "SELECT pos_item_id, SUM(qty) AS q FROM pos_sales WHERE business_date >= ? GROUP BY pos_item_id", (since,))}
    lines = defaultdict(list)
    for r in c.execute("""SELECT l.pos_item_id, l.ingredient_id, l.qty, i.name, i.unit FROM pos_recipe_lines l
                          JOIN ingredients i ON i.id = l.ingredient_id ORDER BY i.name"""):
        lines[r["pos_item_id"]].append({"ingredient_id": r["ingredient_id"], "name": r["name"], "unit": r["unit"], "qty": r["qty"]})
    return [{"id": it["id"], "code": it["code"], "number": it["number"], "name": it["name"], "level": it["level"],
             "display": display_name(it["name"], it["level"]), "family": it["family"], "price": it["price"],
             "status": it["status"], "note": it["note"], "last_seen": it["last_seen"],
             "sold_recent": sold.get(it["id"], 0), "lines": lines.get(it["id"], [])}
            for it in c.execute("SELECT * FROM pos_items ORDER BY COALESCE(family, 'zzz'), name, level")]


def update_item(c, item_id, status, lines, reason, staff_id):
    from .db import audit
    it = c.execute("SELECT * FROM pos_items WHERE id = ?", (item_id,)).fetchone()
    if not it:
        raise ValueError("That item no longer exists.")
    if status not in STATUSES[:3]:
        raise ValueError("Status must be recipe, none or review.")
    clean = {}
    if status == "recipe":
        for ln in lines:
            ing = c.execute("SELECT id, name FROM ingredients WHERE id = ?", (ln["ingredient_id"],)).fetchone()
            if not ing:
                raise ValueError("A stock item in this recipe no longer exists.")
            if not ln["qty"] or ln["qty"] <= 0:
                raise ValueError(f"Quantity for {ing['name']} must be more than 0.")
            if ing["id"] in clean:
                raise ValueError(f"{ing['name']} is listed twice.")
            clean[ing["id"]] = round(float(ln["qty"]), 6)
        if not clean:
            raise ValueError("Add at least one stock item, or choose 'Takes no tracked stock'.")
    old = {r["ingredient_id"]: r["qty"] for r in c.execute(
        "SELECT ingredient_id, qty FROM pos_recipe_lines WHERE pos_item_id = ?", (item_id,))}
    c.execute("DELETE FROM pos_recipe_lines WHERE pos_item_id = ?", (item_id,))
    for ing_id, q in clean.items():
        c.execute("INSERT INTO pos_recipe_lines(pos_item_id, ingredient_id, qty) VALUES (?, ?, ?)", (item_id, ing_id, q))
    c.execute("UPDATE pos_items SET status = ? WHERE id = ?", (status, item_id))
    ings = {r["id"]: r for r in c.execute("SELECT id, name, unit FROM ingredients")}

    def shown(lines_):
        out = {}
        for k, v in lines_.items():
            ing = ings.get(k)
            unit, scale = {"g": ("kg", 1000), "ml": ("L", 1000)}.get(ing["unit"] if ing else "pcs", ("pcs", 1))
            out[ing["name"] if ing else str(k)] = f"{v / scale:g} {unit}"
        return out
    audit(c, staff_id, "pos.recipe", "pos_items", item_id,
          {"item": display_name(it["name"], it["level"]), "reason": reason,
           "old_status": it["status"], "new_status": status, "old": shown(old), "new": shown(clean)})


def mark_new(c, status, staff_id):
    from .db import audit
    if status not in ("none", "review"):
        raise ValueError("Choose 'none' or 'review'.")
    n = c.execute("SELECT COUNT(*) FROM pos_items WHERE status = 'new'").fetchone()[0]
    c.execute("UPDATE pos_items SET status = ? WHERE status = 'new'", (status,))
    audit(c, staff_id, "pos.mark_new", "pos_items", None, {"status": status, "items": n})
    return n


def recipe_log(c, limit=200):
    out = []
    for r in c.execute("""SELECT a.at, a.action, a.details, s.name AS staff FROM audit_log a LEFT JOIN staff s ON s.id = a.staff_id
                          WHERE a.action IN ('pos.recipe', 'pos.recipes_import', 'pos.mark_new')
                          ORDER BY a.id DESC LIMIT ?""", (limit,)):
        try:
            d = json.loads(r["details"] or "{}")
        except ValueError:
            d = {}
        out.append({"at": r["at"], "action": r["action"], "staff": r["staff"], "details": d})
    return out


# ---------------------------------------------------------------- daily sales import

def _report_ranges(c):
    """Saved MICROS reports as (batch_id, first_date, last_date). A report for several days is stored
    under its first date; its last date is kept in the import batch summary."""
    out = {}
    for r in c.execute("""SELECT s.batch_id, MIN(s.business_date) AS d, MAX(b.summary) AS summary
                          FROM pos_sales s LEFT JOIN import_batches b ON b.id = s.batch_id
                          GROUP BY s.batch_id, s.business_date"""):
        try:
            to = json.loads(r["summary"] or "{}").get("covers_to")
        except ValueError:
            to = None
        key = (r["batch_id"], r["d"])
        out[key] = (r["batch_id"], r["d"], to or r["d"])
    return list(out.values())


def import_sales(c, parsed, business_date, staff_id, filename=None, commit=False):
    """Save a MICROS report. Normally one business day; a report for several days is accepted only
    when the stock records hold one sheet for exactly those days (e.g. '1st-2nd'). Any saved report
    that overlaps the new one's days is replaced, so daily reprints can replace a combined report."""
    from .db import audit, now
    errors = [i["message"] for i in parsed["issues"] if i["level"] == "error"]
    pf, pt = parsed["period_from"], parsed["period_to"]
    covers_to = None
    if pf and pt and pf != pt:
        block = c.execute("SELECT 1 FROM days WHERE business_date = ? AND covers_to = ?", (pf, pt)).fetchone()
        if block:
            covers_to = pt
        else:
            errors.append(f"This report covers {pf} to {pt}. A report for more than one day is accepted only when the "
                          f"stock records have one sheet for exactly those days (import the records first). "
                          f"Otherwise print the report for each day.")
    day = business_date or pf
    if not day:
        errors.append("Choose the business date of this report.")
    elif pf and business_date and business_date != pf:
        errors.append(f"The report is for {pf}, not {business_date}.")
    if errors:
        raise ImportErrors(errors)
    try:
        datetime.strptime(day, "%Y-%m-%d")
    except ValueError as e:
        raise ValueError("Business date must look like 2026-11-30.") from e
    last = covers_to or day

    known = {}
    for it in parsed["items"]:
        row = c.execute("SELECT id, status FROM pos_items WHERE code = ?", (it["code"],)).fetchone()
        if not row and it.get("number"):
            row = c.execute("SELECT id, status FROM pos_items WHERE code = ?", (item_code(None, it["name"], it["level"]),)).fetchone()
        known[it["code"]] = row
    overlap = [r for r in _report_ranges(c) if r[1] <= last and r[2] >= day]
    dup = c.execute("SELECT created_at FROM import_batches WHERE kind = 'pos_sales' AND sha256 = ?", (parsed["sha256"],)).fetchone()
    preview = {"business_date": day, "covers_to": covers_to, "period_from": pf, "period_to": pt, "items": len(parsed["items"]),
               "total_qty": parsed["total_qty"], "tax_ratio": parsed["tax_ratio"],
               "checked": sum(1 for it in parsed["items"] if it.get("checked")),
               "unchecked": sum(1 for it in parsed["items"] if it.get("checked") is None),
               "mismatched": sum(1 for it in parsed["items"] if it.get("checked") is False),
               "new_items": [it["display"] for it in parsed["items"] if not known[it["code"]]],
               "review_items": [it["display"] for it in parsed["items"]
                                if known[it["code"]] and known[it["code"]]["status"] in ("new", "review")],
               "replaces": bool(overlap),
               "replaces_ranges": [{"from": r[1], "to": r[2]} for r in overlap],
               "already_imported": dup["created_at"] if dup else None,
               "issues": parsed["issues"],
               "lines": [{"display": it["display"], "family": it["family"], "price": it["price"], "qty": it["qty"],
                          "gross": it["gross"], "checked": it.get("checked")} for it in parsed["items"]]}
    if not commit:
        return {"commit": False, **preview}
    if dup:
        raise ValueError(f"This exact report was already imported ({dup['created_at']}). Nothing was changed.")
    summary = {"business_date": day, "covers_to": covers_to, "items": len(parsed["items"]), "total_qty": parsed["total_qty"],
               "new_items": 0, "replaced": bool(overlap)}
    batch = c.execute("INSERT INTO import_batches(kind, filename, sha256, staff_id, created_at, summary) VALUES ('pos_sales', ?, ?, ?, ?, ?)",
                      (filename, parsed["sha256"], staff_id, now(), json.dumps(summary))).lastrowid
    for bid, d0, _ in overlap:
        if bid is None:
            c.execute("DELETE FROM pos_sales WHERE batch_id IS NULL AND business_date = ?", (d0,))
        else:
            c.execute("DELETE FROM pos_sales WHERE batch_id = ?", (bid,))
    c.execute("DELETE FROM pos_sales WHERE business_date BETWEEN ? AND ?", (day, last))
    created = 0
    for it in parsed["items"]:
        iid, new = _ensure_item(c, it, last)
        created += new
        c.execute("""INSERT INTO pos_sales(business_date, pos_item_id, qty, gross, batch_id) VALUES (?, ?, ?, ?, ?)
                     ON CONFLICT(business_date, pos_item_id) DO UPDATE SET qty = pos_sales.qty + excluded.qty""",
                  (day, iid, it["qty"], it["gross"], batch))
    summary["new_items"] = created
    c.execute("UPDATE import_batches SET summary = ? WHERE id = ?", (json.dumps(summary), batch))
    audit(c, staff_id, "pos.sales_import", "import_batch", batch, summary | {"filename": filename})
    return {"commit": True, **summary}


def sales_days(c, limit=60):
    ranges = {(r[1]): r[2] for r in _report_ranges(c)}
    rows = [dict(r) for r in c.execute(
        """SELECT s.business_date, COUNT(*) AS items, SUM(s.qty) AS qty, MAX(b.created_at) AS imported_at
           FROM pos_sales s LEFT JOIN import_batches b ON b.id = s.batch_id
           GROUP BY s.business_date ORDER BY s.business_date DESC LIMIT ?""", (limit,))]
    for r in rows:
        to = ranges.get(r["business_date"])
        r["covers_to"] = to if to and to != r["business_date"] else None
    return rows


def delete_sales(c, business_date, staff_id):
    from .db import audit
    n = c.execute("SELECT COUNT(*) FROM pos_sales WHERE business_date = ?", (business_date,)).fetchone()[0]
    if not n:
        raise ValueError("There are no sales for that date.")
    c.execute("DELETE FROM pos_sales WHERE business_date = ?", (business_date,))
    audit(c, staff_id, "pos.sales_delete", "pos_sales", None, {"business_date": business_date, "items": n})
    return n


# ---------------------------------------------------------------- the three-way check

def _dates(d0, d1):
    a, b = date.fromisoformat(d0), date.fromisoformat(d1 or d0)
    return [(a + timedelta(days=i)).isoformat() for i in range((b - a).days + 1)]


def _one_unit(unit):
    """Smallest gap worth reporting: one piece, or 100 g / 100 ml."""
    return 100.0 if unit in ("g", "ml") else 1.0


def _status(left, manager, calc, tol):
    if calc is None:
        return "no_sales"
    cg, mg = calc - left, (manager - left) if manager is not None else None
    if abs(cg) <= tol:
        return "agree" if mg is not None and abs(mg) <= tol else "calc_matches"
    if manager is not None and abs(calc - manager) <= tol:
        return "same_as_manager_below" if cg < 0 else "same_as_manager_above"
    return "calc_above" if cg > 0 else "calc_below"


STATUS_TEXT = {
    "agree": "All three agree",
    "calc_matches": "Calculated matches physical use; manager's figure differs",
    "same_as_manager_below": "Calculated equals the manager's figure; both below physical use",
    "same_as_manager_above": "Calculated equals the manager's figure; both above physical use",
    "calc_above": "Calculated above physical use",
    "calc_below": "Calculated below physical use",
    "no_sales": "No MICROS report for this day",
}


def sales_check(c, date_from, date_to):
    """Per tracked item and day, and totals over the days that have both records and a MICROS report."""
    from .db import get_setting, setting_float
    pct = setting_float(c, "sales_check_tolerance_pct") / 100.0
    words = [w.strip().lower() for w in (get_setting(c, "sales_check_note_words") or "").split(",") if w.strip()]

    tracked = {r["id"]: dict(r) for r in c.execute(
        """SELECT DISTINCT i.id, i.name, i.unit FROM ingredients i JOIN pos_recipe_lines l ON l.ingredient_id = i.id
           ORDER BY i.name""")}
    recipe = defaultdict(dict)
    for r in c.execute("SELECT pos_item_id, ingredient_id, qty FROM pos_recipe_lines"):
        recipe[r["pos_item_id"]][r["ingredient_id"]] = r["qty"]

    days = c.execute("""SELECT id, business_date, covers_to, status, source FROM days
                        WHERE COALESCE(covers_to, business_date) >= ? AND business_date <= ?
                        ORDER BY business_date""", (date_from, date_to)).fetchall()
    sale_dates = set()
    for _, d0, d1 in _report_ranges(c):
        if d1 >= date_from and d0 <= date_to:
            sale_dates.update(x for x in _dates(d0, d1) if date_from <= x <= date_to)

    # Previous counted closing per item, for stock missing overnight.
    prev_close = {}
    if days:
        first = days[0]["business_date"]
        for r in c.execute("""SELECT ds.ingredient_id, ds.counted FROM day_stock ds JOIN days d ON d.id = ds.day_id
                              WHERE d.business_date = (SELECT MAX(business_date) FROM days WHERE business_date < ? AND status = 'closed')""",
                           (first,)):
            if r["counted"] is not None:
                prev_close[r["ingredient_id"]] = r["counted"]

    out_days, totals = [], {i: defaultdict(float) for i in tracked}
    history = {i: [] for i in tracked}
    covered = set()
    for d in days:
        span = _dates(d["business_date"], d["covers_to"])
        covered.update(span)
        has_pos = all(x in sale_dates for x in span)
        calc = defaultdict(float)
        if has_pos:
            for r in c.execute("SELECT pos_item_id, qty FROM pos_sales WHERE business_date BETWEEN ? AND ?", (span[0], span[-1])):
                for ing_id, q in recipe.get(r["pos_item_id"], {}).items():
                    calc[ing_id] += r["qty"] * q
        stock = {r["ingredient_id"]: r for r in c.execute("SELECT * FROM day_stock WHERE day_id = ?", (d["id"],))}
        has_records = d["status"] == "closed" and any(stock.get(i) and stock[i]["counted"] is not None for i in tracked)
        rows = []
        for ing_id, ing in tracked.items():
            s = stock.get(ing_id)
            if not s or s["counted"] is None:
                continue
            physical = (s["opening"] or 0) + (s["delivered"] or 0) + (s["adjusted"] or 0) - s["counted"]
            wasted = s["wasted"] or 0
            reason = (s["reason"] or "").lower()
            noted = 0.0
            if words and any(w in reason for w in words) and (s["variance"] or 0) < -EPS:
                noted = -s["variance"]
            carry = 0.0
            if ing_id in prev_close and prev_close[ing_id] - (s["opening"] or 0) > EPS:
                carry = prev_close[ing_id] - (s["opening"] or 0)
            prev_close[ing_id] = s["counted"]
            left = physical - wasted - noted + carry
            manager = s["sold"]
            cval = round(calc.get(ing_id, 0.0), 6) if has_pos else None
            tol = max(abs(left) * pct, _one_unit(ing["unit"]))
            st = _status(left, manager, cval, tol)
            row = {"ingredient_id": ing_id, "name": ing["name"], "unit": ing["unit"], "physical": round(physical, 6),
                   "wasted": wasted, "explained": round(noted, 6), "note": s["reason"], "carry_back": round(carry, 6),
                   "left": round(left, 6), "manager": manager, "calculated": cval,
                   "manager_gap": round(manager - left, 6) if manager is not None else None,
                   "calc_gap": round(cval - left, 6) if cval is not None else None,
                   "tolerance": round(tol, 6), "status": st, "status_text": STATUS_TEXT[st]}
            rows.append(row)
            if cval is not None:
                t = totals[ing_id]
                for k in ("physical", "wasted", "explained", "carry_back", "left"):
                    t[k] += row[k]
                t["manager"] += manager or 0
                t["calculated"] += cval
                t["days"] += 1
                t["within"] += abs(cval - left) <= tol
                history[ing_id].append(0 if abs(cval - left) <= tol else (1 if cval > left else -1))
        out_days.append({"date": d["business_date"], "covers_to": d["covers_to"], "source": d["source"],
                         "has_records": has_records, "has_pos": has_pos, "complete": has_records and has_pos, "items": rows})

    total_rows = []
    for ing_id, ing in tracked.items():
        t = totals[ing_id]
        if not t["days"]:
            continue
        tol = max(abs(t["left"]) * pct, _one_unit(ing["unit"]))
        st = _status(t["left"], t["manager"], t["calculated"], tol)
        streak, run, last = None, 0, None
        for v in history[ing_id]:
            run = run + 1 if v != 0 and (run == 0 or v == last) else (1 if v != 0 else 0)
            last = v
            if run >= 3:
                streak = {"direction": "above" if v > 0 else "below", "days": run}
        total_rows.append({"ingredient_id": ing_id, "name": ing["name"], "unit": ing["unit"],
                           **{k: round(t[k], 6) for k in ("physical", "wasted", "explained", "carry_back", "left", "manager", "calculated")},
                           "manager_gap": round(t["manager"] - t["left"], 6), "calc_gap": round(t["calculated"] - t["left"], 6),
                           "calc_gap_pct": round((t["calculated"] - t["left"]) / t["left"] * 100, 1) if abs(t["left"]) > EPS else None,
                           "tolerance": round(tol, 6), "status": st, "status_text": STATUS_TEXT[st],
                           "days": int(t["days"]), "days_within": int(t["within"]), "streak": streak})

    unlinked = [dict(r) for r in c.execute(
        """SELECT p.id, p.name, p.level, p.status, p.family, SUM(s.qty) AS qty FROM pos_sales s JOIN pos_items p ON p.id = s.pos_item_id
           WHERE s.business_date BETWEEN ? AND ? AND p.status IN ('new', 'review')
           GROUP BY p.id, p.name, p.level, p.status, p.family ORDER BY SUM(s.qty) DESC""", (date_from, date_to))]
    for u in unlinked:
        u["display"] = display_name(u["name"], u["level"])
    return {"range": {"from": date_from, "to": date_to}, "tolerance_pct": pct * 100,
            "complete_days": sum(1 for d in out_days if d["complete"]),
            "days": out_days, "totals": total_rows, "to_review": unlinked,
            "sales_without_records": sorted(x for x in sale_dates if x not in covered)}
