"""STOCX Inventory Management System — FastAPI application, REST API, and static frontend."""

from __future__ import annotations

import math
import os
import sqlite3
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal

from fastapi import Depends, FastAPI, HTTPException, Query, Request, Response, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from backend.auth import (
    SESSION_COOKIE_NAME,
    clear_session_cookie,
    create_session_row,
    hash_password,
    is_https_request,
    is_session_expired,
    set_session_cookie,
    verify_password,
)
from backend.database import db_session, db_transaction, init_db, query_analytics, utc_now_iso
from backend.models import (
    AnalyticsResponse,
    AnalyticsSummaryOut,
    CategoryValuationOut,
    DashboardSummaryOut,
    DeleteResponse,
    LoginRequest,
    LogoutResponse,
    ProductCreate,
    ProductDetailOut,
    ProductListResponse,
    ProductOut,
    ProductUpdate,
    PurchaseListResponse,
    PurchaseRecordCreate,
    PurchaseRecordOut,
    PurchaseRecordUpdate,
    PurchaseTrendPointOut,
    RegisterRequest,
    StatusBreakdownOut,
    StatusBucketOut,
    StockCoverageItemOut,
    StockHistoryOut,
    SupplierCreate,
    SupplierListResponse,
    SupplierOut,
    SupplierPerformanceOut,
    SupplierUpdate,
    UserOut,
    UserResponse,
    compute_stock_status,
)
from backend.seed import seed_if_empty

PROJECT_ROOT = Path(__file__).resolve().parent.parent
FRONTEND_DIR = PROJECT_ROOT / "frontend"


@asynccontextmanager
async def lifespan(_app: FastAPI):
    init_db()
    seed_if_empty()
    yield


app = FastAPI(
    title="STOCX Inventory Management System",
    version="1.0.0",
    lifespan=lifespan,
)

_cors_origins = [
    origin.strip()
    for origin in os.environ.get("STOCX_CORS_ORIGINS", "").split(",")
    if origin.strip()
]
if _cors_origins:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=_cors_origins,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )


@app.middleware("http")
async def add_api_cache_headers(request: Request, call_next):
    response = await call_next(request)
    if request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store"
    return response


@app.get("/api/health")
def health_check() -> dict[str, str]:
    with db_session() as conn:
        conn.execute("SELECT 1").fetchone()
    return {"status": "ok"}


# ---------------------------------------------------------------------------
# Row Mappers & Query Helpers
# ---------------------------------------------------------------------------


def _row_to_supplier(row: sqlite3.Row) -> SupplierOut:
    return SupplierOut(
        id=row["id"],
        name=row["name"],
        contact_email=row["contact_email"],
        phone=row["phone"],
        lead_time_days=row["lead_time_days"],
        product_count=row["product_count"],
        created_at=row["created_at"],
    )


def _row_to_product(row: sqlite3.Row) -> ProductOut:
    return ProductOut(
        id=row["id"],
        sku=row["sku"],
        name=row["name"],
        category=row["category"],
        supplier_id=row["supplier_id"],
        supplier_name=row["supplier_name"],
        stock_qty=row["stock_qty"],
        min_threshold=row["min_threshold"],
        target_stock=row["target_stock"],
        unit_cost=round(float(row["unit_cost"]), 2),
        bay_code=row["bay_code"],
        shelf_level=row["shelf_level"],
        status=compute_stock_status(row["stock_qty"], row["min_threshold"]),
        updated_at=row["updated_at"],
    )


def _row_to_purchase(row: sqlite3.Row) -> PurchaseRecordOut:
    return PurchaseRecordOut(
        id=row["id"],
        po_number=row["po_number"],
        product_id=row["product_id"],
        product_name=row["product_name"],
        sku=row["sku"],
        supplier_id=row["supplier_id"],
        supplier_name=row["supplier_name"],
        quantity=row["quantity"],
        unit_cost=round(float(row["unit_cost"]), 2),
        total_cost=round(float(row["total_cost"]), 2),
        purchase_date=row["purchase_date"],
        notes=row["notes"],
        created_at=row["created_at"],
    )


def _fetch_product(conn: sqlite3.Connection, product_id: int, user_id: int) -> sqlite3.Row | None:
    return conn.execute(
        """
        SELECT p.*, s.name AS supplier_name
        FROM products p
        JOIN suppliers s ON s.id = p.supplier_id
        WHERE p.id = ? AND p.user_id = ? AND s.user_id = ?
        """,
        (product_id, user_id, user_id),
    ).fetchone()


def _fetch_supplier(conn: sqlite3.Connection, supplier_id: int, user_id: int) -> sqlite3.Row | None:
    return conn.execute(
        """
        SELECT s.*, COUNT(p.id) AS product_count
        FROM suppliers s
        LEFT JOIN products p ON p.supplier_id = s.id AND p.user_id = s.user_id
        WHERE s.id = ? AND s.user_id = ?
        GROUP BY s.id
        """,
        (supplier_id, user_id),
    ).fetchone()


