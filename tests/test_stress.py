"""Production stress, concurrency, and high-volume ledger reconciliation tests for STOCX."""

from __future__ import annotations

import sys
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

import pytest
from fastapi.testclient import TestClient

from backend.database import init_db
from backend.main import app


def test_concurrent_multi_user_crud_stress(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """8 threads x distinct users performing concurrent CRUD against one shared SQLite DB."""
    db_file = tmp_path / "stress_multi_user.db"
    monkeypatch.setenv("STOCX_DB_PATH", str(db_file))
    init_db()

    today_iso = datetime.now(timezone.utc).date().isoformat()

    def run_user_workload(worker_idx: int) -> dict:
        with TestClient(app) as c:
            reg = c.post(
                "/api/auth/register",
                json={
                    "full_name": f"Stress User {worker_idx}",
                    "email": f"stress{worker_idx}@example.com",
                    "password": "password123",
                },
            )
            assert reg.status_code == 201, reg.text

            # Brand-new account must start empty
            init_summary = c.get("/api/dashboard/summary").json()
            assert init_summary["total_products"] == 0
            assert init_summary["active_suppliers"] == 0

            # Create 2 suppliers
            sup_ids = []
            for s_idx in range(2):
                s_res = c.post(
                    "/api/suppliers",
                    json={"name": f"Shared Vendor {s_idx}", "lead_time_days": 3 + s_idx},
                )
                assert s_res.status_code == 201, s_res.text
                sup_ids.append(s_res.json()["id"])

            # Create 5 products
            expected_inv_value = 0.0
            expected_units = 0
            expected_po_value = 0.0
            prod_ids = []
            for p_idx in range(5):
                qty = 10 + p_idx
                cost = round(12.34 + p_idx * 1.11, 2)
                p_res = c.post(
                    "/api/products",
                    json={
                        "sku": f"STRESS-{p_idx}",
                        "name": f"Stress Part {worker_idx}-{p_idx}",
                        "category": "CatA" if p_idx % 2 == 0 else "CatB",
                        "supplier_id": sup_ids[p_idx % 2],
                        "stock_qty": qty,
                        "min_threshold": 5,
                        "target_stock": 50,
                        "unit_cost": cost,
                        "bay_code": f"A-0{(p_idx % 4) + 1}",
                        "shelf_level": (p_idx % 3) + 1,
                    },
                )
                assert p_res.status_code == 201, p_res.text
                pid = p_res.json()["id"]
                prod_ids.append((pid, sup_ids[p_idx % 2], cost))
                expected_units += qty
                expected_inv_value = round(expected_inv_value + round(qty * cost, 2), 2)

            # Create 5 POs, update 2, delete 1
            po_records = []
            for idx, (pid, sid, cost) in enumerate(prod_ids):
                po_qty = 4 + idx
                po_res = c.post(
                    "/api/purchase-records",
                    json={
                        "po_number": f"PO-S-{idx}",
                        "product_id": pid,
                        "supplier_id": sid,
                        "quantity": po_qty,
                        "unit_cost": cost,
                        "purchase_date": today_iso,
                    },
                )
                assert po_res.status_code == 201, po_res.text
                po_records.append((po_res.json()["id"], pid, po_qty, cost))
                expected_units += po_qty
                expected_inv_value = round(expected_inv_value + round(po_qty * cost, 2), 2)
                expected_po_value = round(expected_po_value + round(po_qty * cost, 2), 2)

            # Update first PO (+3 units)
            po0_id, p0_id, p0_qty, p0_cost = po_records[0]
            upd_res = c.put(
                f"/api/purchase-records/{po0_id}",
                json={"quantity": p0_qty + 3},
            )
            assert upd_res.status_code == 200, upd_res.text
            expected_units += 3
            expected_inv_value = round(expected_inv_value + round(3 * p0_cost, 2), 2)
            expected_po_value = round(expected_po_value + round(3 * p0_cost, 2), 2)

            # Delete last PO
            po_last_id, _p_last_id, p_last_qty, p_last_cost = po_records[-1]
            del_res = c.delete(f"/api/purchase-records/{po_last_id}")
            assert del_res.status_code == 200, del_res.text
            expected_units -= p_last_qty
            expected_inv_value = round(expected_inv_value - round(p_last_qty * p_last_cost, 2), 2)
            expected_po_value = round(expected_po_value - round(p_last_qty * p_last_cost, 2), 2)

            summary = c.get("/api/dashboard/summary").json()
            analytics = c.get("/api/analytics").json()
            assert summary["total_products"] == 5
            assert summary["active_suppliers"] == 2
            assert summary["total_units"] == expected_units
            assert summary["total_inventory_value"] == expected_inv_value
            assert summary["total_purchases_value"] == expected_po_value
            assert analytics["summary"]["total_units"] == expected_units
            assert analytics["summary"]["total_inventory_value"] == expected_inv_value
            assert analytics["summary"]["total_purchase_spend"] == expected_po_value

            return {"worker": worker_idx, "units": expected_units}

    with ThreadPoolExecutor(max_workers=8) as pool:
        futures = [pool.submit(run_user_workload, i) for i in range(8)]
        results = [f.result() for f in as_completed(futures)]
    assert len(results) == 8


def test_same_product_concurrent_write_contention(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """8 threads concurrently posting purchases to the SAME product must not lose updates."""
    db_file = tmp_path / "stress_contention.db"
    monkeypatch.setenv("STOCX_DB_PATH", str(db_file))
    init_db()

    with TestClient(app) as setup_client:
        reg = setup_client.post(
            "/api/auth/register",
            json={
                "full_name": "Contention Owner",
                "email": "contention@example.com",
                "password": "password123",
            },
        )
        assert reg.status_code == 201
        cookies = dict(setup_client.cookies)

        sup_id = setup_client.post(
            "/api/suppliers",
            json={"name": "Contention Vendor", "lead_time_days": 2},
        ).json()["id"]
        prod_id = setup_client.post(
            "/api/products",
            json={
                "sku": "CONT-001",
                "name": "Contention Item",
                "category": "Core",
                "supplier_id": sup_id,
                "stock_qty": 10,
                "min_threshold": 5,
                "target_stock": 500,
                "unit_cost": 15.25,
                "bay_code": "A-01",
                "shelf_level": 1,
            },
        ).json()["id"]

    today_iso = datetime.now(timezone.utc).date().isoformat()

    def post_purchase(idx: int) -> tuple[int, float]:
        with TestClient(app) as c:
            c.cookies.update(cookies)
            qty = idx + 1
            res = c.post(
                "/api/purchase-records",
                json={
                    "po_number": f"PO-CONT-{idx}",
                    "product_id": prod_id,
                    "supplier_id": sup_id,
                    "quantity": qty,
                    "unit_cost": 15.25,
                    "purchase_date": today_iso,
                },
            )
            assert res.status_code == 201, res.text
            return qty, res.json()["total_cost"]

    with ThreadPoolExecutor(max_workers=8) as pool:
        outcomes = [f.result() for f in [pool.submit(post_purchase, i) for i in range(8)]]

    total_added = sum(q for q, _ in outcomes)  # 1+2+...+8 = 36
    total_po_cost = round(sum(cost for _, cost in outcomes), 2)

    with TestClient(app) as verify_client:
        verify_client.cookies.update(cookies)
        detail = verify_client.get(f"/api/products/{prod_id}").json()
        assert detail["stock_qty"] == 10 + total_added
        assert sum(h["change_amount"] for h in detail["stock_history"]) == 10 + total_added

        summary = verify_client.get("/api/dashboard/summary").json()
        assert summary["total_units"] == 10 + total_added
        assert summary["total_inventory_value"] == round((10 + total_added) * 15.25, 2)
        assert summary["total_purchases_value"] == total_po_cost


def test_high_volume_bulk_workload_and_reconciliation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    """150 products, 10 suppliers, 200 POs, 50 updates, 50 deletes -> exact pagination & math."""
    db_file = tmp_path / "stress_bulk.db"
    monkeypatch.setenv("STOCX_DB_PATH", str(db_file))
    init_db()

    today = datetime.now(timezone.utc).date()

    with TestClient(app) as c:
        assert (
            c.post(
                "/api/auth/register",
                json={
                    "full_name": "Bulk Tester",
                    "email": "bulk@example.com",
                    "password": "password123",
                },
            ).status_code
            == 201
        )

        # 10 suppliers
        suppliers = []
        for s_idx in range(10):
            s = c.post(
                "/api/suppliers",
                json={"name": f"Bulk Supplier {s_idx:02d}", "lead_time_days": (s_idx % 7) + 1},
            )
            assert s.status_code == 201
            suppliers.append(s.json())

        # 150 products
        products: dict[int, dict] = {}
        categories = ["Automation", "Sensors", "Cabling", "Power", "Fasteners"]
        for p_idx in range(150):
            sup = suppliers[p_idx % 10]
            stock_qty = (p_idx % 25) + 5
            unit_cost = round(5.05 + (p_idx % 40) * 1.37, 2)
            p = c.post(
                "/api/products",
                json={
                    "sku": f"BLK-{p_idx:04d}",
                    "name": f"Bulk Component {p_idx}",
                    "category": categories[p_idx % len(categories)],
                    "supplier_id": sup["id"],
                    "stock_qty": stock_qty,
                    "min_threshold": 10,
                    "target_stock": 60,
                    "unit_cost": unit_cost,
                    "bay_code": f"{chr(65 + (p_idx % 3))}-0{(p_idx % 4) + 1}",
                    "shelf_level": (p_idx % 3) + 1,
                },
            )
            assert p.status_code == 201
            pdata = p.json()
            products[pdata["id"]] = pdata

        # 200 purchase records across 30d, 90d, and >90d windows
        prod_list = list(products.values())
        purchases: dict[int, dict] = {}
        for po_idx in range(200):
            prod = prod_list[po_idx % len(prod_list)]
            days_ago = [5, 45, 110][po_idx % 3]
            pdate = (today - timedelta(days=days_ago)).isoformat()
            qty = (po_idx % 6) + 2
            unit_cost = round(prod["unit_cost"] * 0.95, 2)
            po = c.post(
                "/api/purchase-records",
                json={
                    "po_number": f"PO-BLK-{po_idx:04d}",
                    "product_id": prod["id"],
                    "supplier_id": prod["supplier_id"],
                    "quantity": qty,
                    "unit_cost": unit_cost,
                    "purchase_date": pdate,
                },
            )
            assert po.status_code == 201
            po_data = po.json()
            purchases[po_data["id"]] = po_data
            products[prod["id"]]["stock_qty"] += qty

        # 50 updates on first 50 POs
        po_ids = list(purchases.keys())
        for po_id in po_ids[:50]:
            old_po = purchases[po_id]
            new_qty = old_po["quantity"] + 2
            upd = c.put(
                f"/api/purchase-records/{po_id}",
                json={"quantity": new_qty},
            )
            assert upd.status_code == 200
            purchases[po_id] = upd.json()
            products[old_po["product_id"]]["stock_qty"] += 2

        # 50 deletes on last 50 POs
        for po_id in po_ids[-50:]:
            old_po = purchases.pop(po_id)
            del_res = c.delete(f"/api/purchase-records/{po_id}")
            assert del_res.status_code == 200
            products[old_po["product_id"]]["stock_qty"] -= old_po["quantity"]

        # Verify pagination completeness across all 150 products (limit=25 -> 6 pages)
        seen_ids = set()
        for page in range(1, 7):
            page_res = c.get(f"/api/products?page={page}&limit=25").json()
            assert page_res["total"] == 150
            assert page_res["pages"] == 6
            for item in page_res["items"]:
                seen_ids.add(item["id"])
        assert len(seen_ids) == 150

        # Ground-truth summary & analytics verification
        expected_units = sum(p["stock_qty"] for p in products.values())
        expected_inv_val = round(
            sum(round(p["stock_qty"] * p["unit_cost"], 2) for p in products.values()),
            2,
        )
        expected_po_val = round(sum(po["total_cost"] for po in purchases.values()), 2)

        summary = c.get("/api/dashboard/summary").json()
        assert summary["total_products"] == 150
        assert summary["active_suppliers"] == 10
        assert summary["total_units"] == expected_units
        assert summary["total_inventory_value"] == expected_inv_val
        assert summary["total_purchases_value"] == expected_po_val

        analytics = c.get("/api/analytics").json()
        assert analytics["summary"]["total_units"] == expected_units
        assert analytics["summary"]["total_inventory_value"] == expected_inv_val
        assert analytics["summary"]["total_purchase_spend"] == expected_po_val
        assert round(sum(cat["total_value"] for cat in analytics["category_valuation"]), 2) == expected_inv_val
        assert round(sum(sup["total_spend"] for sup in analytics["supplier_performance"]), 2) == expected_po_val
