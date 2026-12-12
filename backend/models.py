"""Pydantic v2 request and response schemas with strict server-side validation."""

from __future__ import annotations

import re
from datetime import date
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

EMAIL_REGEX = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
BAY_CODE_REGEX = re.compile(r"^[A-Za-z0-9][A-Za-z0-9\-_]{0,15}$")

StockStatus = Literal["in_stock", "low_stock", "out_of_stock"]


def compute_stock_status(stock_qty: int, min_threshold: int) -> StockStatus:
    """Compute semantic stock status from quantity and minimum threshold."""
    if stock_qty <= 0:
        return "out_of_stock"
    if stock_qty <= min_threshold:
        return "low_stock"
    return "in_stock"


def _strip_required(value: str, label: str) -> str:
    cleaned = value.strip()
    if not cleaned:
        raise ValueError(f"{label} cannot be empty.")
    return cleaned


def _normalize_optional_text(value: str | None) -> str | None:
    if value is None:
        return None
    cleaned = value.strip()
    return cleaned if cleaned else None


def _validate_optional_email(value: str | None) -> str | None:
    cleaned = _normalize_optional_text(value)
    if cleaned is None:
        return None
    if not EMAIL_REGEX.match(cleaned):
        raise ValueError("Invalid email address format.")
    return cleaned


def _validate_required_email(value: str) -> str:
    cleaned = value.strip().lower()
    if not cleaned or not EMAIL_REGEX.match(cleaned):
        raise ValueError("Invalid email address format.")
    return cleaned


def _validate_bay_code(value: str) -> str:
    cleaned = value.strip().upper()
    if not cleaned or not BAY_CODE_REGEX.match(cleaned):
        raise ValueError(
            "Bay code must be 1 to 16 alphanumeric characters (hyphens allowed, e.g., B-04)."
        )
    return cleaned


def _validate_iso_date(value: str) -> str:
    cleaned = value.strip()
    try:
        parsed = date.fromisoformat(cleaned)
    except ValueError as exc:
        raise ValueError("Purchase date must be a valid ISO date (YYYY-MM-DD).") from exc
    return parsed.isoformat()


def _reject_explicit_nulls(data: Any, non_nullable_fields: set[str]) -> Any:
    if isinstance(data, dict):
        for field_name in non_nullable_fields:
            if field_name in data and data[field_name] is None:
                raise ValueError(f"Field '{field_name}' cannot be null.")
    return data


# ---------------------------------------------------------------------------
# Suppliers
# ---------------------------------------------------------------------------


class SupplierCreate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=False)

    name: str = Field(..., min_length=1, max_length=120)
    contact_email: str | None = Field(default=None, max_length=160)
    phone: str | None = Field(default=None, max_length=40)
    lead_time_days: int = Field(default=0, ge=0, le=365)

    @field_validator("name")
    @classmethod
    def validate_name(cls, v: str) -> str:
        return _strip_required(v, "Supplier name")

    @field_validator("contact_email")
    @classmethod
    def validate_email(cls, v: str | None) -> str | None:
        return _validate_optional_email(v)

    @field_validator("phone")
    @classmethod
    def validate_phone(cls, v: str | None) -> str | None:
        return _normalize_optional_text(v)


class SupplierUpdate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=False)

    name: str | None = Field(default=None, min_length=1, max_length=120)
    contact_email: str | None = Field(default=None, max_length=160)
    phone: str | None = Field(default=None, max_length=40)
    lead_time_days: int | None = Field(default=None, ge=0, le=365)

    @model_validator(mode="before")
    @classmethod
    def check_non_nullable(cls, data: Any) -> Any:
        return _reject_explicit_nulls(data, {"name", "lead_time_days"})

    @field_validator("name")
    @classmethod
    def validate_name(cls, v: str | None) -> str | None:
        return _strip_required(v, "Supplier name") if v is not None else None

    @field_validator("contact_email")
    @classmethod
    def validate_email(cls, v: str | None) -> str | None:
        return _validate_optional_email(v)

    @field_validator("phone")
    @classmethod
    def validate_phone(cls, v: str | None) -> str | None:
        return _normalize_optional_text(v)


class SupplierOut(BaseModel):
    id: int
    name: str
    contact_email: str | None
    phone: str | None
    lead_time_days: int
    product_count: int
    created_at: str


class SupplierListResponse(BaseModel):
    items: list[SupplierOut]
    total: int


# ---------------------------------------------------------------------------
# Products & Stock History
# ---------------------------------------------------------------------------