def _fetch_purchase(conn: sqlite3.Connection, record_id: int, user_id: int) -> sqlite3.Row | None:
    return conn.execute(
        """
        SELECT pr.*, p.name AS product_name, p.sku AS sku, s.name AS supplier_name
        FROM purchase_records pr
        JOIN products p ON p.id = pr.product_id
        JOIN suppliers s ON s.id = pr.supplier_id
        WHERE pr.id = ? AND pr.user_id = ?
        """,
        (record_id, user_id),
    ).fetchone()


def _get_authenticated_user(
    conn: sqlite3.Connection, token: str | None
) -> UserOut | None:
    if not token:
        return None
    row = conn.execute(
        """
        SELECT u.id, u.full_name, u.email, u.role, s.token, s.expires_at
        FROM sessions s
        JOIN users u ON u.id = s.user_id
        WHERE s.token = ?
        """,
        (token,),
    ).fetchone()
    if row is None:
        return None
    if is_session_expired(row["expires_at"]):
        conn.execute("DELETE FROM sessions WHERE token = ?", (token,))
        return None
    return UserOut(
        id=int(row["id"]),
        full_name=row["full_name"],
        email=row["email"],
        role=row["role"],
    )


def require_current_user(request: Request) -> UserOut:
    token = request.cookies.get(SESSION_COOKIE_NAME)
    if not token:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required.",
        )

    with db_transaction() as conn:
        user = _get_authenticated_user(conn, token)

    if user is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Session expired or invalid.",
        )
    return user


# ---------------------------------------------------------------------------
# Authentication (/api/auth/*)
# ---------------------------------------------------------------------------


@app.post("/api/auth/login", response_model=UserResponse)
def login_user(payload: LoginRequest, request: Request, response: Response) -> UserResponse:
    now = utc_now_iso()
    with db_transaction() as conn:
        user_row = conn.execute(
            """
            SELECT id, full_name, email, role, password_hash
            FROM users
            WHERE LOWER(email) = ?
            """,
            (payload.email,),
        ).fetchone()
        if user_row is None or not verify_password(
            payload.password, user_row["password_hash"]
        ):
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Invalid email or password.",
            )

        user_id = int(user_row["id"])
        conn.execute(
            "DELETE FROM sessions WHERE user_id = ? AND expires_at <= ?",
            (user_id, now),
        )
        token, _ = create_session_row(conn, user_id, now)

    set_session_cookie(response, token, secure=is_https_request(request))
    return UserResponse(
        user=UserOut(
            id=user_id,
            full_name=user_row["full_name"],
            email=user_row["email"],
            role=user_row["role"],
        )
    )


