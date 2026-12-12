# STOCX Inventory Management System

A production-grade inventory, supplier, and purchase order management system built with **Python FastAPI**, **SQLite**, and a responsive **Vanilla HTML/CSS/JS + Three.js (r186) + Chart.js (v4)** frontend featuring an interactive 3D warehouse racking visualizer and live SQL-backed Graph View analytics.

## Project Structure

```text
.
├── backend/
│   ├── __init__.py
│   ├── auth.py          # PBKDF2-HMAC-SHA256 password hashing & SQLite session cookies
│   ├── main.py          # FastAPI app, REST routes, /api/auth/*, / landing & /app workspace
│   ├── database.py      # SQLite connection helper, schema init, transaction & analytics helpers
│   ├── models.py        # Pydantic v2 request/response schemas & validation
│   ├── seed.py          # Idempotent realistic seed data & default admin account
│   └── inventory.db     # Auto-created SQLite database (gitignored)
├── frontend/
│   ├── landing.html     # Scroll-driven product landing page & Login/Sign-Up modal (served at /)
│   ├── index.html       # Authenticated STOCX workspace shell & modals (served at /app)
│   ├── css/
│   │   ├── landing.css  # Landing page sticky stages, horizontal reel & auth modal styles
│   │   └── styles.css   # Dashboard design tokens, responsive tables, modals, toasts
│   └── js/
│       ├── api.js       # Fetch API wrapper with structured FastAPI error parsing
│       ├── auth.js      # Shared client auth helper (getCurrentUser, login, register, logout, guard)
│       ├── landing.js   # Coordinated scroll loop, Three.js hero choreography & auth modal
│       ├── charts.js    # Chart.js v4 analytics charts, instance registry & PNG export
│       ├── scene3d.js   # Three.js r186 interactive 3D warehouse visualizer
│       └── app.js       # State, CRUD workflows, CSV export, 3D & analytics sync
├── tests/
│   └── test_api.py      # Pytest suite covering CRUD, auth, routing, filters & transactions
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

Start the single FastAPI server (serves `/api/*`, the scroll-driven landing page at `/`, and the workspace dashboard at `/app`):

```bash
uvicorn backend.main:app --reload
```

- **Landing page:** `http://127.0.0.1:8000/`
- **Workspace dashboard:** `http://127.0.0.1:8000/app` (redirects unauthenticated visitors to `/?login=1`)
- **OpenAPI docs:** `http://127.0.0.1:8000/docs`
- **Seeded demo credentials:** `admin@stocx.io` / `admin123` (or create a new account in the Login modal)

On first startup, `backend/inventory.db` is created automatically and seeded with the default admin user, 5 industrial suppliers, 12 products across bays `A-01` through `C-04` (shelf levels `1–3`), and 8 historical purchase records.

You can override the SQLite database path with the `STOCX_DB_PATH` environment variable.

## Running Tests

```bash
pytest -v tests/test_api.py
```

## Database Schema & Transactional Stock Rules

Foreign key constraints (`PRAGMA foreign_keys = ON`) and WAL mode are enabled on every SQLite connection across six normalized tables:

- **`users`**: `id`, `full_name`, `email` (UNIQUE), `role` (default `'Operations Manager'`), `password_hash` (`salt$hash` via PBKDF2-HMAC-SHA256), `created_at`
- **`sessions`**: `token` (PK), `user_id` (FK `ON DELETE CASCADE`), `expires_at` (7-day UTC ISO timestamp), `created_at`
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

### Authentication (`/api/auth/*`)
- `POST /api/auth/login` — Validates email and password with constant-time PBKDF2-HMAC-SHA256 comparison, creates a 7-day SQLite session, sets the `HttpOnly`, `SameSite=Lax` `stocx_session` cookie, and returns `{ user }` (`200 OK` / `401`).
- `POST /api/auth/register` — Creates a new user account, rejects duplicate emails with `409 Conflict`, and sets an active `stocx_session` cookie (`201 Created` / `422` / `409`).
- `GET /api/auth/me` — Validates the `stocx_session` cookie against SQLite and returns `{ user }` (`200 OK` / `401`).
- `POST /api/auth/logout` — Deletes the active session row from SQLite and clears `stocx_session` (`200 OK`).

### Dashboard & Analytics
- `GET /api/dashboard/summary` — Returns `total_products`, `low_stock_count` (includes out-of-stock), `active_suppliers`, and `total_purchases_value`.
- `GET /api/analytics` — Live SQL-aggregated inventory and procurement analytics supporting `?range=30d|90d|all` (default `all`) and optional `?category=`. Returns:
  - `summary`: `total_inventory_value`, `total_units`, `stock_health_pct`, `avg_lead_time_days`, `total_purchase_spend`
  - `status_breakdown`: SKU counts and total units for `in_stock`, `low_stock`, and `out_of_stock`
  - `category_valuation`: per-category SKU count, units, and inventory valuation sorted descending by value
  - `purchase_trend`: chronological spend, unit volume, and order counts grouped by purchase date
  - `supplier_performance`: per-supplier spend, order count, product count, and lead time sorted descending by spend
  - `stock_coverage`: bottom 6 lowest-coverage SKUs with fill percentage, threshold, status, and inline restock support
  - `categories`: distinct product categories for filter dropdowns

## Graph View Tab

The **Graph View** workspace tab renders live SQLite aggregations using Chart.js v4 (2D vector styling) with:
- Date-range segmented control (`30D`, `90D`, `All Time`) and category filter dropdown
- Four minimal statistical KPI cards (`Inventory Value`, `Stock Health`, `Total Spend`, `Avg. Lead Time`)
- Four interactive charts with per-card `Export PNG` downloads: Purchase Spend & Volume Trend, Stock Health Distribution, Inventory Valuation by Category, and Procurement Spend by Supplier
- **Critical Stock Coverage** bar list with minimum-threshold markers and one-click `Restock` modal integration
- Automatic live refresh after any CRUD mutation and clean Three.js `requestAnimationFrame` pause/resume across tab switches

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