class ProductCreate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=False)

    sku: str = Field(..., min_length=1, max_length=64)
    name: str = Field(..., min_length=1, max_length=160)
    category: str = Field(..., min_length=1, max_length=80)
    supplier_id: int = Field(..., gt=0)
    stock_qty: int = Field(default=0, ge=0, le=100_000_000)
    min_threshold: int = Field(default=0, ge=0, le=100_000_000)
    target_stock: int = Field(..., gt=0, le=100_000_000)
    unit_cost: float = Field(..., ge=0.0, le=1_000_000_000.0, allow_inf_nan=False)
    bay_code: str = Field(..., min_length=1, max_length=16)
    shelf_level: int = Field(default=1, ge=1, le=3)

    @field_validator("sku")
    @classmethod
    def validate_sku(cls, v: str) -> str:
        return _strip_required(v, "SKU")

    @field_validator("name")
    @classmethod
    def validate_name(cls, v: str) -> str:
        return _strip_required(v, "Product name")

    @field_validator("category")
    @classmethod
    def validate_category(cls, v: str) -> str:
        return _strip_required(v, "Category")

    @field_validator("bay_code")
    @classmethod
    def validate_bay(cls, v: str) -> str:
        return _validate_bay_code(v)

    @field_validator("unit_cost")
    @classmethod
    def round_cost(cls, v: float) -> float:
        return round(float(v), 2)


class ProductUpdate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=False)

    sku: str | None = Field(default=None, min_length=1, max_length=64)
    name: str | None = Field(default=None, min_length=1, max_length=160)
    category: str | None = Field(default=None, min_length=1, max_length=80)
    supplier_id: int | None = Field(default=None, gt=0)
    stock_qty: int | None = Field(default=None, ge=0, le=100_000_000)
    min_threshold: int | None = Field(default=None, ge=0, le=100_000_000)
    target_stock: int | None = Field(default=None, gt=0, le=100_000_000)
    unit_cost: float | None = Field(default=None, ge=0.0, le=1_000_000_000.0, allow_inf_nan=False)
    bay_code: str | None = Field(default=None, min_length=1, max_length=16)
    shelf_level: int | None = Field(default=None, ge=1, le=3)

    @model_validator(mode="before")
    @classmethod
    def check_non_nullable(cls, data: Any) -> Any:
        return _reject_explicit_nulls(
            data,
            {
                "sku",
                "name",
                "category",
                "supplier_id",
                "stock_qty",
                "min_threshold",
                "target_stock",
                "unit_cost",
                "bay_code",
                "shelf_level",
            },
        )

    @field_validator("sku")
    @classmethod
    def validate_sku(cls, v: str | None) -> str | None:
        return _strip_required(v, "SKU") if v is not None else None

    @field_validator("name")
    @classmethod
    def validate_name(cls, v: str | None) -> str | None:
        return _strip_required(v, "Product name") if v is not None else None

    @field_validator("category")
    @classmethod
    def validate_category(cls, v: str | None) -> str | None:
        return _strip_required(v, "Category") if v is not None else None

    @field_validator("bay_code")
    @classmethod
    def validate_bay(cls, v: str | None) -> str | None:
        return _validate_bay_code(v) if v is not None else None

    @field_validator("unit_cost")
    @classmethod
    def round_cost(cls, v: float | None) -> float | None:
        return round(float(v), 2) if v is not None else None


class StockHistoryOut(BaseModel):
    id: int
    product_id: int
    change_amount: int
    resulting_qty: int
    reason: str
    created_at: str


class ProductOut(BaseModel):
    id: int
    sku: str
    name: str
    category: str
    supplier_id: int
    supplier_name: str
    stock_qty: int
    min_threshold: int
    target_stock: int
    unit_cost: float
    bay_code: str
    shelf_level: int
    status: StockStatus
    updated_at: str


class ProductDetailOut(ProductOut):
    stock_history: list[StockHistoryOut]


class ProductListResponse(BaseModel):
    items: list[ProductOut]
    total: int
    page: int
    limit: int
    pages: int
    categories: list[str]


# ---------------------------------------------------------------------------
# Purchase Records
# ---------------------------------------------------------------------------


class PurchaseRecordCreate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=False)

    po_number: str = Field(..., min_length=1, max_length=64)
    product_id: int = Field(..., gt=0)
    supplier_id: int = Field(..., gt=0)
    quantity: int = Field(..., gt=0, le=100_000_000)
    unit_cost: float = Field(..., ge=0.0, le=1_000_000_000.0, allow_inf_nan=False)
    purchase_date: str = Field(..., min_length=10, max_length=10)
    notes: str | None = Field(default=None, max_length=500)

    @field_validator("po_number")
    @classmethod
    def validate_po(cls, v: str) -> str:
        return _strip_required(v, "PO number")

    @field_validator("purchase_date")
    @classmethod
    def validate_date(cls, v: str) -> str:
        return _validate_iso_date(v)

    @field_validator("unit_cost")
    @classmethod
    def round_cost(cls, v: float) -> float:
        return round(float(v), 2)

    @field_validator("notes")
    @classmethod
    def validate_notes(cls, v: str | None) -> str | None:
        return _normalize_optional_text(v)