@app.post(
    "/api/auth/register",
    response_model=UserResponse,
    status_code=status.HTTP_201_CREATED,
)
def register_user(payload: RegisterRequest, request: Request, response: Response) -> UserResponse:
    now = utc_now_iso()
    role = payload.role or "Operations Manager"
    password_hash = hash_password(payload.password)

    with db_transaction() as conn:
        existing = conn.execute(
            "SELECT id FROM users WHERE LOWER(email) = ?", (payload.email,)
        ).fetchone()
        if existing is not None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"An account with email '{payload.email}' already exists.",
            )

        try:
            cur = conn.execute(
                """
                INSERT INTO users (full_name, email, role, password_hash, created_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (payload.full_name, payload.email, role, password_hash, now),
            )
        except sqlite3.IntegrityError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"An account with email '{payload.email}' already exists.",
            ) from exc

        user_id = int(cur.lastrowid)
        token, _ = create_session_row(conn, user_id, now)

    set_session_cookie(response, token, secure=is_https_request(request))
    return UserResponse(
        user=UserOut(
            id=user_id,
            full_name=payload.full_name,
            email=payload.email,
            role=role,
        )
    )


@app.get("/api/auth/me", response_model=UserResponse)
def get_current_user(current_user: UserOut = Depends(require_current_user)) -> UserResponse:
    return UserResponse(user=current_user)


@app.post("/api/auth/logout", response_model=LogoutResponse)
def logout_user(request: Request, response: Response) -> LogoutResponse:
    token = request.cookies.get(SESSION_COOKIE_NAME)
    if token:
        with db_transaction() as conn:
            conn.execute("DELETE FROM sessions WHERE token = ?", (token,))

    clear_session_cookie(response, secure=is_https_request(request))
    return LogoutResponse(message="Signed out successfully.")


# ---------------------------------------------------------------------------
# Dashboard Summary
# ---------------------------------------------------------------------------


@app.get("/api/dashboard/summary", response_model=DashboardSummaryOut)
def get_dashboard_summary(
    current_user: UserOut = Depends(require_current_user),
) -> DashboardSummaryOut:
    uid = current_user.id
    with db_session() as conn:
        prod_row = conn.execute(
            """
            SELECT
                COUNT(*) AS total_products,
                COALESCE(SUM(stock_qty), 0) AS total_units,
                COALESCE(SUM(CASE WHEN stock_qty <= min_threshold OR stock_qty <= 0 THEN 1 ELSE 0 END), 0) AS low_stock_count,
                COALESCE(SUM(CASE WHEN stock_qty <= 0 THEN 1 ELSE 0 END), 0) AS out_of_stock_count,
                COALESCE(ROUND(SUM(ROUND(stock_qty * unit_cost, 2)), 2), 0.0) AS total_inventory_value
            FROM products
            WHERE user_id = ?
            """,
            (uid,),
        ).fetchone()
        active_suppliers = conn.execute(
            "SELECT COUNT(*) FROM suppliers WHERE user_id = ?",
            (uid,),
        ).fetchone()[0]
        total_purchases_value = conn.execute(
            "SELECT COALESCE(ROUND(SUM(total_cost), 2), 0.0) FROM purchase_records WHERE user_id = ?",
            (uid,),
        ).fetchone()[0]

    return DashboardSummaryOut(
        total_products=int(prod_row["total_products"]),
        total_units=int(prod_row["total_units"]),
        low_stock_count=int(prod_row["low_stock_count"]),
        out_of_stock_count=int(prod_row["out_of_stock_count"]),
        active_suppliers=int(active_suppliers),
        total_inventory_value=round(float(prod_row["total_inventory_value"]), 2),
        total_purchases_value=round(float(total_purchases_value), 2),
    )


@app.get("/api/analytics", response_model=AnalyticsResponse)
def get_analytics(
    range_window: Literal["30d", "90d", "all"] = Query(default="all", alias="range"),
    category: str | None = Query(default=None),
    current_user: UserOut = Depends(require_current_user),
) -> AnalyticsResponse:
    with db_session() as conn:
        raw = query_analytics(
            conn,
            user_id=current_user.id,
            range_window=range_window,
            category=category,
        )

    return AnalyticsResponse(
        summary=AnalyticsSummaryOut(**raw["summary"]),
        status_breakdown=StatusBreakdownOut(
            in_stock=StatusBucketOut(**raw["status_breakdown"]["in_stock"]),
            low_stock=StatusBucketOut(**raw["status_breakdown"]["low_stock"]),
            out_of_stock=StatusBucketOut(**raw["status_breakdown"]["out_of_stock"]),
        ),
        category_valuation=[
            CategoryValuationOut(**row) for row in raw["category_valuation"]
        ],
        purchase_trend=[
            PurchaseTrendPointOut(**row) for row in raw["purchase_trend"]
        ],
        supplier_performance=[
            SupplierPerformanceOut(**row) for row in raw["supplier_performance"]
        ],
        stock_coverage=[
            StockCoverageItemOut(
                **row,
                status=compute_stock_status(row["stock_qty"], row["min_threshold"]),
            )
            for row in raw["stock_coverage"]
        ],
        categories=raw["categories"],
    )


# ---------------------------------------------------------------------------
# Products CRUD
# ---------------------------------------------------------------------------


@app.get("/api/products", response_model=ProductListResponse)
def list_products(
    search: str | None = Query(default=None),
    category: str | None = Query(default=None),
    supplier_id: int | None = Query(default=None, gt=0),
    stock_status: Literal["in_stock", "low_stock", "out_of_stock"] | None = Query(
        default=None, alias="status"
    ),
    page: int = Query(default=1, ge=1),
    limit: int = Query(default=10, ge=1, le=500),
    current_user: UserOut = Depends(require_current_user),
) -> ProductListResponse:
    uid = current_user.id
    clauses: list[str] = ["p.user_id = ?", "s.user_id = ?"]
    params: list[object] = [uid, uid]

    if search and search.strip():
        pattern = f"%{search.strip().lower()}%"
        clauses.append(
            "(LOWER(p.sku) LIKE ? OR LOWER(p.name) LIKE ? OR LOWER(p.category) LIKE ? "
            "OR LOWER(p.bay_code) LIKE ? OR LOWER(s.name) LIKE ?)"
        )
        params.extend([pattern, pattern, pattern, pattern, pattern])

    if category and category.strip():
        clauses.append("p.category = ?")
        params.append(category.strip())

    if supplier_id is not None:
        clauses.append("p.supplier_id = ?")
        params.append(supplier_id)

    if stock_status == "out_of_stock":
        clauses.append("p.stock_qty <= 0")
    elif stock_status == "low_stock":
        clauses.append("p.stock_qty > 0 AND p.stock_qty <= p.min_threshold")
    elif stock_status == "in_stock":
        clauses.append("p.stock_qty > p.min_threshold")

    where_sql = f"WHERE {' AND '.join(clauses)}"
    offset = (page - 1) * limit

    with db_session() as conn:
        total = int(
            conn.execute(
                f"""
                SELECT COUNT(*)
                FROM products p
                JOIN suppliers s ON s.id = p.supplier_id
                {where_sql}
                """,
                params,
            ).fetchone()[0]
        )
        rows = conn.execute(
            f"""
            SELECT p.*, s.name AS supplier_name
            FROM products p
            JOIN suppliers s ON s.id = p.supplier_id
            {where_sql}
            ORDER BY p.bay_code ASC, p.shelf_level ASC, p.id ASC
            LIMIT ? OFFSET ?
            """,
            [*params, limit, offset],
        ).fetchall()
        categories = [
            row[0]
            for row in conn.execute(
                "SELECT DISTINCT category FROM products WHERE user_id = ? ORDER BY category ASC",
                (uid,),
            ).fetchall()
        ]

    pages = max(1, math.ceil(total / limit)) if total > 0 else 1
    return ProductListResponse(
        items=[_row_to_product(r) for r in rows],
        total=total,
        page=page,
        limit=limit,
        pages=pages,
        categories=categories,
    )


@app.get("/api/products/{product_id}", response_model=ProductDetailOut)
def get_product(
    product_id: int,
    current_user: UserOut = Depends(require_current_user),
) -> ProductDetailOut:
    with db_session() as conn:
        row = _fetch_product(conn, product_id, current_user.id)
        if row is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Product with id {product_id} was not found.",
            )
        history_rows = conn.execute(
            """
            SELECT id, product_id, change_amount, resulting_qty, reason, created_at
            FROM stock_history
            WHERE product_id = ?
            ORDER BY created_at DESC, id DESC
            LIMIT 25
            """,
            (product_id,),
        ).fetchall()

    product = _row_to_product(row)
    history = [
        StockHistoryOut(
            id=h["id"],
            product_id=h["product_id"],
            change_amount=h["change_amount"],
            resulting_qty=h["resulting_qty"],
            reason=h["reason"],
            created_at=h["created_at"],
        )
        for h in history_rows
    ]
    return ProductDetailOut(**product.model_dump(), stock_history=history)


@app.post("/api/products", response_model=ProductOut, status_code=status.HTTP_201_CREATED)
def create_product(
    payload: ProductCreate,
    current_user: UserOut = Depends(require_current_user),
) -> ProductOut:
    uid = current_user.id
    now = utc_now_iso()
    with db_transaction() as conn:
        supplier = conn.execute(
            "SELECT id FROM suppliers WHERE id = ? AND user_id = ?",
            (payload.supplier_id, uid),
        ).fetchone()
        if supplier is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Supplier with id {payload.supplier_id} was not found.",
            )

        try:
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
                    uid,
                    payload.sku,
                    payload.name,
                    payload.category,
                    payload.supplier_id,
                    payload.stock_qty,
                    payload.min_threshold,
                    payload.target_stock,
                    payload.unit_cost,
                    payload.bay_code,
                    payload.shelf_level,
                    now,
                ),
            )
        except sqlite3.IntegrityError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"A product with SKU '{payload.sku}' already exists.",
            ) from exc

        product_id = int(cur.lastrowid)
        if payload.stock_qty > 0:
            conn.execute(
                """
                INSERT INTO stock_history (product_id, change_amount, resulting_qty, reason, created_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (product_id, payload.stock_qty, payload.stock_qty, "Initial Stock", now),
            )

        created = _fetch_product(conn, product_id, uid)
        assert created is not None
        return _row_to_product(created)


@app.put("/api/products/{product_id}", response_model=ProductOut)
def update_product(
    product_id: int,
    payload: ProductUpdate,
    current_user: UserOut = Depends(require_current_user),
) -> ProductOut:
    uid = current_user.id
    updates = payload.model_dump(exclude_unset=True)
    now = utc_now_iso()

    with db_transaction() as conn:
        existing = conn.execute(
            "SELECT * FROM products WHERE id = ? AND user_id = ?",
            (product_id, uid),
        ).fetchone()
        if existing is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Product with id {product_id} was not found.",
            )

        merged = {
            "sku": updates.get("sku", existing["sku"]),
            "name": updates.get("name", existing["name"]),
            "category": updates.get("category", existing["category"]),
            "supplier_id": updates.get("supplier_id", existing["supplier_id"]),
            "stock_qty": updates.get("stock_qty", existing["stock_qty"]),
            "min_threshold": updates.get("min_threshold", existing["min_threshold"]),
            "target_stock": updates.get("target_stock", existing["target_stock"]),
            "unit_cost": updates.get("unit_cost", existing["unit_cost"]),
            "bay_code": updates.get("bay_code", existing["bay_code"]),
            "shelf_level": updates.get("shelf_level", existing["shelf_level"]),
        }

        supplier = conn.execute(
            "SELECT id FROM suppliers WHERE id = ? AND user_id = ?",
            (merged["supplier_id"], uid),
        ).fetchone()
        if supplier is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Supplier with id {merged['supplier_id']} was not found.",
            )

        try:
            conn.execute(
                """
                UPDATE products
                SET sku = ?, name = ?, category = ?, supplier_id = ?, stock_qty = ?,
                    min_threshold = ?, target_stock = ?, unit_cost = ?,
                    bay_code = ?, shelf_level = ?, updated_at = ?
                WHERE id = ? AND user_id = ?
                """,
                (
                    merged["sku"],
                    merged["name"],
                    merged["category"],
                    merged["supplier_id"],
                    merged["stock_qty"],
                    merged["min_threshold"],
                    merged["target_stock"],
                    merged["unit_cost"],
                    merged["bay_code"],
                    merged["shelf_level"],
                    now,
                    product_id,
                    uid,
                ),
            )
        except sqlite3.IntegrityError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"A product with SKU '{merged['sku']}' already exists.",
            ) from exc

        old_qty = int(existing["stock_qty"])
        new_qty = int(merged["stock_qty"])
        if new_qty != old_qty:
            conn.execute(
                """
                INSERT INTO stock_history (product_id, change_amount, resulting_qty, reason, created_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (product_id, new_qty - old_qty, new_qty, "Manual Adjustment", now),
            )

        updated = _fetch_product(conn, product_id, uid)
        assert updated is not None
        return _row_to_product(updated)


@app.delete("/api/products/{product_id}", response_model=DeleteResponse)
def delete_product(
    product_id: int,
    current_user: UserOut = Depends(require_current_user),
) -> DeleteResponse:
    uid = current_user.id
    with db_transaction() as conn:
        existing = conn.execute(
            "SELECT id, sku FROM products WHERE id = ? AND user_id = ?",
            (product_id, uid),
        ).fetchone()
        if existing is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Product with id {product_id} was not found.",
            )

        linked_po_count = int(
            conn.execute(
                "SELECT COUNT(*) FROM purchase_records WHERE product_id = ? AND user_id = ?",
                (product_id, uid),
            ).fetchone()[0]
        )
        if linked_po_count > 0:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=(
                    f"Cannot delete product '{existing['sku']}' because it is linked to "
                    f"{linked_po_count} purchase record(s)."
                ),
            )

        try:
            conn.execute(
                "DELETE FROM products WHERE id = ? AND user_id = ?",
                (product_id, uid),
            )
        except sqlite3.IntegrityError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Cannot delete product '{existing['sku']}' because it has dependent records.",
            ) from exc

    return DeleteResponse(
        message=f"Product '{existing['sku']}' deleted successfully.",
        id=product_id,
    )


# ---------------------------------------------------------------------------
# Suppliers CRUD
# ---------------------------------------------------------------------------


@app.get("/api/suppliers", response_model=SupplierListResponse)
def list_suppliers(
    search: str | None = Query(default=None),
    current_user: UserOut = Depends(require_current_user),
) -> SupplierListResponse:
    uid = current_user.id
    clauses: list[str] = ["s.user_id = ?"]
    params: list[object] = [uid]

    if search and search.strip():
        pattern = f"%{search.strip().lower()}%"
        clauses.append(
            "(LOWER(s.name) LIKE ? OR LOWER(COALESCE(s.contact_email, '')) LIKE ? "
            "OR LOWER(COALESCE(s.phone, '')) LIKE ?)"
        )
        params.extend([pattern, pattern, pattern])

    where_sql = f"WHERE {' AND '.join(clauses)}"

    with db_session() as conn:
        rows = conn.execute(
            f"""
            SELECT s.*, COUNT(p.id) AS product_count
            FROM suppliers s
            LEFT JOIN products p ON p.supplier_id = s.id AND p.user_id = s.user_id
            {where_sql}
            GROUP BY s.id
            ORDER BY s.name ASC
            """,
            params,
        ).fetchall()

    items = [_row_to_supplier(r) for r in rows]
    return SupplierListResponse(items=items, total=len(items))


@app.get("/api/suppliers/{supplier_id}", response_model=SupplierOut)
def get_supplier(
    supplier_id: int,
    current_user: UserOut = Depends(require_current_user),
) -> SupplierOut:
    with db_session() as conn:
        row = _fetch_supplier(conn, supplier_id, current_user.id)
        if row is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Supplier with id {supplier_id} was not found.",
            )
    return _row_to_supplier(row)


@app.post("/api/suppliers", response_model=SupplierOut, status_code=status.HTTP_201_CREATED)
def create_supplier(
    payload: SupplierCreate,
    current_user: UserOut = Depends(require_current_user),
) -> SupplierOut:
    uid = current_user.id
    now = utc_now_iso()
    with db_transaction() as conn:
        try:
            cur = conn.execute(
                """
                INSERT INTO suppliers (user_id, name, contact_email, phone, lead_time_days, created_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (
                    uid,
                    payload.name,
                    payload.contact_email,
                    payload.phone,
                    payload.lead_time_days,
                    now,
                ),
            )
        except sqlite3.IntegrityError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"A supplier named '{payload.name}' already exists.",
            ) from exc

        supplier_id = int(cur.lastrowid)
        created = _fetch_supplier(conn, supplier_id, uid)
        assert created is not None
        return _row_to_supplier(created)


