# Sales check (MICROS against the stock records)

Website: **Admin → Inventory → Sales check**. Engine endpoints are listed in CHANGELOG.md (1.1.0-dev, 2026-12-01).

## Every day

1. **Stock records.** Import the manager's month workbook under *Import records* once the day's sheet is filled in.
   Days already recorded are skipped, so the same file is imported again each day. Name each sheet with its day
   (`30th`, `1st`, `2nd-3rd`); a sheet called `Sheet1` is skipped.
2. **MICROS report.** Print *Subtotal By Family Group* with Period From and To both set to the business day, export
   it (Excel or CSV preferred, PDF works), and import it under *Sales check → MICROS reports*. Check that every line
   shows a tick (quantity × price matches gross sales) before saving. When the manager's sheet covers several days
   ("1st-2nd"), a MICROS report for exactly those days is accepted; single-day reprints for those days replace it.
3. **Check.** *Sales check → Check* shows each tracked item for the day and for the period.

## Reading the check

| Column | Meaning |
|---|---|
| Physical use | opening + additions − closing, from the manager's sheet |
| Explained | taken off physical use: quantities his notes account for (barista, waste, compensation, exchanges), recorded waste; stock missing between closing and the next opening is added back |
| Left for sales | physical use after the explained quantities |
| Manager's figure | "system sales" on his sheet |
| Calculated | MICROS quantity × sales recipe |

Results: *All agree* · *Matches use* (calculated within tolerance of left for sales, the manager's figure isn't) ·
*Both below / above use* (calculated equals the manager's figure) · *Above use* / *Below use*.
Tolerance: 2 % of use, at least 1 piece, 100 g or 100 ml (setting `sales_check_tolerance_pct`).
An item off in the same direction three or more days running is flagged.

## Changing a recipe

*Sales check → Sales recipes → Edit*. A reason is required and kept in the change log. Change a portion only when the
same gap repeats three or more days and the manager confirms the reason. MICROS items that appear for the first time
are listed as *New* and add nothing until a decision is made.

## Loading the CFC list

`menus/cfc_micros_recipes.csv` holds the component list confirmed on 1 Dec 2026, keyed by MICROS number and level.
On an empty system, *Sales recipes → Load the CFC component list* loads it (the stock items must exist first, i.e.
import the stock records before the recipes). Items under review: Full and English breakfast, chicken masala,
chicken curry, butter chicken, chicken tikka boneless, hot chocolate.
