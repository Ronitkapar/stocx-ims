"""SQLite database connection, schema initialization, and transaction helpers."""

from __future__ import annotations

import os
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Iterator

DEFAULT_DB_PATH = Path(__file__).resolve().parent / "inventory.db"


def get_db_path() -> Path:
    """Resolve the active SQLite database path (overrideable via STOCX_DB_PATH)."""
    env_path = os.environ.get("STOCX_DB_PATH")
    if env_path:
        return Path(env_path)
    return DEFAULT_DB_PATH


def utc_now_iso() -> str:
    """Return current UTC timestamp in ISO-8601 format."""
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def get_connection() -> sqlite3.Connection:
    """Open a SQLite connection with foreign keys and WAL enabled."""
    db_path = get_db_path()
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(
        str(db_path),
        isolation_level=None,
        check_same_thread=False,
    )
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    conn.execute("PRAGMA journal_mode = WAL;")
    conn.execute("PRAGMA busy_timeout = 5000;")
    return conn


@contextmanager
def db_session() -> Iterator[sqlite3.Connection]:
    """Yield a SQLite connection for read queries and close it cleanly."""
    conn = get_connection()
    try:
        yield conn
    finally:
        conn.close()


@contextmanager
def db_transaction() -> Iterator[sqlite3.Connection]:
    """Run a block inside an explicit IMMEDIATE SQLite transaction."""
    conn = get_connection()
    try:
        conn.execute("BEGIN IMMEDIATE;")
        yield conn
        conn.execute("COMMIT;")
    except Exception:
        if conn.in_transaction:
            conn.execute("ROLLBACK;")
        raise
    finally:
        conn.close()


SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS suppliers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE NOT NULL,
    contact_email TEXT,
    phone TEXT,
    lead_time_days INTEGER NOT NULL DEFAULT 0 CHECK (lead_time_days >= 0),
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sku TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    supplier_id INTEGER NOT NULL,
    stock_qty INTEGER NOT NULL DEFAULT 0 CHECK (stock_qty >= 0),
    min_threshold INTEGER NOT NULL DEFAULT 0 CHECK (min_threshold >= 0),
    target_stock INTEGER NOT NULL CHECK (target_stock > 0),
    unit_cost REAL NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
    bay_code TEXT NOT NULL,
    shelf_level INTEGER NOT NULL DEFAULT 1 CHECK (shelf_level BETWEEN 1 AND 3),
    updated_at TEXT NOT NULL,
    FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS purchase_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    po_number TEXT UNIQUE NOT NULL,
    product_id INTEGER NOT NULL,
    supplier_id INTEGER NOT NULL,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    unit_cost REAL NOT NULL CHECK (unit_cost >= 0),
    total_cost REAL NOT NULL CHECK (total_cost >= 0),
    purchase_date TEXT NOT NULL,
    notes TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE RESTRICT,
    FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS stock_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    product_id INTEGER NOT NULL,
    change_amount INTEGER NOT NULL,
    resulting_qty INTEGER NOT NULL,
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    full_name TEXT NOT NULL,
    email TEXT UNIQUE NOT NULL,
    role TEXT NOT NULL DEFAULT 'Operations Manager',
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_products_supplier_id ON products(supplier_id);
CREATE INDEX IF NOT EXISTS idx_products_category ON products(category);
CREATE INDEX IF NOT EXISTS idx_purchase_records_product_id ON purchase_records(product_id);
CREATE INDEX IF NOT EXISTS idx_purchase_records_supplier_id ON purchase_records(supplier_id);
CREATE INDEX IF NOT EXISTS idx_purchase_records_purchase_date ON purchase_records(purchase_date);
CREATE INDEX IF NOT EXISTS idx_stock_history_product_id ON stock_history(product_id);
CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
"""


def init_db() -> None:
    """Create normalized tables and indexes if they do not exist."""
    with db_session() as conn:
        conn.executescript(SCHEMA_SQL)
        # Ensure foreign keys remain active after executescript
        conn.execute("PRAGMA foreign_keys = ON;")


def query_analytics(
    conn: sqlite3.Connection,
    range_window: str = "all",
    category: str | None = None,
) -> dict:
    """Compute live inventory, procurement, supplier, and coverage analytics directly in SQL."""
    cutoff_date: str | None = None
    if range_window == "30d":
        cutoff_date = (datetime.now(timezone.utc).date() - timedelta(days=30)).isoformat()
    elif range_window == "90d":
        cutoff_date = (datetime.now(timezone.utc).date() - timedelta(days=90)).isoformat()

    cat = category.strip() if category and category.strip() else None

    # 1 & 2. Summary metrics & status breakdown from products
    status_rows = conn.execute(
        """
        SELECT
            CASE
                WHEN p.stock_qty <= 0 THEN 'out_of_stock'
                WHEN p.stock_qty <= p.min_threshold THEN 'low_stock'
                ELSE 'in_stock'
            END AS status_bucket,
            COUNT(p.id) AS product_count,
            COALESCE(SUM(p.stock_qty), 0) AS total_units,
            COALESCE(ROUND(SUM(p.stock_qty * p.unit_cost), 2), 0.0) AS total_value
        FROM products p
        WHERE (? IS NULL OR p.category = ?)
        GROUP BY status_bucket
        """,
        (cat, cat),
    ).fetchall()

    breakdown: dict[str, dict[str, int]] = {
        "in_stock": {"count": 0, "units": 0},
        "low_stock": {"count": 0, "units": 0},
        "out_of_stock": {"count": 0, "units": 0},
    }
    total_products = 0
    total_units = 0
    total_inventory_value = 0.0
    for row in status_rows:
        bucket = row["status_bucket"]
        count = int(row["product_count"])
        units = int(row["total_units"])
        if bucket in breakdown:
            breakdown[bucket]["count"] = count
            breakdown[bucket]["units"] = units
        total_products += count
        total_units += units
        total_inventory_value += float(row["total_value"])

    total_inventory_value = round(total_inventory_value, 2)
    stock_health_pct = (
        round((breakdown["in_stock"]["count"] / total_products) * 100.0, 1)
        if total_products > 0
        else 0.0
    )

    if cat is None:
        avg_lead_time_days = float(
            conn.execute(
                "SELECT COALESCE(ROUND(AVG(lead_time_days), 1), 0.0) FROM suppliers"
            ).fetchone()[0]
        )
    else:
        avg_lead_time_days = float(
            conn.execute(
                """
                SELECT COALESCE(ROUND(AVG(lead_time_days), 1), 0.0)
                FROM suppliers
                WHERE id IN (
                    SELECT DISTINCT supplier_id
                    FROM products
                    WHERE category = ?
                )
                """,
                (cat,),
            ).fetchone()[0]
        )

    total_purchase_spend = float(
        conn.execute(
            """
            SELECT COALESCE(ROUND(SUM(pr.total_cost), 2), 0.0)
            FROM purchase_records pr
            JOIN products p ON p.id = pr.product_id
            WHERE (? IS NULL OR pr.purchase_date >= ?)
              AND (? IS NULL OR p.category = ?)
            """,
            (cutoff_date, cutoff_date, cat, cat),
        ).fetchone()[0]
    )

    # 3. Category valuation sorted descending by total_value
    category_rows = conn.execute(
        """
        SELECT
            p.category,
            COUNT(p.id) AS product_count,
            COALESCE(SUM(p.stock_qty), 0) AS total_units,
            COALESCE(ROUND(SUM(p.stock_qty * p.unit_cost), 2), 0.0) AS total_value
        FROM products p
        WHERE (? IS NULL OR p.category = ?)
        GROUP BY p.category
        ORDER BY total_value DESC, p.category ASC
        """,
        (cat, cat),
    ).fetchall()

    # 4. Chronological purchase trend filtered by range & category
    trend_rows = conn.execute(
        """
        SELECT
            pr.purchase_date AS period,
            COALESCE(ROUND(SUM(pr.total_cost), 2), 0.0) AS total_spend,
            COALESCE(SUM(pr.quantity), 0) AS total_units,
            COUNT(pr.id) AS order_count
        FROM purchase_records pr
        JOIN products p ON p.id = pr.product_id
        WHERE (? IS NULL OR pr.purchase_date >= ?)
          AND (? IS NULL OR p.category = ?)
        GROUP BY pr.purchase_date
        ORDER BY pr.purchase_date ASC
        """,
        (cutoff_date, cutoff_date, cat, cat),
    ).fetchall()

    # 5. Supplier performance using CTEs to prevent products x purchase_records fan-out
    supplier_rows = conn.execute(
        """
        WITH prod_counts AS (
            SELECT supplier_id, COUNT(id) AS product_count
            FROM products
            WHERE (? IS NULL OR category = ?)
            GROUP BY supplier_id
        ),
        purchase_agg AS (
            SELECT
                pr.supplier_id,
                COALESCE(ROUND(SUM(pr.total_cost), 2), 0.0) AS total_spend,
                COUNT(pr.id) AS order_count
            FROM purchase_records pr
            JOIN products p ON p.id = pr.product_id
            WHERE (? IS NULL OR pr.purchase_date >= ?)
              AND (? IS NULL OR p.category = ?)
            GROUP BY pr.supplier_id
        )
        SELECT
            s.id AS supplier_id,
            s.name AS supplier_name,
            COALESCE(pa.total_spend, 0.0) AS total_spend,
            COALESCE(pa.order_count, 0) AS order_count,
            COALESCE(pc.product_count, 0) AS product_count,
            s.lead_time_days
        FROM suppliers s
        LEFT JOIN prod_counts pc ON pc.supplier_id = s.id
        LEFT JOIN purchase_agg pa ON pa.supplier_id = s.id
        WHERE (? IS NULL OR COALESCE(pc.product_count, 0) > 0 OR COALESCE(pa.order_count, 0) > 0)
        ORDER BY total_spend DESC, s.name ASC
        """,
        (cat, cat, cutoff_date, cutoff_date, cat, cat, cat),
    ).fetchall()

    # 6. Bottom 6 products sorted ascending by fill ratio
    coverage_rows = conn.execute(
        """
        SELECT
            p.id,
            p.sku,
            p.name,
            p.bay_code,
            p.stock_qty,
            p.min_threshold,
            p.target_stock,
            CASE
                WHEN p.target_stock > 0
                THEN ROUND((CAST(p.stock_qty AS REAL) * 100.0) / p.target_stock, 1)
                ELSE 0.0
            END AS fill_pct
        FROM products p
        WHERE (? IS NULL OR p.category = ?)
        ORDER BY
            CASE
                WHEN p.target_stock > 0
                THEN CAST(p.stock_qty AS REAL) / p.target_stock
                ELSE 0.0
            END ASC,
            p.stock_qty ASC,
            p.sku ASC
        LIMIT 6
        """,
        (cat, cat),
    ).fetchall()

    # Distinct categories across all products for filter dropdown continuity
    category_list = [
        r["category"]
        for r in conn.execute(
            "SELECT DISTINCT category FROM products ORDER BY category ASC"
        ).fetchall()
    ]

    return {
        "summary": {
            "total_inventory_value": total_inventory_value,
            "total_units": total_units,
            "stock_health_pct": stock_health_pct,
            "avg_lead_time_days": round(avg_lead_time_days, 1),
            "total_purchase_spend": round(total_purchase_spend, 2),
        },
        "status_breakdown": breakdown,
        "category_valuation": [
            {
                "category": r["category"],
                "product_count": int(r["product_count"]),
                "total_units": int(r["total_units"]),
                "total_value": round(float(r["total_value"]), 2),
            }
            for r in category_rows
        ],
        "purchase_trend": [
            {
                "period": r["period"],
                "total_spend": round(float(r["total_spend"]), 2),
                "total_units": int(r["total_units"]),
                "order_count": int(r["order_count"]),
            }
            for r in trend_rows
        ],
        "supplier_performance": [
            {
                "supplier_id": int(r["supplier_id"]),
                "supplier_name": r["supplier_name"],
                "total_spend": round(float(r["total_spend"]), 2),
                "order_count": int(r["order_count"]),
                "product_count": int(r["product_count"]),
                "lead_time_days": int(r["lead_time_days"]),
            }
            for r in supplier_rows
        ],
        "stock_coverage": [
            {
                "id": int(r["id"]),
                "sku": r["sku"],
                "name": r["name"],
                "bay_code": r["bay_code"],
                "stock_qty": int(r["stock_qty"]),
                "min_threshold": int(r["min_threshold"]),
                "target_stock": int(r["target_stock"]),
                "fill_pct": round(float(r["fill_pct"]), 1),
            }
            for r in coverage_rows
        ],
        "categories": category_list,
    }
