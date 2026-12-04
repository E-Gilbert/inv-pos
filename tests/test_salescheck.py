"""Sales check: MICROS daily sales report x stock recipes against the manager's stock records."""
import io
import json

from openpyxl import Workbook

from app import salescheck
from conftest import login

REPORT = """JJ
Subtotal By Family Group
City Food Court - Oginga Odinga St
Period From : 11/30/2026 To : 11/30/2026
Menu Item MLVL Price Sales Qty % of Ttl Rtn Qty % of Ttl Gross Sales % of Ttl Item Disc % of Ttl Net Sales % of Ttl
1005019 Combo Dish Regular 1,500.00 4 10.00% 0 0.00% 5,084.75 10.00% 0.00 0.00% 5,084.75 10.00%
1011012 Chapati Regular 60.00 20 50.00% 0 0.00% 1,016.95 5.00% 0.00 0.00% 1,016.95 5.00%
Total Main Course 24 60.00% 0 0.00%
2013025 Tea pot Reg 200.00 3 7.00% 0 0.00% 508.47 1.00% 0.00 0.00% 508.47 1.00%
DblLrg 200.00 5 12.00% 0 0.00% 847.46 2.00% 0.00 0.00% 847.46 2.00%
1011040 regular chips Regular 250.00 9 21.00% 0 0.00% 1,906.78 4.00% 0.00 0.00% 1,906.78 4.00%
9002004 WHITE CHAPATI Regular 2 0.10% 0 0.00% 0.00 0.00% 0.00 0.00% 0.00 0.00%
Total Tea 19 40.00% 0 0.00%
Grand Total 43
"""

RECIPES = """number,level,name,family,status,stock_item,qty,unit,note
1005019,,Combo Dish,Main Course,recipe,goat,0.15,kg,
1005019,,Combo Dish,Main Course,recipe,chapati,1,pcs,
1011012,,Chapati,Snacks,recipe,chapati,1,pcs,
9002004,,WHITE CHAPATI,Condiments,recipe,chapati,1,pcs,
2013025,Reg,Tea pot,Tea,recipe,milk,0.4,L,
2013025,DblLrg,Tea pot,Tea,recipe,milk,0.4,L,
1011040,,regular chips,Snacks,none,,,,
"""


def stock_workbook():
    """Two days of the manager's sheet: 29th and 30th (closing 29th = opening 30th except chapati)."""
    wb = Workbook()
    wb.remove(wb.active)
    days = {
        "29th": [("goat", 5, 0, 4.4, 0.6, None), ("chapati", 10, 30, 12, 26, None), ("milk", 3, 0, 2, 1, None)],
        "30th": [("goat", 4.4, 2, 5.5, 0.6, None), ("chapati", 10, 30, 13, 22, "barista"), ("milk", 2, 2, 0.8, 3, None)],
        "Sheet1": [("goat", 5.5, 0, 5.5, 0, None)],
    }
    for name, rows in days.items():
        ws = wb.create_sheet(name)
        ws.append([None, None, "opening", "additions", "closing", "actual sales", "system sales", "variance", None])
        for i, (item, o, a, c, s, note) in enumerate(rows, start=2):
            ws.append([None, item, o, a or None, c, f"=C{i}+D{i}-E{i}", s, f"=G{i}-F{i}", note])
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def test_report_reader_handles_levels_families_and_checks_quantities():
    r = salescheck.parse_report(REPORT.encode(), "report.txt")
    assert (r["period_from"], r["period_to"]) == ("2026-11-30", "2026-11-30")
    items = {i["code"]: i for i in r["items"]}
    assert items["2013025/Reg"]["qty"] == 3 and items["2013025/Dbl/Lrg"]["qty"] == 5   # second level line has no name
    assert items["2013025/Dbl/Lrg"]["display"] == "Tea pot (Dbl/Lrg)"
    assert items["1005019"]["family"] == "Main Course" and items["2013025/Reg"]["family"] == "Tea"
    assert items["9002004"]["qty"] == 2 and items["9002004"]["price"] is None      # condiment: no price
    assert abs(r["tax_ratio"] - 1.18) < 0.001
    assert all(i["checked"] for i in r["items"] if i["price"])
    assert not [i for i in r["issues"] if i["level"] != "info"]


def test_report_reader_reads_excel_export():
    wb = Workbook()
    ws = wb.active
    ws.append(["Period From : 11/30/2026", None, "To : 11/30/2026"])
    ws.append(["Menu Item", "MLVL", "Price", "Sales Qty", "% of Ttl", "Rtn Qty", "% of Ttl", "Gross Sales"])
    ws.append(["1005019 Combo Dish", "Regular", 1500, 4, 0.1, 0, 0, 5084.75])
    ws.append(["2013025 Tea pot", "Reg", 200, 3, 0.07, 0, 0, 508.47])
    ws.append([None, "DblLrg", 200, 5, 0.12, 0, 0, 847.46])
    ws.append(["Total Tea", None, None, 12])
    buf = io.BytesIO()
    wb.save(buf)
    r = salescheck.parse_report(buf.getvalue(), "report.xlsx")
    assert {i["code"]: i["qty"] for i in r["items"]} == {"1005019": 4, "2013025/Reg": 3, "2013025/Dbl/Lrg": 5}
    assert r["period_from"] == "2026-11-30"


