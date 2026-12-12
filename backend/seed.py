"""Idempotent realistic industrial/electronics seed data for STOCX."""

from __future__ import annotations

from backend.auth import hash_password
from backend.database import db_transaction, utc_now_iso

DEFAULT_ADMIN_EMAIL = "admin@stocx.io"
DEFAULT_ADMIN_PASSWORD = "admin123"
DEFAULT_ADMIN_NAME = "Alex Rivera"
DEFAULT_ADMIN_ROLE = "Operations Manager"

SEED_SUPPLIERS = [
    (
        "Apex Tech Systems",
        "orders@apextech-sys.com",
        "+1 (408) 555-0142",
        5,
        "2026-09-12T08:30:00Z",
    ),
    (
        "VoltEnergy Ltd",
        "supply@voltenergy.io",
        "+44 20 7946 0821",
        7,
        "2026-09-14T10:15:00Z",
    ),
    (
        "MetalCraft Corp",
        "procurement@metalcraft-corp.com",
        "+1 (312) 555-0198",
        10,
        "2026-09-18T14:20:00Z",
    ),
    (
        "MicroCircuits Inc",
        "sales@microcircuits.co",
        "+1 (512) 555-0164",
        4,
        "2026-09-21T09:45:00Z",
    ),
    (
        "NordLink Logistics",
        "dispatch@nordlink-ops.eu",
        "+46 8 555 0139",
        6,
        "2026-09-25T11:00:00Z",
    ),
]

# (sku, name, category, supplier_name, stock_qty, min_threshold, target_stock, unit_cost, bay_code, shelf_level, updated_at)
SEED_PRODUCTS = [
    (
        "SKU-10412",
        "24V Industrial PLC Controller",
        "Automation",
        "Apex Tech Systems",
        42,
        15,
        60,
        245.00,
        "A-01",
        1,
        "2026-11-28T09:15:00Z",
    ),
    (
        "SKU-10518",
        "LiFePO4 48V Rack Battery Pack",
        "Power Systems",
        "VoltEnergy Ltd",
        18,
        10,
        30,
        680.00,
        "A-02",
        1,
        "2026-11-29T11:40:00Z",
    ),
    (
        "SKU-10604",
        "CNC Aluminum Enclosure 300mm",
        "Enclosures",
        "MetalCraft Corp",
        95,
        25,
        120,
        48.50,
        "A-03",
        2,
        "2026-11-30T15:10:00Z",
    ),
    (
        "SKU-10722",
        "ARM Cortex-M7 Control Module",
        "Semiconductors",
        "MicroCircuits Inc",
        140,
        40,
        180,
        34.25,
        "A-04",
        3,
        "2026-12-01T13:05:00Z",
    ),
    (
        "SKU-10815",
        "Brushless Servo Motor 750W",
        "Motion Control",
        "Apex Tech Systems",
        26,
        12,
        40,
        312.00,
        "B-01",
        1,
        "2026-12-02T10:30:00Z",
    ),
    (
        "SKU-10889",
        "DIN-Rail 480W Power Supply",
        "Power Systems",
        "VoltEnergy Ltd",
        9,
        15,
        45,
        118.00,
        "B-02",
        2,
        "2026-12-03T16:45:00Z",
    ),
    (
        "SKU-10910",
        "Stainless M6 Flange Bolt Kit",
        "Fasteners",
        "MetalCraft Corp",
        210,
        50,
        250,
        14.75,
        "B-03",
        3,
        "2026-12-04T08:20:00Z",
    ),
    (
        "SKU-10924",
        "Optical Safety Curtain Sensor",
        "Sensors",
        "MicroCircuits Inc",
        12,
        20,
        50,
        189.00,
        "B-04",
        2,
        "2026-12-05T14:50:00Z",
    ),
    (
        "SKU-11005",
        "Shielded Cat6A Flex Cable 50m",
        "Cabling",
        "NordLink Logistics",
        0,
        10,
        35,
        64.00,
        "C-01",
        1,
        "2026-12-06T09:00:00Z",
    ),
    (
        "SKU-11048",
        "Industrial Managed 8-Port Switch",
        "Automation",
        "Apex Tech Systems",
        6,
        10,
        25,
        275.00,
        "C-02",
        2,
        "2026-12-07T11:25:00Z",
    ),
    (
        "SKU-11102",
        "Thermal Interface Pad Roll",
        "Semiconductors",
        "NordLink Logistics",
        64,
        20,
        80,
        22.50,
        "C-03",
        3,
        "2026-12-08T10:10:00Z",
    ),
    (
        "SKU-11190",
        "Heavy-Duty Linear Guide Rail",
        "Motion Control",
        "MetalCraft Corp",
        0,
        8,
        24,
        156.00,
        "C-04",
        1,
        "2026-12-08T17:30:00Z",
    ),
]