@app.put("/api/suppliers/{supplier_id}", response_model=SupplierOut)
def update_supplier(
    supplier_id: int,
    payload: SupplierUpdate,
    current_user: UserOut = Depends(require_current_user),
) -> SupplierOut:
    uid = current_user.id
    updates = payload.model_dump(exclude_unset=True)
    with db_transaction() as conn:
        existing = conn.execute(
            "SELECT * FROM suppliers WHERE id = ? AND user_id = ?",
            (supplier_id, uid),
        ).fetchone()
        if existing is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Supplier with id {supplier_id} was not found.",
            )

        merged = {
            "name": updates.get("name", existing["name"]),
            "contact_email": updates["contact_email"]
            if "contact_email" in updates
            else existing["contact_email"],
            "phone": updates["phone"] if "phone" in updates else existing["phone"],
            "lead_time_days": updates.get("lead_time_days", existing["lead_time_days"]),
        }

        try:
            conn.execute(
                """
                UPDATE suppliers
                SET name = ?, contact_email = ?, phone = ?, lead_time_days = ?
                WHERE id = ? AND user_id = ?
                """,
                (
                    merged["name"],
                    merged["contact_email"],
                    merged["phone"],
                    merged["lead_time_days"],
                    supplier_id,
                    uid,
                ),
            )
        except sqlite3.IntegrityError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"A supplier named '{merged['name']}' already exists.",
            ) from exc

        updated = _fetch_supplier(conn, supplier_id, uid)
        assert updated is not None
        return _row_to_supplier(updated)


