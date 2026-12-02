"""End-to-end test of one business day: open, sell, void, waste, deliver, close, carry over."""
import io

from openpyxl import load_workbook

from conftest import ing_id, login, menu_ids, open_shift, ref, sell


def test_full_day(cl):
    M, C = login(cl, "2222"), login(cl, "1111")

    # nothing can be sold before the day is opened
    assert sell(cl, C, [(1, 1)]).status_code == 400

    # cashiers can't open the day
    assert cl.post("/api/day/open", headers=C, json={}).status_code == 403
    counts = {str(i["id"]): (48 if i["unit"] == "pcs" else 20000) for i in cl.get("/api/day/opening-preview", headers=M).json()["rows"]}
    assert cl.post("/api/day/open", headers=M, json={"business_date": "2026-01-01", "opening_counts": counts}).status_code == 200

    # shift required before selling
    menu = menu_ids(cl, C)
    r = sell(cl, C, [(menu["Chicken Mandi"], 1)])
    assert r.status_code == 400 and "shift" in r.json()["detail"].lower()
    open_shift(cl, C, 1000)
    open_shift(cl, M, 0)

    o1 = sell(cl, C, [(menu["Chicken Mandi"], 2), (menu["Soda 500ml"], 1)], "cash", amount_tendered=3000).json()
    assert o1["total"] == 2000 and o1["change"] == 1000

    # M-Pesa needs a valid code
    assert sell(cl, C, [(menu["Goat Mandi"], 1)], "mpesa", payment_ref="x").status_code == 400
    o2 = sell(cl, C, [(menu["Goat Mandi"], 1)], "mpesa", payment_ref="abc1234567").json()

    # only managers void; voiding returns stock
    assert cl.post(f"/api/orders/{o2['id']}/void", headers=C, json={"reason": "x"}).status_code == 403
    assert cl.post(f"/api/orders/{o2['id']}/void", headers=M, json={"reason": "cancelled"}).json()["status"] == "void"

    chicken, rice, soda = ing_id(cl, M, "Chicken (raw)"), ing_id(cl, M, "Basmati rice"), ing_id(cl, M, "Soda 500ml")
    assert cl.post("/api/stock/movement", headers=C, json={"ingredient_id": chicken, "kind": "delivery", "qty": 5000}).status_code == 403
    cl.post("/api/stock/movement", headers=M, json={"ingredient_id": chicken, "kind": "delivery", "qty": 5000})
    cl.post("/api/stock/movement", headers=C, json={"ingredient_id": rice, "kind": "waste", "qty": 500, "reason": "Discarded / spoiled"})

    lines = {l["id"]: l for l in cl.get("/api/stock", headers=M).json()["lines"]}
    assert lines[chicken]["expected"] == 20000 + 5000 - 900          # 2 × 450 g
    assert lines[rice]["expected"] == 20000 - 500 - 500              # 2 × 250 g sold, 500 g wasted
    assert lines[ing_id(cl, M, "Goat meat (raw)")]["expected"] == 20000  # void put it back
    assert lines[soda]["expected"] == 47

    counts = {str(i): {"counted": l["expected"]} for i, l in lines.items() if l["count_daily"]}
    counts[str(chicken)] = {"counted": lines[chicken]["expected"] - 1500}
    counts[str(rice)] = {"counted": lines[rice]["expected"] - 100}  # inside the 2% tolerance

    # open shifts block closing
    r = cl.post("/api/day/close", headers=M, json={"counts": counts})
    assert r.status_code == 400 and "shift" in r.json()["detail"].lower()
    sh = cl.get("/api/state", headers=C).json()["shift"]
    assert sh["expected_cash_now"] == 1000 + 2000
    r = cl.post(f"/api/shifts/{sh['id']}/close", headers=C, json={"counted_cash": 2900})
    assert r.status_code == 400 and "short" in r.json()["detail"]
    r = cl.post(f"/api/shifts/{sh['id']}/close", headers=C, json={"counted_cash": 2900, "notes": "100 missing"})
    assert r.json()["cash_variance"] == -100
    msh = cl.get("/api/state", headers=M).json()["shift"]
    cl.post(f"/api/shifts/{msh['id']}/close", headers=M, json={"counted_cash": 0})

    r = cl.post("/api/day/close", headers=M, json={"counts": counts})
    assert r.status_code == 400 and "Chicken" in r.json()["detail"] and "Basmati" not in r.json()["detail"]

    counts[str(chicken)]["reason"] = "Unexplained"
    assert cl.post("/api/day/close", headers=M, json={"counts": counts}).status_code == 400  # needs a note
    counts[str(chicken)]["note"] = "Kitchen to explain"
    rep = cl.post("/api/day/close", headers=M, json={"counts": counts}).json()
    assert rep["sales"]["total"] == 2000 and len(rep["sales"]["voids"]) == 1
    row = next(l for l in rep["stock"] if l["id"] == chicken)
    assert row["variance"] == -1500 and row["flag"]

    # dates can't go backwards
    assert cl.post("/api/day/open", headers=M, json={"business_date": "2025-12-31"}).status_code == 400
    # tonight's count is tomorrow's opening
    cl.post("/api/day/open", headers=M, json={"business_date": "2026-01-02"})
    lines = {l["id"]: l for l in cl.get("/api/stock", headers=M).json()["lines"]}
    assert lines[chicken]["opening"] == 22600


