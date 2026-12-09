# STOCX Inventory Management System

A production-grade inventory, supplier, and purchase order management system built with **Python FastAPI**, **SQLite**, and a responsive **Vanilla HTML/CSS/JS + Three.js (r186)** frontend featuring an interactive 3D warehouse racking visualizer.

## Project Structure

```text
.
├── backend/
│   ├── __init__.py
│   ├── main.py          # FastAPI app, REST routes, CORS, static frontend mount
│   ├── database.py      # SQLite connection helper, schema init, transaction helpers
│   ├── models.py        # Pydantic v2 request/response schemas & validation
│   ├── seed.py          # Idempotent realistic seed data (runs only when DB is empty)
│   └── inventory.db     # Auto-created SQLite database (gitignored)
├── frontend/
│   ├── index.html       # Semantic workspace shell, importmap, modals
│   ├── css/
│   │   └── styles.css   # Design tokens, responsive layout, tables, modals, toasts
│   └── js/
│       ├── api.js       # Fetch API wrapper with structured FastAPI error parsing
│       ├── scene3d.js   # Three.js r186 interactive 3D warehouse visualizer
│       └── app.js       # State, CRUD workflows, CSV export, bidirectional 3D sync
├── tests/
│   └── test_api.py      # Pytest suite covering CRUD, validation, filters & transactions
├── requirements.txt
└── README.md
```

## Setup & Installation

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

## Running the Server

Start the single FastAPI server (serves both `/api/*` endpoints and the static frontend at `/`):

```bash
uvicorn backend.main:app --reload
```

Open `http://127.0.0.1:8000` in your browser. On first startup, `backend/inventory.db` is created automatically and seeded with 5 industrial suppliers, 12 products across bays `A-01` through `C-04` (shelf levels `1–3`), and 8 historical purchase records.

You can override the SQLite database path with the `STOCX_DB_PATH` environment variable.

## Running Tests

```bash
pytest -v tests/test_api.py
```

## Database Schema & Transactional Stock Rules

Foreign key constraints (`PRAGMA foreign_keys = ON`) and WAL mode are enabled on every SQLite connection across four normalized tables:

- **`suppliers`**: `id`, `name` (UNIQUE), `contact_email`, `phone`, `lead_time_days` (`>= 0`), `created_at`
- **`products`**: `id`, `sku` (UNIQUE), `name`, `category`, `supplier_id` (FK `ON DELETE RESTRICT`), `stock_qty` (`>= 0`), `min_threshold` (`>= 0`), `target_stock` (`> 0`), `unit_cost` (`>= 0`), `bay_code`, `shelf_level` (`1–3`), `updated_at`
- **`purchase_records`**: `id`, `po_number` (UNIQUE), `product_id` (FK `ON DELETE RESTRICT`), `supplier_id` (FK `ON DELETE RESTRICT`), `quantity` (`> 0`), `unit_cost` (`>= 0`), `total_cost` (`>= 0`), `purchase_date` (ISO date), `notes`, `created_at`
- **`stock_history`**: `id`, `product_id` (FK `ON DELETE CASCADE`), `change_amount`, `resulting_qty`, `reason`, `created_at`

All stock-mutating operations run inside explicit `BEGIN IMMEDIATE` transactions:

- Creating a purchase record computes `total_cost = round(quantity * unit_cost, 2)`, increments `products.stock_qty`, and records a `stock_history` entry with `reason = po_number`.
- Updating a purchase record applies the stock delta (or adjusts both old and new products on product reassignment), rejecting with `400 Bad Request` and rolling back if any product stock would drop below zero.
- Deleting a purchase record reverts the purchased quantity from `products.stock_qty` and logs a reversal, rejecting with `400 Bad Request` if stock would become negative.
- Manually editing `products.stock_qty` via `PUT /api/products/{id}` appends a `"Manual Adjustment"` entry to `stock_history`.
- Deleting a supplier linked to products/purchases or a product linked to purchase records returns `409 Conflict`.

## REST API Endpoints

### Dashboard
- `GET /api/dashboard/summary` — Returns `total_products`, `low_stock_count` (includes out-of-stock), `active_suppliers`, and `total_purchases_value`.

### Products
- `GET /api/products` — Supports `?search=`, `?category=`, `?supplier_id=`, `?status=in_stock|low_stock|out_of_stock`, `?page=1`, `?limit=10`.
- `GET /api/products/{id}` — Single product with recent `stock_history` entries.
- `POST /api/products` — Create product (`201 Created`).
- `PUT /api/products/{id}` — Update product (`200 OK`).
- `DELETE /api/products/{id}` — Delete product (`200 OK`, or `409 Conflict` if referenced by purchase records).

### Suppliers
- `GET /api/suppliers` — Supports `?search=`, includes `product_count`.
- `GET /api/suppliers/{id}` — Single supplier (`200 OK` / `404`).
- `POST /api/suppliers` — Create supplier (`201 Created`).
- `PUT /api/suppliers/{id}` — Update supplier (`200 OK`).
- `DELETE /api/suppliers/{id}` — Delete supplier (`200 OK`, or `409 Conflict` if referenced).

### Purchase Records
- `GET /api/purchase-records` — Supports `?search=`, `?supplier_id=`, `?product_id=`.
- `GET /api/purchase-records/{id}` — Single purchase record (`200 OK` / `404`).
- `POST /api/purchase-records` — Create purchase record & increment stock (`201 Created`).
- `PUT /api/purchase-records/{id}` — Update purchase record & reconcile stock (`200 OK`).
- `DELETE /api/purchase-records/{id}` — Delete purchase record & revert stock (`200 OK`).