@app.delete("/api/suppliers/{supplier_id}", response_model=DeleteResponse)
def delete_supplier(
    supplier_id: int,
    current_user: UserOut = Depends(require_current_user),
) -> DeleteResponse:
    uid = current_user.id
    with db_transaction() as conn:
        existing = conn.execute(
            "SELECT id, name FROM suppliers WHERE id = ? AND user_id = ?",
            (supplier_id, uid),
        ).fetchone()
        if existing is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Supplier with id {supplier_id} was not found.",
            )

        linked_products = int(
            conn.execute(
                "SELECT COUNT(*) FROM products WHERE supplier_id = ? AND user_id = ?",
                (supplier_id, uid),
            ).fetchone()[0]
        )
        linked_purchases = int(
            conn.execute(
                "SELECT COUNT(*) FROM purchase_records WHERE supplier_id = ? AND user_id = ?",
                (supplier_id, uid),
            ).fetchone()[0]
        )
        if linked_products > 0 or linked_purchases > 0:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=(
                    f"Cannot delete supplier '{existing['name']}' because it is referenced by "
                    f"{linked_products} product(s) and {linked_purchases} purchase record(s)."
                ),
            )

        try:
            conn.execute(
                "DELETE FROM suppliers WHERE id = ? AND user_id = ?",
                (supplier_id, uid),
            )
        except sqlite3.IntegrityError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Cannot delete supplier '{existing['name']}' because it has dependent records.",
            ) from exc

    return DeleteResponse(
        message=f"Supplier '{existing['name']}' deleted successfully.",
        id=supplier_id,
    )