class PurchaseRecordUpdate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=False)

    po_number: str | None = Field(default=None, min_length=1, max_length=64)
    product_id: int | None = Field(default=None, gt=0)
    supplier_id: int | None = Field(default=None, gt=0)
    quantity: int | None = Field(default=None, gt=0, le=100_000_000)
    unit_cost: float | None = Field(default=None, ge=0.0, le=1_000_000_000.0, allow_inf_nan=False)
    purchase_date: str | None = Field(default=None, min_length=10, max_length=10)
    notes: str | None = Field(default=None, max_length=500)

    @model_validator(mode="before")
    @classmethod
    def check_non_nullable(cls, data: Any) -> Any:
        return _reject_explicit_nulls(
            data,
            {
                "po_number",
                "product_id",
                "supplier_id",
                "quantity",
                "unit_cost",
                "purchase_date",
            },
        )

    @field_validator("po_number")
    @classmethod
    def validate_po(cls, v: str | None) -> str | None:
        return _strip_required(v, "PO number") if v is not None else None

    @field_validator("purchase_date")
    @classmethod
    def validate_date(cls, v: str | None) -> str | None:
        return _validate_iso_date(v) if v is not None else None

    @field_validator("unit_cost")
    @classmethod
    def round_cost(cls, v: float | None) -> float | None:
        return round(float(v), 2) if v is not None else None

    @field_validator("notes")
    @classmethod
    def validate_notes(cls, v: str | None) -> str | None:
        return _normalize_optional_text(v)


class PurchaseRecordOut(BaseModel):
    id: int
    po_number: str
    product_id: int
    product_name: str
    sku: str
    supplier_id: int
    supplier_name: str
    quantity: int
    unit_cost: float
    total_cost: float
    purchase_date: str
    notes: str | None
    created_at: str


class PurchaseListResponse(BaseModel):
    items: list[PurchaseRecordOut]
    total: int


# ---------------------------------------------------------------------------
# Dashboard & Generic Responses
# ---------------------------------------------------------------------------


class DashboardSummaryOut(BaseModel):
    total_products: int
    total_units: int
    low_stock_count: int
    out_of_stock_count: int
    active_suppliers: int
    total_inventory_value: float
    total_purchases_value: float


class AnalyticsSummaryOut(BaseModel):
    total_inventory_value: float
    total_units: int
    stock_health_pct: float
    avg_lead_time_days: float
    total_purchase_spend: float


class StatusBucketOut(BaseModel):
    count: int
    units: int


class StatusBreakdownOut(BaseModel):
    in_stock: StatusBucketOut
    low_stock: StatusBucketOut
    out_of_stock: StatusBucketOut


class CategoryValuationOut(BaseModel):
    category: str
    product_count: int
    total_units: int
    total_value: float


class PurchaseTrendPointOut(BaseModel):
    period: str
    total_spend: float
    total_units: int
    order_count: int


class SupplierPerformanceOut(BaseModel):
    supplier_id: int
    supplier_name: str
    total_spend: float
    order_count: int
    product_count: int
    lead_time_days: int


class StockCoverageItemOut(BaseModel):
    id: int
    sku: str
    name: str
    bay_code: str
    stock_qty: int
    min_threshold: int
    target_stock: int
    fill_pct: float
    status: StockStatus


class AnalyticsResponse(BaseModel):
    summary: AnalyticsSummaryOut
    status_breakdown: StatusBreakdownOut
    category_valuation: list[CategoryValuationOut]
    purchase_trend: list[PurchaseTrendPointOut]
    supplier_performance: list[SupplierPerformanceOut]
    stock_coverage: list[StockCoverageItemOut]
    categories: list[str]


class DeleteResponse(BaseModel):
    message: str
    id: int


# ---------------------------------------------------------------------------
# Authentication
# ---------------------------------------------------------------------------


class LoginRequest(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=False)

    email: str = Field(..., min_length=3, max_length=160)
    password: str = Field(..., min_length=1, max_length=128)

    @field_validator("email")
    @classmethod
    def validate_email(cls, v: str) -> str:
        return _validate_required_email(v)


class RegisterRequest(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=False)

    full_name: str = Field(..., min_length=1, max_length=120)
    email: str = Field(..., min_length=3, max_length=160)
    password: str = Field(..., min_length=6, max_length=128)
    role: str | None = Field(default="Operations Manager", max_length=80)

    @field_validator("full_name")
    @classmethod
    def validate_full_name(cls, v: str) -> str:
        return _strip_required(v, "Full name")

    @field_validator("email")
    @classmethod
    def validate_email(cls, v: str) -> str:
        return _validate_required_email(v)

    @field_validator("role")
    @classmethod
    def validate_role(cls, v: str | None) -> str:
        cleaned = _normalize_optional_text(v)
        return cleaned if cleaned is not None else "Operations Manager"


class UserOut(BaseModel):
    id: int
    full_name: str
    email: str
    role: str


class UserResponse(BaseModel):
    user: UserOut


class LogoutResponse(BaseModel):
    message: str