def _setup(cl):
    M = login(cl, "2222")
    r = cl.post("/api/import/stock-workbook?commit=true&year=2026&month=11&only_new=true", headers=M,
                files={"file": ("nov 2026 stock movement.xlsx", stock_workbook())},
                data={"mapping": json.dumps({"goat": {"unit": "kg"}, "chapati": {"unit": "pcs"}, "milk": {"unit": "L"}})})
    assert r.status_code == 200, r.text
    assert r.json()["days"] == 2   # the undated "Sheet1" is skipped, not read as the 1st
    r = cl.post("/api/pos-items/import?commit=true", headers=M, files={"file": ("recipes.csv", RECIPES.encode())})
    assert r.status_code == 200, r.text
    assert r.json()["recipe"] == 5 and r.json()["none"] == 1
    return M


def test_daily_import_and_three_way_check(cl):
    M = _setup(cl)
    prev = cl.post("/api/pos-sales/import", headers=M, data={"text": REPORT})
    assert prev.status_code == 200 and prev.json()["commit"] is False and prev.json()["new_items"] == []
    r = cl.post("/api/pos-sales/import?commit=true", headers=M, data={"text": REPORT})
    assert r.status_code == 200, r.text

    chk = cl.get("/api/sales-check?from=2026-11-29&to=2026-11-30", headers=M).json()
    day = {d["date"]: d for d in chk["days"]}
    assert day["2026-11-29"]["has_pos"] is False and day["2026-11-30"]["complete"] is True
    rows = {x["name"]: x for x in day["2026-11-30"]["items"]}
    goat, chap, milk = rows["goat"], rows["chapati"], rows["milk"]
    # goat: physical 4.4 + 2 - 5.5 = 0.9 kg; manager 0.6; calculated 4 combos x 150 g = 600 g
    assert abs(goat["physical"] - 900) < 1e-6 and goat["manager"] == 600 and goat["calculated"] == 600
    assert goat["status"] == "same_as_manager_below"
    # chapati: 30th opens at 10 although the 29th closed at 12 -> 2 added back; the barista note explains
    # the manager's shortfall (27 used, 22 sold -> 5); calculated 4 + 20 + 2 = 26
    assert chap["carry_back"] == 2 and chap["explained"] == 5 and chap["left"] == 24
    assert chap["calculated"] == 26 and chap["status"] == "calc_above"
    # milk: 3 x 0.4 + 5 x 0.4 = 3.2 L; physical 2 + 2 - 0.8 = 3.2 L
    assert abs(milk["calculated"] - 3200) < 1e-6 and milk["status"] in ("agree", "calc_matches")
    assert chk["complete_days"] == 1 and {t["name"] for t in chk["totals"]} == {"goat", "chapati", "milk"}
    assert chk["to_review"] == []


def test_same_day_replaces_range_rejected_new_items_flagged(cl):
    M = _setup(cl)
    cl.post("/api/pos-sales/import?commit=true", headers=M, data={"text": REPORT})
    again = REPORT.replace("Chapati Regular 60.00 20", "Chapati Regular 60.00 10").replace("1,016.95", "508.47") \
        .replace("Grand Total", "1099999 Mystery Plate Regular 500.00 1 1.00% 0 0.00% 423.73 1.00% 0.00 0.00% 423.73 1.00%\nGrand Total")
    p = cl.post("/api/pos-sales/import", headers=M, data={"text": again}).json()
    assert p["replaces"] is True and p["new_items"] == ["Mystery Plate"]
    assert cl.post("/api/pos-sales/import?commit=true", headers=M, data={"text": again}).status_code == 200
    sold = {x["display"]: x["qty"] for x in cl.get("/api/pos-sales/2026-11-30", headers=M).json()}
    assert sold["Chapati"] == 10 and sold["Mystery Plate"] == 1
    chk = cl.get("/api/sales-check?from=2026-11-30&to=2026-11-30", headers=M).json()
    assert [u["display"] for u in chk["to_review"]] == ["Mystery Plate"]

    week = REPORT.replace("Period From : 11/30/2026 To : 11/30/2026", "Period From : 11/16/2026 To : 11/29/2026")
    r = cl.post("/api/pos-sales/import?commit=true", headers=M, data={"text": week})
    assert r.status_code == 400 and "print the report for each day" in r.text


