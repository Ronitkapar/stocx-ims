"""Comprehensive Pytest suite for STOCX FastAPI + SQLite Inventory Management System."""

from __future__ import annotations

import math
import sqlite3
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

import pytest
from fastapi.testclient import TestClient

from backend.auth import SESSION_COOKIE_NAME
from backend.database import db_transaction, init_db
from backend.main import app
from backend.seed import DEFAULT_ADMIN_EMAIL, DEFAULT_ADMIN_PASSWORD, seed_if_empty


@pytest.fixture()
def anon_client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """Provide an unauthenticated TestClient backed by a fresh, isolated temporary SQLite DB."""
    db_file = tmp_path / "test_inventory.db"
    monkeypatch.setenv("STOCX_DB_PATH", str(db_file))
    with TestClient(app) as test_client:
        yield test_client


@pytest.fixture()
def client(anon_client: TestClient):
    """Provide a TestClient authenticated as the seeded demo admin user."""
    res = anon_client.post(
        "/api/auth/login",
        json={"email": DEFAULT_ADMIN_EMAIL, "password": DEFAULT_ADMIN_PASSWORD},
    )
    assert res.status_code == 200
    yield anon_client


# ---------------------------------------------------------------------------
# Seeding, Summary & Static Serving
# ---------------------------------------------------------------------------


def test_seed_data_and_idempotency(client: TestClient):
    suppliers = client.get("/api/suppliers").json()
    products = client.get("/api/products?limit=100").json()
    purchases = client.get("/api/purchase-records").json()

    assert suppliers["total"] == 5
    assert products["total"] == 12
    assert purchases["total"] == 8

    # Calling seed again must be a strict no-op
    assert seed_if_empty() is False
    assert client.get("/api/suppliers").json()["total"] == 5
    assert client.get("/api/products?limit=100").json()["total"] == 12
    assert client.get("/api/purchase-records").json()["total"] == 8


def test_dashboard_summary_accuracy(client: TestClient):
    res = client.get("/api/dashboard/summary")
    assert res.status_code == 200
    summary = res.json()

    assert summary["total_products"] == 12
    assert summary["active_suppliers"] == 5
    # 3 low_stock + 2 out_of_stock = 5
    assert summary["low_stock_count"] == 5
    assert summary["out_of_stock_count"] == 2

    products = client.get("/api/products?limit=100").json()["items"]
    expected_units = sum(p["stock_qty"] for p in products)
    expected_inv_value = round(sum(round(p["stock_qty"] * p["unit_cost"], 2) for p in products), 2)
    assert summary["total_units"] == expected_units
    assert summary["total_inventory_value"] == expected_inv_value

    purchases = client.get("/api/purchase-records").json()["items"]
    expected_total = round(sum(po["total_cost"] for po in purchases), 2)
    assert summary["total_purchases_value"] == expected_total


def test_seeded_stock_history_sums_to_stock_qty(client: TestClient):
    products = client.get("/api/products?limit=100").json()["items"]
    for p in products:
        detail = client.get(f"/api/products/{p['id']}").json()
        history = detail["stock_history"]
        assert sum(h["change_amount"] for h in history) == p["stock_qty"]
        if history:
            assert history[0]["resulting_qty"] == p["stock_qty"]


def test_static_frontend_and_api_404(client: TestClient):
    landing = client.get("/")
    assert landing.status_code == 200
    assert "STOCX" in landing.text
    assert "/css/landing.css" in landing.text
    assert "/js/landing.js" in landing.text
    assert 'id="modal-auth"' in landing.text
    assert 'type="importmap"' in landing.text

    dashboard = client.get("/app")
    assert dashboard.status_code == 200
    assert "STOCX" in dashboard.text
    assert 'type="importmap"' in dashboard.text
    assert 'id="tab-graphs"' in dashboard.text
    assert 'id="view-graphs"' in dashboard.text
    assert 'id="btn-logout"' in dashboard.text
    assert "chart.js@4.4.7" in dashboard.text

    for asset_path, expected_token in [
        ("/css/landing.css", ".hero-track"),
        ("/js/landing.js", "HeroWarehouse3D"),
        ("/js/auth.js", "getCurrentUser"),
        ("/js/scene3d.js", "WarehouseScene3D"),
        ("/js/charts.js", "AnalyticsCharts"),
    ]:
        res = client.get(asset_path)
        assert res.status_code == 200, asset_path
        assert expected_token in res.text

    missing_api = client.get("/api/nonexistent-endpoint")
    assert missing_api.status_code == 404
    assert "detail" in missing_api.json()


# ---------------------------------------------------------------------------
# Suppliers CRUD, Search, Validation & FK Constraints
# ---------------------------------------------------------------------------


