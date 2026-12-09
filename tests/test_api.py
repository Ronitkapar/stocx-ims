"""Comprehensive Pytest suite for STOCX FastAPI + SQLite Inventory Management System."""

from __future__ import annotations

import sys
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

import pytest
from fastapi.testclient import TestClient

from backend.main import app
from backend.seed import seed_if_empty


@pytest.fixture()
def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """Provide a TestClient backed by a fresh, isolated temporary SQLite database."""
    db_file = tmp_path / "test_inventory.db"
    monkeypatch.setenv("STOCX_DB_PATH", str(db_file))
    with TestClient(app) as test_client:
        yield test_client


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

    purchases = client.get("/api/purchase-records").json()["items"]
    expected_total = round(sum(po["total_cost"] for po in purchases), 2)
    assert summary["total_purchases_value"] == expected_total


def test_static_frontend_and_api_404(client: TestClient):
    root = client.get("/")
    assert root.status_code == 200
    assert "STOCX" in root.text
    assert 'type="importmap"' in root.text

    scene_js = client.get("/js/scene3d.js")
    assert scene_js.status_code == 200
    assert "WarehouseScene3D" in scene_js.text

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