def test_recipe_change_needs_reason_and_is_logged(cl):
    M = _setup(cl)
    items = cl.get("/api/pos-items", headers=M).json()
    combo = next(i for i in items["items"] if i["number"] == "1005019")
    goat = next(i for i in items["ingredients"] if i["name"] == "goat")
    body = {"status": "recipe", "lines": [{"ingredient_id": goat["id"], "qty": 100}], "reason": ""}
    assert cl.put(f"/api/pos-items/{combo['id']}", headers=M, json=body).status_code == 422
    body["reason"] = "Manager: combo goat is 100 g"
    assert cl.put(f"/api/pos-items/{combo['id']}", headers=M, json=body).status_code == 200
    log = cl.get("/api/pos-items/log", headers=M).json()
    assert log[0]["action"] == "pos.recipe" and log[0]["details"]["reason"] == "Manager: combo goat is 100 g"
    assert log[0]["details"]["new"] == {"goat": "0.1 kg"}
    cashier = login(cl, "1111")
    assert cl.put(f"/api/pos-items/{combo['id']}", headers=cashier, json=body).status_code == 403
    assert cl.get("/api/sales-check?from=2026-11-30&to=2026-11-30", headers=cashier).status_code == 403
    csv_out = cl.get("/api/pos-items/export.csv", headers=M).text
    assert "1005019,,Combo Dish,Main Course,recipe,goat,0.1,kg" in csv_out


def test_standard_cfc_recipe_file_is_valid():
    import csv
    rows = list(csv.DictReader(open("menus/cfc_micros_recipes.csv", encoding="utf-8")))
    assert rows and all(r["status"] in ("recipe", "none", "review") for r in rows)
    assert all(r["stock_item"] and float(r["qty"]) > 0 for r in rows if r["status"] == "recipe")


def test_combined_report_for_combined_sheet_then_daily_reprints_replace_it(cl):
    M = login(cl, "2222")
    wb = Workbook()
    wb.remove(wb.active)
    for name, rows in {"28th": [("goat", 5, 0, 4.4, 0.6), ("chapati", 10, 30, 12, 26), ("milk", 3, 0, 2, 1)],
                       "29th-30th": [("goat", 4.4, 2, 5.5, 0.6), ("chapati", 12, 30, 20, 22), ("milk", 2, 2, 0.8, 3)]}.items():
        ws = wb.create_sheet(name)
        ws.append([None, None, "opening", "additions", "closing", "actual sales", "system sales", "variance", None])
        for i, (item, o, a, c_, s_) in enumerate(rows, start=2):
            ws.append([None, item, o, a or None, c_, f"=C{i}+D{i}-E{i}", s_, f"=G{i}-F{i}", None])
    buf = io.BytesIO()
    wb.save(buf)
    r = cl.post("/api/import/stock-workbook?commit=true&year=2026&month=11", headers=M,
                files={"file": ("nov.xlsx", buf.getvalue())},
                data={"mapping": json.dumps({"goat": {"unit": "kg"}, "chapati": {"unit": "pcs"}, "milk": {"unit": "L"}})})
    assert r.status_code == 200, r.text
    assert cl.post("/api/pos-items/import?commit=true", headers=M, files={"file": ("r.csv", RECIPES.encode())}).status_code == 200

    combined = REPORT.replace("Period From : 11/30/2026", "Period From : 11/29/2026")
    p = cl.post("/api/pos-sales/import", headers=M, data={"text": combined})
    assert p.status_code == 200, p.text
    assert p.json()["covers_to"] == "2026-11-30"
    assert cl.post("/api/pos-sales/import?commit=true", headers=M, data={"text": combined}).status_code == 200
    chk = cl.get("/api/sales-check?from=2026-11-29&to=2026-11-30", headers=M).json()
    block = next(d for d in chk["days"] if d["date"] == "2026-11-29")
    assert block["covers_to"] == "2026-11-30" and block["complete"] is True
    chap = next(x for x in block["items"] if x["name"] == "chapati")
    assert chap["calculated"] == 26          # 4 combos + 20 chapati + 2 white chapati, both days together
    days = cl.get("/api/pos-sales/days", headers=M).json()
    assert days[0]["business_date"] == "2026-11-29" and days[0]["covers_to"] == "2026-11-30"

    # a combined report needs a combined sheet for exactly the same days
    wrong = REPORT.replace("Period From : 11/30/2026 To : 11/30/2026", "Period From : 11/28/2026 To : 11/30/2026")
    assert cl.post("/api/pos-sales/import", headers=M, data={"text": wrong}).status_code == 400

    # the daily reprint for the first day replaces the combined report, not adds to it
    day1 = REPORT.replace("To : 11/30/2026", "To : 11/29/2026").replace("From : 11/30/2026", "From : 11/29/2026").replace("Chapati Regular 60.00 20", "Chapati Regular 60.00 12").replace("1,016.95", "610.17")
    p = cl.post("/api/pos-sales/import", headers=M, data={"text": day1}).json()
    assert p["replaces_ranges"] == [{"from": "2026-11-29", "to": "2026-11-30"}]
    cl.post("/api/pos-sales/import?commit=true", headers=M, data={"text": day1})
    sold = {x["display"]: x["qty"] for x in cl.get("/api/pos-sales/2026-11-29", headers=M).json()}
    assert sold["Chapati"] == 12
    block = next(d for d in cl.get("/api/sales-check?from=2026-11-29&to=2026-11-30", headers=M).json()["days"]
                 if d["date"] == "2026-11-29")
    assert block["has_pos"] is False        # the 30th still needs its own report