def test_suppliers_crud_search_and_validation(client: TestClient):
    # List & search
    res = client.get("/api/suppliers?search=apex")
    assert res.status_code == 200
    assert res.json()["total"] == 1
    apex = res.json()["items"][0]
    assert apex["name"] == "Apex Tech Systems"
    assert apex["product_count"] == 3

    # Create
    create_res = client.post(
        "/api/suppliers",
        json={
            "name": "Kestrel Robotics Supply",
            "contact_email": "ops@kestrel-robotics.io",
            "phone": "+1 (650) 555-0199",
            "lead_time_days": 8,
        },
    )
    assert create_res.status_code == 201
    created = create_res.json()
    assert created["product_count"] == 0
    sup_id = created["id"]

    # Duplicate supplier name -> 409
    dup_res = client.post(
        "/api/suppliers",
        json={"name": "Kestrel Robotics Supply", "lead_time_days": 3},
    )
    assert dup_res.status_code == 409

    # Get by ID & 404
    assert client.get(f"/api/suppliers/{sup_id}").status_code == 200
    assert client.get("/api/suppliers/99999").status_code == 404

    # Update
    upd_res = client.put(
        f"/api/suppliers/{sup_id}",
        json={
            "name": "Kestrel Industrial Supply",
            "contact_email": "supply@kestrel-ind.io",
            "phone": "+1 (650) 555-0188",
            "lead_time_days": 4,
        },
    )
    assert upd_res.status_code == 200
    assert upd_res.json()["name"] == "Kestrel Industrial Supply"
    assert upd_res.json()["lead_time_days"] == 4

    # Validation errors -> 422
    assert (
        client.post(
            "/api/suppliers",
            json={"name": "   ", "lead_time_days": 2},
        ).status_code
        == 422
    )
    assert (
        client.post(
            "/api/suppliers",
            json={"name": "Bad Email Co", "contact_email": "not-an-email", "lead_time_days": 2},
        ).status_code
        == 422
    )
    assert (
        client.post(
            "/api/suppliers",
            json={"name": "Neg Lead Co", "lead_time_days": -1},
        ).status_code
        == 422
    )

    # Deleting a supplier linked to products -> 409 Conflict
    fk_del = client.delete(f"/api/suppliers/{apex['id']}")
    assert fk_del.status_code == 409
    assert "cannot delete supplier" in fk_del.json()["detail"].lower()

    # Deleting an unlinked supplier -> 200 OK
    del_res = client.delete(f"/api/suppliers/{sup_id}")
    assert del_res.status_code == 200
    assert client.get(f"/api/suppliers/{sup_id}").status_code == 404


# ---------------------------------------------------------------------------
# Products CRUD, Filtering, Pagination, Manual Adjustment & FK Constraints
# ---------------------------------------------------------------------------


def test_products_filtering_and_pagination(client: TestClient):
    # Pagination
    p1 = client.get("/api/products?page=1&limit=5").json()
    p2 = client.get("/api/products?page=2&limit=5").json()
    p3 = client.get("/api/products?page=3&limit=5").json()
    assert p1["total"] == 12
    assert p1["pages"] == 3
    assert len(p1["items"]) == 5
    assert len(p2["items"]) == 5
    assert len(p3["items"]) == 2
    assert len(p1["categories"]) >= 6

    # Status filters
    in_stock = client.get("/api/products?status=in_stock&limit=50").json()
    low_stock = client.get("/api/products?status=low_stock&limit=50").json()
    out_of_stock = client.get("/api/products?status=out_of_stock&limit=50").json()
    assert in_stock["total"] == 7
    assert low_stock["total"] == 3
    assert out_of_stock["total"] == 2
    assert all(p["status"] == "low_stock" for p in low_stock["items"])
    assert all(p["status"] == "out_of_stock" for p in out_of_stock["items"])

    # Category filter
    auto = client.get("/api/products?category=Automation&limit=50").json()
    assert auto["total"] == 2
    assert all(p["category"] == "Automation" for p in auto["items"])

    # Search filter (SKU, bay, supplier)
    by_sku = client.get("/api/products?search=SKU-10924").json()
    assert by_sku["total"] == 1
    assert by_sku["items"][0]["bay_code"] == "B-04"

    by_supplier = client.get("/api/products?search=VoltEnergy").json()
    assert by_supplier["total"] == 2

    # Supplier ID filter
    volt_id = by_supplier["items"][0]["supplier_id"]
    by_sup_id = client.get(f"/api/products?supplier_id={volt_id}").json()
    assert by_sup_id["total"] == 2


def test_products_crud_manual_adjustment_validation_and_fk(client: TestClient):
    suppliers = client.get("/api/suppliers").json()["items"]
    sup_id = suppliers[0]["id"]

    # Create product
    create_res = client.post(
        "/api/products",
        json={
            "sku": "SKU-99001",
            "name": "Industrial Ethernet Gateway",
            "category": "Automation",
            "supplier_id": sup_id,
            "stock_qty": 25,
            "min_threshold": 10,
            "target_stock": 50,
            "unit_cost": 149.95,
            "bay_code": "d-01",
            "shelf_level": 2,
        },
    )
    assert create_res.status_code == 201
    created = create_res.json()
    prod_id = created["id"]
    assert created["bay_code"] == "D-01"
    assert created["status"] == "in_stock"

    # Duplicate SKU -> 409
    dup = client.post(
        "/api/products",
        json={
            "sku": "SKU-99001",
            "name": "Duplicate Gateway",
            "category": "Automation",
            "supplier_id": sup_id,
            "stock_qty": 5,
            "min_threshold": 2,
            "target_stock": 20,
            "unit_cost": 50.0,
            "bay_code": "D-02",
            "shelf_level": 1,
        },
    )
    assert dup.status_code == 409

    # Manual stock adjustment via PUT logs stock_history ("Manual Adjustment")
    upd_res = client.put(
        f"/api/products/{prod_id}",
        json={"stock_qty": 8, "unit_cost": 155.0},
    )
    assert upd_res.status_code == 200
    updated = upd_res.json()
    assert updated["stock_qty"] == 8
    assert updated["status"] == "low_stock"

    detail = client.get(f"/api/products/{prod_id}").json()
    assert len(detail["stock_history"]) >= 2
    latest = detail["stock_history"][0]
    assert latest["change_amount"] == -17
    assert latest["resulting_qty"] == 8
    assert latest["reason"] == "Manual Adjustment"

    # Missing product -> 404
    assert client.get("/api/products/99999").status_code == 404

    # Invalid supplier on product creation -> 404
    assert (
        client.post(
            "/api/products",
            json={
                "sku": "SKU-99002",
                "name": "Orphan Item",
                "category": "Sensors",
                "supplier_id": 99999,
                "stock_qty": 1,
                "min_threshold": 1,
                "target_stock": 10,
                "unit_cost": 10.0,
                "bay_code": "A-01",
                "shelf_level": 1,
            },
        ).status_code
        == 404
    )

    # Server-side validation errors -> 422
    bad_payloads = [
        {"sku": "SKU-BAD1", "name": "Bad", "category": "Cat", "supplier_id": sup_id, "stock_qty": -1, "min_threshold": 5, "target_stock": 10, "unit_cost": 10, "bay_code": "A-01", "shelf_level": 1},
        {"sku": "SKU-BAD2", "name": "Bad", "category": "Cat", "supplier_id": sup_id, "stock_qty": 1, "min_threshold": 5, "target_stock": 0, "unit_cost": 10, "bay_code": "A-01", "shelf_level": 1},
        {"sku": "SKU-BAD3", "name": "Bad", "category": "Cat", "supplier_id": sup_id, "stock_qty": 1, "min_threshold": 5, "target_stock": 10, "unit_cost": -5, "bay_code": "A-01", "shelf_level": 1},
        {"sku": "SKU-BAD4", "name": "Bad", "category": "Cat", "supplier_id": sup_id, "stock_qty": 1, "min_threshold": 5, "target_stock": 10, "unit_cost": 10, "bay_code": "A-01", "shelf_level": 4},
        {"sku": "   ", "name": "Bad", "category": "Cat", "supplier_id": sup_id, "stock_qty": 1, "min_threshold": 5, "target_stock": 10, "unit_cost": 10, "bay_code": "A-01", "shelf_level": 1},
    ]
    for bad in bad_payloads:
        assert client.post("/api/products", json=bad).status_code == 422

    # Deleting product linked to purchase records -> 409 Conflict
    linked_prod = client.get("/api/products?search=SKU-10412").json()["items"][0]
    fk_res = client.delete(f"/api/products/{linked_prod['id']}")
    assert fk_res.status_code == 409
    assert "purchase record" in fk_res.json()["detail"].lower()

    # Deleting unlinked product -> 200 OK
    del_res = client.delete(f"/api/products/{prod_id}")
    assert del_res.status_code == 200
    assert client.get(f"/api/products/{prod_id}").status_code == 404