# ---------------------------------------------------------------------------
# Purchase Records CRUD (Transactional Stock Management)
# ---------------------------------------------------------------------------


@app.get("/api/purchase-records", response_model=PurchaseListResponse)
def list_purchase_records(
    search: str | None = Query(default=None),
    supplier_id: int | None = Query(default=None, gt=0),
    product_id: int | None = Query(default=None, gt=0),
    current_user: UserOut = Depends(require_current_user),
) -> PurchaseListResponse:
    uid = current_user.id
    clauses: list[str] = ["pr.user_id = ?", "p.user_id = ?", "s.user_id = ?"]
    params: list[object] = [uid, uid, uid]

    if search and search.strip():
        pattern = f"%{search.strip().lower()}%"
        clauses.append(
            "(LOWER(pr.po_number) LIKE ? OR LOWER(p.name) LIKE ? OR LOWER(p.sku) LIKE ? "
            "OR LOWER(s.name) LIKE ? OR LOWER(COALESCE(pr.notes, '')) LIKE ?)"
        )
        params.extend([pattern, pattern, pattern, pattern, pattern])

    if supplier_id is not None:
        clauses.append("pr.supplier_id = ?")
        params.append(supplier_id)

    if product_id is not None:
        clauses.append("pr.product_id = ?")
        params.append(product_id)

    where_sql = f"WHERE {' AND '.join(clauses)}"

    with db_session() as conn:
        rows = conn.execute(
            f"""
            SELECT pr.*, p.name AS product_name, p.sku AS sku, s.name AS supplier_name
            FROM purchase_records pr
            JOIN products p ON p.id = pr.product_id
            JOIN suppliers s ON s.id = pr.supplier_id
            {where_sql}
            ORDER BY pr.purchase_date DESC, pr.id DESC
            """,
            params,
        ).fetchall()

    items = [_row_to_purchase(r) for r in rows]
    return PurchaseListResponse(items=items, total=len(items))


@app.get("/api/purchase-records/{record_id}", response_model=PurchaseRecordOut)
def get_purchase_record(
    record_id: int,
    current_user: UserOut = Depends(require_current_user),
) -> PurchaseRecordOut:
    with db_session() as conn:
        row = _fetch_purchase(conn, record_id, current_user.id)
        if row is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Purchase record with id {record_id} was not found.",
            )
    return _row_to_purchase(row)