# (po_number, sku, supplier_name, quantity, unit_cost, purchase_date, notes, created_at)
SEED_PURCHASES = [
    (
        "PO-2026-0101",
        "SKU-10412",
        "Apex Tech Systems",
        30,
        245.00,
        "2026-10-18",
        "Q4 assembly line restock",
        "2026-10-18T09:10:00Z",
    ),
    (
        "PO-2026-0102",
        "SKU-10518",
        "VoltEnergy Ltd",
        18,
        680.00,
        "2026-10-24",
        "Rack energy backup replenishment",
        "2026-10-24T11:30:00Z",
    ),
    (
        "PO-2026-0103",
        "SKU-10604",
        "MetalCraft Corp",
        60,
        48.50,
        "2026-11-02",
        "Standard enclosure batch delivery",
        "2026-11-02T14:05:00Z",
    ),
    (
        "PO-2026-0104",
        "SKU-10722",
        "MicroCircuits Inc",
        100,
        34.25,
        "2026-11-09",
        "Controller board production lot",
        "2026-11-09T10:00:00Z",
    ),
    (
        "PO-2026-0105",
        "SKU-10815",
        "Apex Tech Systems",
        20,
        312.00,
        "2026-11-15",
        "Servo motor reserve stock",
        "2026-11-15T15:20:00Z",
    ),
    (
        "PO-2026-0106",
        "SKU-10910",
        "MetalCraft Corp",
        150,
        14.75,
        "2026-11-21",
        "Bulk stainless hardware kits",
        "2026-11-21T08:45:00Z",
    ),
    (
        "PO-2026-0107",
        "SKU-10924",
        "MicroCircuits Inc",
        12,
        189.00,
        "2026-11-27",
        "Partial shipment from vendor",
        "2026-11-27T13:15:00Z",
    ),
    (
        "PO-2026-0108",
        "SKU-11102",
        "NordLink Logistics",
        40,
        22.50,
        "2026-12-03",
        "Thermal consumables restock",
        "2026-12-03T16:00:00Z",
    ),
]


def seed_if_empty() -> bool:
    """Populate default admin user and realistic sample data idempotently for the demo account."""
    with db_transaction() as conn:
        seeded_admin = False
        admin_row = conn.execute(
            "SELECT id FROM users WHERE LOWER(email) = ?",
            (DEFAULT_ADMIN_EMAIL,),
        ).fetchone()
        if admin_row is None:
            cur = conn.execute(
                """
                INSERT INTO users (full_name, email, role, password_hash, created_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (
                    DEFAULT_ADMIN_NAME,
                    DEFAULT_ADMIN_EMAIL,
                    DEFAULT_ADMIN_ROLE,
                    hash_password(DEFAULT_ADMIN_PASSWORD),
                    utc_now_iso(),
                ),
            )
            admin_id = int(cur.lastrowid)
            seeded_admin = True
        else:
            admin_id = int(admin_row["id"])

        meta_row = conn.execute(
            "SELECT value FROM app_meta WHERE key = 'demo_seeded'"
        ).fetchone()
        if meta_row is not None and meta_row["value"] == "1":
            return seeded_admin

        supplier_count = conn.execute(
            "SELECT COUNT(*) FROM suppliers WHERE user_id = ?", (admin_id,)
        ).fetchone()[0]
        product_count = conn.execute(
            "SELECT COUNT(*) FROM products WHERE user_id = ?", (admin_id,)
        ).fetchone()[0]
        if supplier_count > 0 or product_count > 0:
            conn.execute(
                "INSERT OR IGNORE INTO app_meta (key, value) VALUES ('demo_seeded', '1')"
            )
            return seeded_admin

        supplier_ids: dict[str, int] = {}
        for name, email, phone, lead_time, created_at in SEED_SUPPLIERS:
            cur = conn.execute(
                """
                INSERT INTO suppliers (user_id, name, contact_email, phone, lead_time_days, created_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (admin_id, name, email, phone, lead_time, created_at),
            )
            supplier_ids[name] = int(cur.lastrowid)

        po_qty_by_sku: dict[str, int] = {}
        for _po_number, sku, _sup, quantity, _cost, _date, _notes, _created in SEED_PURCHASES:
            po_qty_by_sku[sku] = po_qty_by_sku.get(sku, 0) + quantity

        product_ids: dict[str, int] = {}
        running_qty: dict[str, int] = {}
        for (
            sku,
            name,
            category,
            supplier_name,
            stock_qty,
            min_threshold,
            target_stock,
            unit_cost,
            bay_code,
            shelf_level,
            updated_at,
        ) in SEED_PRODUCTS:
            cur = conn.execute(
                """
                INSERT INTO products (
                    user_id, sku, name, category, supplier_id, stock_qty,
                    min_threshold, target_stock, unit_cost,
                    bay_code, shelf_level, updated_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    admin_id,
                    sku,
                    name,
                    category,
                    supplier_ids[supplier_name],
                    stock_qty,
                    min_threshold,
                    target_stock,
                    unit_cost,
                    bay_code,
                    shelf_level,
                    updated_at,
                ),
            )
            pid = int(cur.lastrowid)
            product_ids[sku] = pid
            opening_qty = stock_qty - po_qty_by_sku.get(sku, 0)
            running_qty[sku] = opening_qty

            if opening_qty > 0:
                conn.execute(
                    """
                    INSERT INTO stock_history (product_id, change_amount, resulting_qty, reason, created_at)
                    VALUES (?, ?, ?, ?, ?)
                    """,
                    (pid, opening_qty, opening_qty, "Opening Inventory Audit", "2026-10-01T08:00:00Z"),
                )

        for (
            po_number,
            sku,
            supplier_name,
            quantity,
            unit_cost,
            purchase_date,
            notes,
            created_at,
        ) in SEED_PURCHASES:
            total_cost = round(quantity * unit_cost, 2)
            pid = product_ids[sku]
            sid = supplier_ids[supplier_name]
            running_qty[sku] += quantity
            conn.execute(
                """
                INSERT INTO purchase_records (
                    user_id, po_number, product_id, supplier_id, quantity,
                    unit_cost, total_cost, purchase_date, notes, created_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    admin_id,
                    po_number,
                    pid,
                    sid,
                    quantity,
                    unit_cost,
                    total_cost,
                    purchase_date,
                    notes,
                    created_at,
                ),
            )
            conn.execute(
                """
                INSERT INTO stock_history (product_id, change_amount, resulting_qty, reason, created_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (pid, quantity, running_qty[sku], po_number, created_at),
            )

        conn.execute(
            "INSERT OR IGNORE INTO app_meta (key, value) VALUES ('demo_seeded', '1')"
        )
        return True