# ---------------------------------------------------------------------------
# Purchase Records CRUD & Transactional Stock Consistency
# ---------------------------------------------------------------------------


def test_purchase_create_update_delete_transactions(client: TestClient):
    # Target SKU-10924 (Bay B-04, starts at 12 units, min 20 -> low_stock)
    prod = client.get("/api/products?search=SKU-10924").json()["items"][0]
    prod_id = prod["id"]
    sup_id = prod["supplier_id"]
    assert prod["stock_qty"] == 12
    assert prod["status"] == "low_stock"

    # 1. POST purchase -> increments stock, computes total_cost, logs stock_history
    create_res = client.post(
        "/api/purchase-records",
        json={
            "po_number": "PO-2026-0901",
            "product_id": prod_id,
            "supplier_id": sup_id,
            "quantity": 38,
            "unit_cost": 189.125,
            "purchase_date": "2026-12-09",
            "notes": "Restock bay B-04 to target",
        },
    )
    assert create_res.status_code == 201
    po = create_res.json()
    po_id = po["id"]
    # unit_cost rounds to 189.12, total_cost = round(38 * 189.12, 2) = 7186.56
    assert po["unit_cost"] == 189.12
    assert po["total_cost"] == round(38 * 189.12, 2)

    prod_after_create = client.get(f"/api/products/{prod_id}").json()
    assert prod_after_create["stock_qty"] == 50
    assert prod_after_create["status"] == "in_stock"
    assert prod_after_create["stock_history"][0]["reason"] == "PO-2026-0901"
    assert prod_after_create["stock_history"][0]["change_amount"] == 38
    assert prod_after_create["stock_history"][0]["resulting_qty"] == 50

    # Duplicate PO number -> 409
    dup_po = client.post(
        "/api/purchase-records",
        json={
            "po_number": "PO-2026-0901",
            "product_id": prod_id,
            "supplier_id": sup_id,
            "quantity": 5,
            "unit_cost": 100.0,
            "purchase_date": "2026-12-09",
        },
    )
    assert dup_po.status_code == 409

    # Validation errors -> 422 / 404
    assert (
        client.post(
            "/api/purchase-records",
            json={
                "po_number": "PO-BAD-QTY",
                "product_id": prod_id,
                "supplier_id": sup_id,
                "quantity": 0,
                "unit_cost": 100.0,
                "purchase_date": "2026-12-09",
            },
        ).status_code
        == 422
    )
    assert (
        client.post(
            "/api/purchase-records",
            json={
                "po_number": "PO-MISSING-PROD",
                "product_id": 99999,
                "supplier_id": sup_id,
                "quantity": 5,
                "unit_cost": 100.0,
                "purchase_date": "2026-12-09",
            },
        ).status_code
        == 404
    )

    # 2. PUT purchase quantity delta (38 -> 28 => -10 units, 50 -> 40)
    upd_res = client.put(
        f"/api/purchase-records/{po_id}",
        json={"quantity": 28, "unit_cost": 190.0},
    )
    assert upd_res.status_code == 200
    assert upd_res.json()["total_cost"] == round(28 * 190.0, 2)

    prod_after_upd = client.get(f"/api/products/{prod_id}").json()
    assert prod_after_upd["stock_qty"] == 40
    assert prod_after_upd["stock_history"][0]["change_amount"] == -10
    assert prod_after_upd["stock_history"][0]["resulting_qty"] == 40

    # 3. PUT rejecting negative stock & verifying atomic rollback
    # Manually consume stock down to 10, then try reducing purchase from 28 -> 5 (delta -23 => -13)
    client.put(f"/api/products/{prod_id}", json={"stock_qty": 10})
    bad_upd = client.put(f"/api/purchase-records/{po_id}", json={"quantity": 5})
    assert bad_upd.status_code == 400
    assert client.get(f"/api/products/{prod_id}").json()["stock_qty"] == 10
    assert client.get(f"/api/purchase-records/{po_id}").json()["quantity"] == 28

    # 4. DELETE rejecting negative stock & verifying atomic rollback (10 - 28 < 0)
    bad_del = client.delete(f"/api/purchase-records/{po_id}")
    assert bad_del.status_code == 400
    assert client.get(f"/api/purchase-records/{po_id}").status_code == 200
    assert client.get(f"/api/products/{prod_id}").json()["stock_qty"] == 10

    # 5. Restore stock to 35 and DELETE succeeds, reverting 28 units (35 -> 7)
    client.put(f"/api/products/{prod_id}", json={"stock_qty": 35})
    ok_del = client.delete(f"/api/purchase-records/{po_id}")
    assert ok_del.status_code == 200
    assert client.get(f"/api/purchase-records/{po_id}").status_code == 404

    prod_after_del = client.get(f"/api/products/{prod_id}").json()
    assert prod_after_del["stock_qty"] == 7
    assert prod_after_del["stock_history"][0]["change_amount"] == -28
    assert prod_after_del["stock_history"][0]["resulting_qty"] == 7
    assert "Reversed" in prod_after_del["stock_history"][0]["reason"]