@app.post(
    "/api/purchase-records",
    response_model=PurchaseRecordOut,
    status_code=status.HTTP_201_CREATED,
)
def create_purchase_record(
    payload: PurchaseRecordCreate,
    current_user: UserOut = Depends(require_current_user),
) -> PurchaseRecordOut:
    uid = current_user.id
    now = utc_now_iso()
    total_cost = round(payload.quantity * payload.unit_cost, 2)

    with db_transaction() as conn:
        product = conn.execute(
            "SELECT id, stock_qty FROM products WHERE id = ? AND user_id = ?",
            (payload.product_id, uid),
        ).fetchone()
        if product is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Product with id {payload.product_id} was not found.",
            )

        supplier = conn.execute(
            "SELECT id FROM suppliers WHERE id = ? AND user_id = ?",
            (payload.supplier_id, uid),
        ).fetchone()
        if supplier is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Supplier with id {payload.supplier_id} was not found.",
            )

        try:
            cur = conn.execute(
                """
                INSERT INTO purchase_records (
                    user_id, po_number, product_id, supplier_id, quantity,
                    unit_cost, total_cost, purchase_date, notes, created_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    uid,
                    payload.po_number,
                    payload.product_id,
                    payload.supplier_id,
                    payload.quantity,
                    payload.unit_cost,
                    total_cost,
                    payload.purchase_date,
                    payload.notes,
                    now,
                ),
            )
        except sqlite3.IntegrityError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"A purchase record with PO number '{payload.po_number}' already exists.",
            ) from exc

        record_id = int(cur.lastrowid)
        new_qty = int(product["stock_qty"]) + payload.quantity

        conn.execute(
            "UPDATE products SET stock_qty = ?, updated_at = ? WHERE id = ? AND user_id = ?",
            (new_qty, now, payload.product_id, uid),
        )
        conn.execute(
            """
            INSERT INTO stock_history (product_id, change_amount, resulting_qty, reason, created_at)
            VALUES (?, ?, ?, ?, ?)
            """,
            (payload.product_id, payload.quantity, new_qty, payload.po_number, now),
        )

        created = _fetch_purchase(conn, record_id, uid)
        assert created is not None
        return _row_to_purchase(created)


@app.put("/api/purchase-records/{record_id}", response_model=PurchaseRecordOut)
def update_purchase_record(
    record_id: int,
    payload: PurchaseRecordUpdate,
    current_user: UserOut = Depends(require_current_user),
) -> PurchaseRecordOut:
    uid = current_user.id
    updates = payload.model_dump(exclude_unset=True)
    now = utc_now_iso()

    with db_transaction() as conn:
        existing = conn.execute(
            "SELECT * FROM purchase_records WHERE id = ? AND user_id = ?",
            (record_id, uid),
        ).fetchone()
        if existing is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Purchase record with id {record_id} was not found.",
            )

        old_product_id = int(existing["product_id"])
        old_qty = int(existing["quantity"])

        new_po = updates.get("po_number", existing["po_number"])
        new_product_id = int(updates.get("product_id", old_product_id))
        new_supplier_id = int(updates.get("supplier_id", existing["supplier_id"]))
        new_qty = int(updates.get("quantity", old_qty))
        new_unit_cost = round(float(updates.get("unit_cost", existing["unit_cost"])), 2)
        new_purchase_date = updates.get("purchase_date", existing["purchase_date"])
        new_notes = updates["notes"] if "notes" in updates else existing["notes"]
        new_total_cost = round(new_qty * new_unit_cost, 2)

        old_product = conn.execute(
            "SELECT id, sku, stock_qty FROM products WHERE id = ? AND user_id = ?",
            (old_product_id, uid),
        ).fetchone()
        new_product = (
            old_product
            if new_product_id == old_product_id
            else conn.execute(
                "SELECT id, sku, stock_qty FROM products WHERE id = ? AND user_id = ?",
                (new_product_id, uid),
            ).fetchone()
        )
        if new_product is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Product with id {new_product_id} was not found.",
            )

        supplier = conn.execute(
            "SELECT id FROM suppliers WHERE id = ? AND user_id = ?",
            (new_supplier_id, uid),
        ).fetchone()
        if supplier is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Supplier with id {new_supplier_id} was not found.",
            )

        # Validate non-negative stock before mutating any rows
        if new_product_id == old_product_id:
            delta = new_qty - old_qty
            resulting_qty = int(old_product["stock_qty"]) + delta
            if resulting_qty < 0:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=(
                        f"Cannot adjust purchase quantity: stock for '{old_product['sku']}' "
                        f"would drop below zero ({resulting_qty})."
                    ),
                )
        else:
            old_resulting = int(old_product["stock_qty"]) - old_qty
            if old_resulting < 0:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=(
                        f"Cannot reassign purchase record: reverting {old_qty} units from "
                        f"'{old_product['sku']}' would drop stock below zero ({old_resulting})."
                    ),
                )
            new_resulting = int(new_product["stock_qty"]) + new_qty

        try:
            conn.execute(
                """
                UPDATE purchase_records
                SET po_number = ?, product_id = ?, supplier_id = ?, quantity = ?,
                    unit_cost = ?, total_cost = ?, purchase_date = ?, notes = ?
                WHERE id = ? AND user_id = ?
                """,
                (
                    new_po,
                    new_product_id,
                    new_supplier_id,
                    new_qty,
                    new_unit_cost,
                    new_total_cost,
                    new_purchase_date,
                    new_notes,
                    record_id,
                    uid,
                ),
            )
        except sqlite3.IntegrityError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"A purchase record with PO number '{new_po}' already exists.",
            ) from exc

        if new_product_id == old_product_id:
            delta = new_qty - old_qty
            if delta != 0:
                resulting_qty = int(old_product["stock_qty"]) + delta
                conn.execute(
                    "UPDATE products SET stock_qty = ?, updated_at = ? WHERE id = ? AND user_id = ?",
                    (resulting_qty, now, old_product_id, uid),
                )
                conn.execute(
                    """
                    INSERT INTO stock_history (product_id, change_amount, resulting_qty, reason, created_at)
                    VALUES (?, ?, ?, ?, ?)
                    """,
                    (old_product_id, delta, resulting_qty, f"{new_po} (Updated)", now),
                )
        else:
            old_resulting = int(old_product["stock_qty"]) - old_qty
            new_resulting = int(new_product["stock_qty"]) + new_qty
            conn.execute(
                "UPDATE products SET stock_qty = ?, updated_at = ? WHERE id = ? AND user_id = ?",
                (old_resulting, now, old_product_id, uid),
            )
            conn.execute(
                "UPDATE products SET stock_qty = ?, updated_at = ? WHERE id = ? AND user_id = ?",
                (new_resulting, now, new_product_id, uid),
            )
            conn.execute(
                """
                INSERT INTO stock_history (product_id, change_amount, resulting_qty, reason, created_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (old_product_id, -old_qty, old_resulting, f"{new_po} (Reassigned Out)", now),
            )
            conn.execute(
                """
                INSERT INTO stock_history (product_id, change_amount, resulting_qty, reason, created_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (new_product_id, new_qty, new_resulting, f"{new_po} (Reassigned In)", now),
            )

        updated = _fetch_purchase(conn, record_id, uid)
        assert updated is not None
        return _row_to_purchase(updated)


@app.delete("/api/purchase-records/{record_id}", response_model=DeleteResponse)
def delete_purchase_record(
    record_id: int,
    current_user: UserOut = Depends(require_current_user),
) -> DeleteResponse:
    uid = current_user.id
    now = utc_now_iso()
    with db_transaction() as conn:
        existing = conn.execute(
            "SELECT * FROM purchase_records WHERE id = ? AND user_id = ?",
            (record_id, uid),
        ).fetchone()
        if existing is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Purchase record with id {record_id} was not found.",
            )

        product = conn.execute(
            "SELECT id, sku, stock_qty FROM products WHERE id = ? AND user_id = ?",
            (existing["product_id"], uid),
        ).fetchone()
        assert product is not None

        qty = int(existing["quantity"])
        resulting_qty = int(product["stock_qty"]) - qty
        if resulting_qty < 0:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=(
                    f"Cannot delete purchase record '{existing['po_number']}': reverting {qty} units "
                    f"from '{product['sku']}' would cause negative stock ({resulting_qty})."
                ),
            )

        conn.execute(
            "UPDATE products SET stock_qty = ?, updated_at = ? WHERE id = ? AND user_id = ?",
            (resulting_qty, now, product["id"], uid),
        )
        conn.execute(
            "DELETE FROM purchase_records WHERE id = ? AND user_id = ?",
            (record_id, uid),
        )
        conn.execute(
            """
            INSERT INTO stock_history (product_id, change_amount, resulting_qty, reason, created_at)
            VALUES (?, ?, ?, ?, ?)
            """,
            (
                product["id"],
                -qty,
                resulting_qty,
                f"{existing['po_number']} (Reversed)",
                now,
            ),
        )

    return DeleteResponse(
        message=f"Purchase record '{existing['po_number']}' deleted and stock reverted.",
        id=record_id,
    )


# ---------------------------------------------------------------------------
# JSON 404 for unknown /api/* paths + Page Routes & Static Frontend Mount
# ---------------------------------------------------------------------------


@app.api_route("/api/{rest:path}", methods=["GET", "POST", "PUT", "PATCH", "DELETE"])
def api_not_found(rest: str) -> None:
    raise HTTPException(
        status_code=status.HTTP_404_NOT_FOUND,
        detail=f"API route '/api/{rest}' not found.",
    )


@app.get("/", include_in_schema=False)
def serve_landing_page() -> FileResponse:
    return FileResponse(FRONTEND_DIR / "landing.html")


@app.get("/app", include_in_schema=False)
@app.get("/app/", include_in_schema=False)
def serve_dashboard_app() -> FileResponse:
    return FileResponse(FRONTEND_DIR / "index.html")


if FRONTEND_DIR.exists():
    app.mount("/", StaticFiles(directory=str(FRONTEND_DIR)), name="frontend")