def test_excel_roundtrip(cl):
    M = login(cl, "2222")
    data = cl.get("/api/excel", headers=M).content
    pv = cl.post("/api/excel?preview=true", headers=M, files={"file": ("x.xlsx", data)})
    assert pv.status_code == 200 and pv.json()["preview"] and pv.json()["menu_items"] == 8
    r = cl.post("/api/excel", headers=M, files={"file": ("x.xlsx", data)})
    assert r.status_code == 200 and r.json()["menu_items"] == 8 and r.json()["new_ingredients"] == 0
    assert ref()


def test_manager_recipe_workbook_download_preview_and_approval(cl):
    manager = login(cl, "2222")
    response = cl.get("/api/excel", headers=manager)
    assert response.status_code == 200
    assert "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" in response.headers["content-type"]
    assert "cfc-recipes.xlsx" in response.headers["content-disposition"]

    wb = load_workbook(io.BytesIO(response.content))
    assert {"Recipes", "Inventory Reference", "Instructions"} <= set(wb.sheetnames)
    recipes, inventory = wb["Recipes"], wb["Inventory Reference"]
    items = cl.get("/api/menu-items", headers=manager).json()
    ingredient_rows = cl.get("/api/ingredients", headers=manager).json()
    menu_ids_in_file = {recipes.cell(row, 1).value for row in range(2, recipes.max_row + 1)}
    inventory_ids_in_file = {inventory.cell(row, 1).value for row in range(2, inventory.max_row + 1)}
    assert menu_ids_in_file == {item["id"] for item in items}
    assert inventory_ids_in_file == {item["id"] for item in ingredient_rows if item["active"]}
    menu_rows = {row[0]: row[1:] for row in recipes.iter_rows(min_row=2, values_only=True)}
    for item in items:
        row = menu_rows[item["id"]]
        assert row[0] == item["name"]
        assert row[1] == item["variant"]
        assert row[2] == item["category"]
    assert any(dv.formula1 == "=InventoryItems" for dv in recipes.data_validations.dataValidation)
    assert any("g,kg,ml,L,pcs" in (dv.formula1 or "") for dv in recipes.data_validations.dataValidation)

    tomato = next(item for item in ingredient_rows if item["name"] == "Tomatoes")
    mandi_id = next(item["id"] for item in items if item["name"] == "Chicken Mandi")
    blank_row = next(row for row in range(2, recipes.max_row + 1)
                     if recipes.cell(row, 1).value == mandi_id and recipes.cell(row, 6).value is None)
    recipes.cell(blank_row, 5, tomato["id"])
    recipes.cell(blank_row, 6, tomato["name"])
    recipes.cell(blank_row, 7, 0.05)
    recipes.cell(blank_row, 8, "kg")
    recipes.cell(blank_row, 9, "Added during template verification")
    completed = io.BytesIO()
    wb.save(completed)
    workbook_data = completed.getvalue()

    file = {"file": ("completed-recipes.xlsx", workbook_data)}
    preview = cl.post("/api/excel?preview=true", headers=manager, files=file)
    assert preview.status_code == 200, preview.text
    assert preview.json()["preview"] and preview.json()["menu_items"] == len(items)
    assert preview.json()["recipe_lines"] > 0
    assert not any(line["ingredient_id"] == tomato["id"]
                   for line in next(item for item in cl.get("/api/menu-items", headers=manager).json()
                                    if item["id"] == mandi_id)["recipe"])

    approved = cl.post("/api/excel", headers=manager, files=file)
    assert approved.status_code == 200, approved.text
    assert approved.json()["preview"] is False
    saved = next(item for item in cl.get("/api/menu-items", headers=manager).json() if item["id"] == mandi_id)
    assert any(line["ingredient_id"] == tomato["id"] and line["qty"] == 50 and
               line["note"] == "Added during template verification" for line in saved["recipe"])

    script = cl.get("/static/app.js").text
    assert "Download Recipe Template" in script and 'download("/api/excel"' in script
    assert "Preview Recipe Import" in script and "Approve & Import Recipes" in script