def test_purchase_product_reassignment_transaction(client: TestClient):
    p_a = client.get("/api/products?search=SKU-10412").json()["items"][0]  # stock 42
    p_b = client.get("/api/products?search=SKU-11005").json()["items"][0]  # stock 0

    # Create PO for p_a (+10 -> 52)
    po = client.post(
        "/api/purchase-records",
        json={
            "po_number": "PO-2026-0950",
            "product_id": p_a["id"],
            "supplier_id": p_a["supplier_id"],
            "quantity": 10,
            "unit_cost": 240.0,
            "purchase_date": "2026-12-09",
        },
    ).json()
    assert client.get(f"/api/products/{p_a['id']}").json()["stock_qty"] == 52

    # Reassign PO from p_a to p_b with quantity 15: p_a 52 -> 42, p_b 0 -> 15
    reassigned = client.put(
        f"/api/purchase-records/{po['id']}",
        json={"product_id": p_b["id"], "quantity": 15, "unit_cost": 64.0},
    )
    assert reassigned.status_code == 200
    assert reassigned.json()["sku"] == "SKU-11005"
    assert reassigned.json()["total_cost"] == 960.0

    a_detail = client.get(f"/api/products/{p_a['id']}").json()
    b_detail = client.get(f"/api/products/{p_b['id']}").json()
    assert a_detail["stock_qty"] == 42
    assert b_detail["stock_qty"] == 15
    assert a_detail["stock_history"][0]["change_amount"] == -10
    assert b_detail["stock_history"][0]["change_amount"] == 15

    # Filtering purchase records by product_id and supplier_id
    filtered = client.get(f"/api/purchase-records?product_id={p_b['id']}").json()
    assert filtered["total"] == 1
    assert filtered["items"][0]["po_number"] == "PO-2026-0950"


# ---------------------------------------------------------------------------
# Analytics Endpoint (/api/analytics)
# ---------------------------------------------------------------------------


def test_analytics_baseline_seeded_accuracy(client: TestClient):
    res = client.get("/api/analytics")
    assert res.status_code == 200
    data = res.json()

    products = client.get("/api/products?limit=100").json()["items"]
    suppliers = client.get("/api/suppliers").json()["items"]
    purchases = client.get("/api/purchase-records").json()["items"]

    expected_inv_value = round(sum(p["stock_qty"] * p["unit_cost"] for p in products), 2)
    expected_units = sum(p["stock_qty"] for p in products)
    expected_in = [p for p in products if p["status"] == "in_stock"]
    expected_low = [p for p in products if p["status"] == "low_stock"]
    expected_out = [p for p in products if p["status"] == "out_of_stock"]
    expected_health = round(len(expected_in) / len(products) * 100.0, 1)
    expected_lead = round(sum(s["lead_time_days"] for s in suppliers) / len(suppliers), 1)
    expected_spend = round(sum(po["total_cost"] for po in purchases), 2)

    assert data["summary"]["total_inventory_value"] == expected_inv_value
    assert data["summary"]["total_units"] == expected_units
    assert data["summary"]["stock_health_pct"] == expected_health
    assert data["summary"]["avg_lead_time_days"] == expected_lead
    assert data["summary"]["total_purchase_spend"] == expected_spend

    assert data["status_breakdown"] == {
        "in_stock": {"count": len(expected_in), "units": sum(p["stock_qty"] for p in expected_in)},
        "low_stock": {"count": len(expected_low), "units": sum(p["stock_qty"] for p in expected_low)},
        "out_of_stock": {"count": len(expected_out), "units": sum(p["stock_qty"] for p in expected_out)},
    }

    # Category valuation sorted descending by total_value
    cat_vals = data["category_valuation"]
    assert len(cat_vals) == len({p["category"] for p in products})
    assert [c["total_value"] for c in cat_vals] == sorted(
        [c["total_value"] for c in cat_vals], reverse=True
    )
    assert round(sum(c["total_value"] for c in cat_vals), 2) == expected_inv_value

    # Purchase trend chronological ascending
    trend = data["purchase_trend"]
    assert len(trend) == 8
    assert [t["period"] for t in trend] == sorted(t["period"] for t in trend)
    assert round(sum(t["total_spend"] for t in trend), 2) == expected_spend
    assert sum(t["order_count"] for t in trend) == len(purchases)

    # Supplier performance sorted desc by total_spend with no Cartesian fan-out
    sup_perf = data["supplier_performance"]
    assert len(sup_perf) == len(suppliers)
    assert [s["total_spend"] for s in sup_perf] == sorted(
        [s["total_spend"] for s in sup_perf], reverse=True
    )
    assert round(sum(s["total_spend"] for s in sup_perf), 2) == expected_spend
    assert sum(s["order_count"] for s in sup_perf) == len(purchases)
    assert sum(s["product_count"] for s in sup_perf) == len(products)

    # Stock coverage returns bottom 6 ascending by fill_pct
    coverage = data["stock_coverage"]
    assert len(coverage) == 6
    assert [c["fill_pct"] for c in coverage] == sorted(c["fill_pct"] for c in coverage)
    assert coverage[0]["fill_pct"] == 0.0
    assert coverage[0]["status"] == "out_of_stock"


def test_analytics_range_and_category_filtering(client: TestClient):
    today = datetime.now(timezone.utc).date()
    d_recent = today.isoformat()
    d_mid = (today - timedelta(days=45)).isoformat()
    d_old = (today - timedelta(days=120)).isoformat()

    # Use a dedicated fresh category + product so range math is 100% isolated from seeded dates
    supplier = client.get("/api/suppliers").json()["items"][0]
    prod = client.post(
        "/api/products",
        json={
            "sku": "SKU-AN-9001",
            "name": "Telemetry Flow Meter",
            "category": "Instrumentation",
            "supplier_id": supplier["id"],
            "stock_qty": 10,
            "min_threshold": 15,
            "target_stock": 50,
            "unit_cost": 100.0,
            "bay_code": "A-02",
            "shelf_level": 2,
        },
    ).json()

    for idx, (pdate, qty, cost) in enumerate(
        [(d_recent, 2, 100.0), (d_mid, 3, 100.0), (d_old, 5, 100.0)], start=1
    ):
        res = client.post(
            "/api/purchase-records",
            json={
                "po_number": f"PO-AN-00{idx}",
                "product_id": prod["id"],
                "supplier_id": supplier["id"],
                "quantity": qty,
                "unit_cost": cost,
                "purchase_date": pdate,
            },
        )
        assert res.status_code == 201

    a_30 = client.get("/api/analytics?range=30d&category=Instrumentation").json()
    a_90 = client.get("/api/analytics?range=90d&category=Instrumentation").json()
    a_all = client.get("/api/analytics?range=all&category=Instrumentation").json()

    assert a_30["summary"]["total_purchase_spend"] == 200.0
    assert len(a_30["purchase_trend"]) == 1
    assert a_30["purchase_trend"][0]["period"] == d_recent

    assert a_90["summary"]["total_purchase_spend"] == 500.0
    assert [p["period"] for p in a_90["purchase_trend"]] == [d_mid, d_recent]

    assert a_all["summary"]["total_purchase_spend"] == 1000.0
    assert [p["period"] for p in a_all["purchase_trend"]] == [d_old, d_mid, d_recent]

    # Category filter scopes valuation, coverage, and status breakdown
    assert len(a_all["category_valuation"]) == 1
    assert a_all["category_valuation"][0]["category"] == "Instrumentation"
    # Stock started at 10 + (2 + 3 + 5) = 20 (> min_threshold 15 => in_stock)
    assert a_all["summary"]["total_units"] == 20
    assert a_all["summary"]["total_inventory_value"] == 2000.0
    assert a_all["summary"]["stock_health_pct"] == 100.0
    assert a_all["summary"]["avg_lead_time_days"] == float(supplier["lead_time_days"])
    assert len(a_all["stock_coverage"]) == 1
    assert a_all["stock_coverage"][0]["sku"] == "SKU-AN-9001"
    assert a_all["stock_coverage"][0]["fill_pct"] == 40.0
    assert "Instrumentation" in a_all["categories"]

    # Nonexistent category returns clean zeros and empty lists (200 OK)
    missing_cat = client.get("/api/analytics?category=NonexistentCategory")
    assert missing_cat.status_code == 200
    mc = missing_cat.json()
    assert mc["summary"]["total_inventory_value"] == 0.0
    assert mc["summary"]["stock_health_pct"] == 0.0
    assert mc["category_valuation"] == []
    assert mc["purchase_trend"] == []
    assert mc["stock_coverage"] == []

    # Invalid range parameter is rejected with 422
    assert client.get("/api/analytics?range=7d").status_code == 422


def test_analytics_realtime_recalculation_after_crud(client: TestClient):
    before = client.get("/api/analytics").json()

    # Pick an out-of-stock seeded product (SKU-11005: stock 0, min 10, target 35, unit_cost 64.0)
    prod = client.get("/api/products?search=SKU-11005").json()["items"][0]
    assert prod["stock_qty"] == 0

    # 1. Record a purchase of 25 units -> stock becomes 25 (in_stock), spend increases by 25 * 64 = 1600
    today_iso = datetime.now(timezone.utc).date().isoformat()
    po_res = client.post(
        "/api/purchase-records",
        json={
            "po_number": "PO-LIVE-001",
            "product_id": prod["id"],
            "supplier_id": prod["supplier_id"],
            "quantity": 25,
            "unit_cost": 64.0,
            "purchase_date": today_iso,
        },
    )
    assert po_res.status_code == 201

    after_po = client.get("/api/analytics").json()
    assert after_po["summary"]["total_units"] == before["summary"]["total_units"] + 25
    assert after_po["summary"]["total_inventory_value"] == round(
        before["summary"]["total_inventory_value"] + 25 * 64.0, 2
    )
    assert after_po["summary"]["total_purchase_spend"] == round(
        before["summary"]["total_purchase_spend"] + 1600.0, 2
    )
    assert after_po["status_breakdown"]["in_stock"]["count"] == (
        before["status_breakdown"]["in_stock"]["count"] + 1
    )
    assert after_po["status_breakdown"]["out_of_stock"]["count"] == (
        before["status_breakdown"]["out_of_stock"]["count"] - 1
    )
    assert after_po["summary"]["stock_health_pct"] > before["summary"]["stock_health_pct"]
    assert any(pt["period"] == today_iso for pt in after_po["purchase_trend"])

    # 2. Manually update product stock down to 5 (low_stock) via PUT /api/products/{id}
    upd = client.put(f"/api/products/{prod['id']}", json={"stock_qty": 5})
    assert upd.status_code == 200

    after_put = client.get("/api/analytics").json()
    assert after_put["summary"]["total_units"] == after_po["summary"]["total_units"] - 20
    assert after_put["summary"]["total_inventory_value"] == round(
        after_po["summary"]["total_inventory_value"] - 20 * 64.0, 2
    )
    assert after_put["status_breakdown"]["low_stock"]["count"] == (
        after_po["status_breakdown"]["low_stock"]["count"] + 1
    )
    assert after_put["status_breakdown"]["in_stock"]["count"] == (
        after_po["status_breakdown"]["in_stock"]["count"] - 1
    )


def test_analytics_empty_database_safety(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    # Initialize an isolated empty database without running seed_if_empty
    empty_db = tmp_path / "empty_inventory.db"
    monkeypatch.setenv("STOCX_DB_PATH", str(empty_db))
    init_db()

    # Use TestClient without triggering lifespan seeding (DB already initialized & empty)
    empty_client = TestClient(app)
    reg = empty_client.post(
        "/api/auth/register",
        json={
            "full_name": "Empty Test",
            "email": "empty@stocx.io",
            "password": "password123",
        },
    )
    assert reg.status_code == 201
    for query in ("", "?range=30d", "?range=90d&category=Automation"):
        res = empty_client.get(f"/api/analytics{query}")
        assert res.status_code == 200
        body = res.json()
        assert body["summary"] == {
            "total_inventory_value": 0.0,
            "total_units": 0,
            "stock_health_pct": 0.0,
            "avg_lead_time_days": 0.0,
            "total_purchase_spend": 0.0,
        }
        assert body["status_breakdown"] == {
            "in_stock": {"count": 0, "units": 0},
            "low_stock": {"count": 0, "units": 0},
            "out_of_stock": {"count": 0, "units": 0},
        }
        assert body["category_valuation"] == []
        assert body["purchase_trend"] == []
        assert body["supplier_performance"] == []
        assert body["stock_coverage"] == []
        assert body["categories"] == []


# ---------------------------------------------------------------------------
# Authentication & Session Lifecycle (/api/auth/*)
# ---------------------------------------------------------------------------


def test_auth_login_me_logout_flow(anon_client: TestClient):
    # Unauthenticated /me returns 401
    assert anon_client.get("/api/auth/me").status_code == 401

    # Wrong password returns 401 and does not set session cookie
    bad_login = anon_client.post(
        "/api/auth/login",
        json={"email": DEFAULT_ADMIN_EMAIL, "password": "wrong-password"},
    )
    assert bad_login.status_code == 401
    assert SESSION_COOKIE_NAME not in bad_login.cookies
    assert "invalid" in bad_login.json()["detail"].lower()

    # Valid seeded admin login returns 200, sets HttpOnly SameSite=Lax cookie & returns user
    ok_login = anon_client.post(
        "/api/auth/login",
        json={"email": DEFAULT_ADMIN_EMAIL.upper(), "password": DEFAULT_ADMIN_PASSWORD},
    )
    assert ok_login.status_code == 200
    body = ok_login.json()
    assert body["user"]["email"] == DEFAULT_ADMIN_EMAIL
    assert body["user"]["full_name"] == "Alex Rivera"
    assert body["user"]["role"] == "Operations Manager"
    assert isinstance(body["user"]["id"], int)

    set_cookie_header = ok_login.headers.get("set-cookie", "").lower()
    assert f"{SESSION_COOKIE_NAME}=" in set_cookie_header
    assert "httponly" in set_cookie_header
    assert "samesite=lax" in set_cookie_header

    # Authenticated /me returns matching user
    me_res = anon_client.get("/api/auth/me")
    assert me_res.status_code == 200
    assert me_res.json()["user"] == body["user"]

    # Logout deletes session and clears cookie
    logout_res = anon_client.post("/api/auth/logout")
    assert logout_res.status_code == 200
    assert anon_client.get("/api/auth/me").status_code == 401


def test_auth_register_validation_and_duplicate_conflict(anon_client: TestClient):
    # Validation rejections (invalid email, short password, blank name)
    for bad_payload in [
        {"full_name": "Jordan Patel", "email": "not-an-email", "password": "password123"},
        {"full_name": "Jordan Patel", "email": "jordan@stocx.io", "password": "123"},
        {"full_name": "   ", "email": "jordan@stocx.io", "password": "password123"},
    ]:
        assert anon_client.post("/api/auth/register", json=bad_payload).status_code == 422

    # Register new user -> 201 Created + active session cookie
    reg_res = anon_client.post(
        "/api/auth/register",
        json={
            "full_name": "Jordan Patel",
            "email": "Jordan.Patel@Stocx.io",
            "password": "secure-password",
            "role": "Warehouse Lead",
        },
    )
    assert reg_res.status_code == 201
    user = reg_res.json()["user"]
    assert user["full_name"] == "Jordan Patel"
    assert user["email"] == "jordan.patel@stocx.io"
    assert user["role"] == "Warehouse Lead"

    me_res = anon_client.get("/api/auth/me")
    assert me_res.status_code == 200
    assert me_res.json()["user"]["email"] == "jordan.patel@stocx.io"

    # Duplicate email (case-insensitive) -> 409 Conflict
    dup_res = anon_client.post(
        "/api/auth/register",
        json={
            "full_name": "Duplicate User",
            "email": "JORDAN.PATEL@STOCX.IO",
            "password": "another-password",
        },
    )
    assert dup_res.status_code == 409
    assert "already exists" in dup_res.json()["detail"].lower()

    # Log out and log back in with newly registered credentials
    assert anon_client.post("/api/auth/logout").status_code == 200
    assert anon_client.get("/api/auth/me").status_code == 401

    relogin = anon_client.post(
        "/api/auth/login",
        json={"email": "jordan.patel@stocx.io", "password": "secure-password"},
    )
    assert relogin.status_code == 200
    assert relogin.json()["user"]["id"] == user["id"]


def test_auth_expired_session_rejected(anon_client: TestClient):
    login_res = anon_client.post(
        "/api/auth/login",
        json={"email": DEFAULT_ADMIN_EMAIL, "password": DEFAULT_ADMIN_PASSWORD},
    )
    assert login_res.status_code == 200
    token = anon_client.cookies.get(SESSION_COOKIE_NAME)
    assert token

    # Backdate session expiry in SQLite to simulate expiration
    past_iso = (datetime.now(timezone.utc) - timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
    with db_transaction() as conn:
        conn.execute(
            "UPDATE sessions SET expires_at = ? WHERE token = ?",
            (past_iso, token),
        )

    assert anon_client.get("/api/auth/me").status_code == 401

    # Expired session row should be pruned
    with db_transaction() as conn:
        remaining = conn.execute(
            "SELECT COUNT(*) FROM sessions WHERE token = ?", (token,)
        ).fetchone()[0]
    assert remaining == 0


# ---------------------------------------------------------------------------
# Multi-Tenant Isolation, Health, Amount Reconciliation & Legacy Migration
# ---------------------------------------------------------------------------


def test_health_and_unauthenticated_data_routes_rejected(anon_client: TestClient):
    health = anon_client.get("/api/health")
    assert health.status_code == 200
    assert health.json() == {"status": "ok"}
    assert health.headers.get("cache-control") == "no-store"

    for method, path in [
        ("GET", "/api/dashboard/summary"),
        ("GET", "/api/analytics"),
        ("GET", "/api/products"),
        ("POST", "/api/products"),
        ("GET", "/api/suppliers"),
        ("POST", "/api/suppliers"),
        ("GET", "/api/purchase-records"),
        ("POST", "/api/purchase-records"),
    ]:
        res = anon_client.request(method, path)
        assert res.status_code == 401, f"{method} {path}"


def test_new_user_starts_with_zero_demo_data_and_full_reconciliation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    db_file = tmp_path / "isolation.db"
    monkeypatch.setenv("STOCX_DB_PATH", str(db_file))

    with TestClient(app) as user_a:
        reg_a = user_a.post(
            "/api/auth/register",
            json={
                "full_name": "User A",
                "email": "usera@example.com",
                "password": "password123",
            },
        )
        assert reg_a.status_code == 201

        # Brand-new account must have ZERO demo data
        assert user_a.get("/api/suppliers").json() == {"items": [], "total": 0}
        assert user_a.get("/api/products").json()["total"] == 0
        assert user_a.get("/api/purchase-records").json() == {"items": [], "total": 0}
        assert user_a.get("/api/dashboard/summary").json() == {
            "total_products": 0,
            "total_units": 0,
            "low_stock_count": 0,
            "out_of_stock_count": 0,
            "active_suppliers": 0,
            "total_inventory_value": 0.0,
            "total_purchases_value": 0.0,
        }

        # Create supplier -> product -> purchase -> edit -> delete -> verify every dollar & unit
        sup = user_a.post(
            "/api/suppliers",
            json={"name": "Apex Tech Systems", "lead_time_days": 5},
        )
        assert sup.status_code == 201
        sup_id = sup.json()["id"]

        prod = user_a.post(
            "/api/products",
            json={
                "sku": "SKU-10412",  # Same SKU as demo admin's product must be allowed!
                "name": "Precision Motor",
                "category": "Motion",
                "supplier_id": sup_id,
                "stock_qty": 3,
                "min_threshold": 5,
                "target_stock": 20,
                "unit_cost": 19.99,
                "bay_code": "A-01",
                "shelf_level": 1,
            },
        )
        assert prod.status_code == 201
        prod_id = prod.json()["id"]

        s1 = user_a.get("/api/dashboard/summary").json()
        assert s1["total_products"] == 1
        assert s1["total_units"] == 3
        assert s1["low_stock_count"] == 1
        assert s1["active_suppliers"] == 1
        assert s1["total_inventory_value"] == 59.97
        assert s1["total_purchases_value"] == 0.0

        # Record purchase (+7 units at $0.33 => total_cost = 2.31; stock = 10; inv_val = 10 * 19.99 = 199.90)
        today_iso = datetime.now(timezone.utc).date().isoformat()
        po = user_a.post(
            "/api/purchase-records",
            json={
                "po_number": "PO-2026-0101",
                "product_id": prod_id,
                "supplier_id": sup_id,
                "quantity": 7,
                "unit_cost": 0.33,
                "purchase_date": today_iso,
            },
        )
        assert po.status_code == 201
        po_id = po.json()["id"]
        assert po.json()["total_cost"] == 2.31

        s2 = user_a.get("/api/dashboard/summary").json()
        assert s2["total_units"] == 10
        assert s2["low_stock_count"] == 0
        assert s2["total_inventory_value"] == 199.90
        assert s2["total_purchases_value"] == 2.31

        a2 = user_a.get("/api/analytics").json()
        assert a2["summary"]["total_inventory_value"] == 199.90
        assert a2["summary"]["total_purchase_spend"] == 2.31
        assert a2["summary"]["total_units"] == 10

        # Delete purchase -> stock reverts to 3, inv_val reverts to 59.97, purchases revert to 0.0
        assert user_a.delete(f"/api/purchase-records/{po_id}").status_code == 200
        s3 = user_a.get("/api/dashboard/summary").json()
        assert s3["total_units"] == 3
        assert s3["low_stock_count"] == 1
        assert s3["total_inventory_value"] == 59.97
        assert s3["total_purchases_value"] == 0.0

        # Delete product & supplier -> returns to exact zeros
        assert user_a.delete(f"/api/products/{prod_id}").status_code == 200
        assert user_a.delete(f"/api/suppliers/{sup_id}").status_code == 200
        s4 = user_a.get("/api/dashboard/summary").json()
        assert s4["total_products"] == 0
        assert s4["total_units"] == 0
        assert s4["active_suppliers"] == 0
        assert s4["total_inventory_value"] == 0.0
        assert s4["total_purchases_value"] == 0.0


def test_cross_tenant_idor_protection(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db_file = tmp_path / "idor.db"
    monkeypatch.setenv("STOCX_DB_PATH", str(db_file))

    with TestClient(app) as user_a, TestClient(app) as user_b:
        user_a.post(
            "/api/auth/register",
            json={"full_name": "Alice", "email": "alice@example.com", "password": "password123"},
        )
        user_b.post(
            "/api/auth/register",
            json={"full_name": "Bob", "email": "bob@example.com", "password": "password123"},
        )

        sup_a = user_a.post("/api/suppliers", json={"name": "Alice Supplier"}).json()
        prod_a = user_a.post(
            "/api/products",
            json={
                "sku": "ALICE-01",
                "name": "Alice Item",
                "category": "CatA",
                "supplier_id": sup_a["id"],
                "stock_qty": 10,
                "min_threshold": 2,
                "target_stock": 20,
                "unit_cost": 50.0,
                "bay_code": "A-01",
                "shelf_level": 1,
            },
        ).json()
        po_a = user_a.post(
            "/api/purchase-records",
            json={
                "po_number": "PO-ALICE-1",
                "product_id": prod_a["id"],
                "supplier_id": sup_a["id"],
                "quantity": 5,
                "unit_cost": 50.0,
                "purchase_date": "2026-12-10",
            },
        ).json()

        # User B cannot read, update, delete, or FK-link any of User A's records
        assert user_b.get(f"/api/suppliers/{sup_a['id']}").status_code == 404
        assert user_b.put(f"/api/suppliers/{sup_a['id']}", json={"name": "Hacked"}).status_code == 404
        assert user_b.delete(f"/api/suppliers/{sup_a['id']}").status_code == 404

        assert user_b.get(f"/api/products/{prod_a['id']}").status_code == 404
        assert user_b.put(f"/api/products/{prod_a['id']}", json={"stock_qty": 999}).status_code == 404
        assert user_b.delete(f"/api/products/{prod_a['id']}").status_code == 404

        assert user_b.get(f"/api/purchase-records/{po_a['id']}").status_code == 404
        assert user_b.put(f"/api/purchase-records/{po_a['id']}", json={"quantity": 1}).status_code == 404
        assert user_b.delete(f"/api/purchase-records/{po_a['id']}").status_code == 404

        # Cross-tenant FK link attempt
        assert (
            user_b.post(
                "/api/products",
                json={
                    "sku": "BOB-01",
                    "name": "Bob Item",
                    "category": "CatB",
                    "supplier_id": sup_a["id"],
                    "stock_qty": 1,
                    "min_threshold": 1,
                    "target_stock": 10,
                    "unit_cost": 10.0,
                    "bay_code": "B-01",
                    "shelf_level": 1,
                },
            ).status_code
            == 404
        )


def test_legacy_schema_migration_preserves_data(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    legacy_db = tmp_path / "legacy.db"
    monkeypatch.setenv("STOCX_DB_PATH", str(legacy_db))

    conn = sqlite3.connect(str(legacy_db))
    conn.executescript(
        """
        CREATE TABLE suppliers (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT UNIQUE NOT NULL,
            contact_email TEXT,
            phone TEXT,
            lead_time_days INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
        );
        CREATE TABLE products (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            sku TEXT UNIQUE NOT NULL,
            name TEXT NOT NULL,
            category TEXT NOT NULL,
            supplier_id INTEGER NOT NULL,
            stock_qty INTEGER NOT NULL DEFAULT 0,
            min_threshold INTEGER NOT NULL DEFAULT 0,
            target_stock INTEGER NOT NULL,
            unit_cost REAL NOT NULL DEFAULT 0,
            bay_code TEXT NOT NULL,
            shelf_level INTEGER NOT NULL DEFAULT 1,
            updated_at TEXT NOT NULL,
            FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE RESTRICT
        );
        CREATE TABLE purchase_records (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            po_number TEXT UNIQUE NOT NULL,
            product_id INTEGER NOT NULL,
            supplier_id INTEGER NOT NULL,
            quantity INTEGER NOT NULL,
            unit_cost REAL NOT NULL,
            total_cost REAL NOT NULL,
            purchase_date TEXT NOT NULL,
            notes TEXT,
            created_at TEXT NOT NULL,
            FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE RESTRICT,
            FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE RESTRICT
        );
        CREATE TABLE stock_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            product_id INTEGER NOT NULL,
            change_amount INTEGER NOT NULL,
            resulting_qty INTEGER NOT NULL,
            reason TEXT NOT NULL,
            created_at TEXT NOT NULL,
            FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
        );
        INSERT INTO suppliers (name, lead_time_days, created_at) VALUES ('Legacy Vendor', 4, '2026-01-01T00:00:00Z');
        INSERT INTO products (sku, name, category, supplier_id, stock_qty, min_threshold, target_stock, unit_cost, bay_code, shelf_level, updated_at)
        VALUES ('LEG-001', 'Legacy Part', 'Hardware', 1, 15, 5, 30, 12.5, 'A-01', 1, '2026-01-01T00:00:00Z');
        INSERT INTO purchase_records (po_number, product_id, supplier_id, quantity, unit_cost, total_cost, purchase_date, created_at)
        VALUES ('PO-LEG-1', 1, 1, 15, 12.5, 187.5, '2026-01-01', '2026-01-01T00:00:00Z');
        """
    )
    conn.close()

    with TestClient(app) as migrated_client:
        login = migrated_client.post(
            "/api/auth/login",
            json={"email": DEFAULT_ADMIN_EMAIL, "password": DEFAULT_ADMIN_PASSWORD},
        )
        assert login.status_code == 200
        summary = migrated_client.get("/api/dashboard/summary").json()
        assert summary["total_products"] == 1
        assert summary["total_inventory_value"] == 187.5
        assert summary["total_purchases_value"] == 187.5
