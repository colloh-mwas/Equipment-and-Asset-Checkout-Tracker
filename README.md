# AssetTrack - Equipment & Asset Checkout Tracker

A full-stack equipment inventory and checkout tracking system built with vanilla HTML, CSS, and JavaScript, a Node.js + Express 5 REST API backend, and MySQL 8.0+.

## Features

- **Inventory Grid & Table Views:** Toggle between visual card grid and table views showing **Available**, **Checked Out**, **Maintenance**, and **Retired** items.
- **Overdue Highlight Filter:** Live overdue calculation via MySQL views (`is_overdue`, `days_overdue`, `hours_overdue`) with a dedicated **Overdue** KPI card, alert banner, red card/row highlighting, and one-click filter.
- **Auto-Generated QR Codes:** Every asset gets a scannable client-side SVG QR code (`qrcode-generator` 2.0.4) linking to its dedicated checkout/return page (`checkout.html?tag=ASSET-TAG`), plus a printable QR label modal with audit logging.
- **Dedicated QR Checkout Page (`public/checkout.html`):** Adaptive action page to check out available items, return checked-out items, extend due dates, or clear maintenance status.
- **Return Condition & Auto-Maintenance Routing:** Recording a return requires a condition (`excellent`, `good`, `fair`, `damaged`). Damaged returns automatically move the asset to **Maintenance** until cleared.
- **Double-Checkout Prevention:** Enforced via atomic `SELECT ... FOR UPDATE` transactions in `server.js` and a MySQL 8 stored generated column (`active_checkout_flag`) with a `UNIQUE` index.
- **Search, Filters & Sorting:** Filter by status, overdue state, category, and condition; search across tag, serial number, name, brand, model, location, and borrower; sort by overdue priority, due date, tag, name, newest, or cost.
- **Checkout History, CSV Exports & Audit Trail:** History tab with due-date extensions, formula-injection-safe CSV exports, immutable `asset_audit_logs` tracked via `X-Actor`, and responsive light/dark mode.

## Tech Stack

- **Frontend:** HTML5, CSS3 (custom properties), Vanilla JavaScript, `qrcode-generator` 2.0.4 (CDN)
- **Backend:** Node.js, Express 5, `mysql2`, `cors`, `dotenv`, `helmet`, `morgan`
- **Database:** MySQL 8.0+

## Project Structure

```text
assettrack-system/
├── database/
│   ├── schema.sql          # Tables, generated unique constraint, views & idempotent seed data
│   └── queries.sql         # Operational & analytical SQL reference queries
├── public/
│   ├── index.html          # Main inventory dashboard (grid/table, filters, QR modal, history)
│   └── checkout.html       # Dedicated asset checkout/return page opened by QR codes
├── .env.example            # Safe environment variable template
├── .gitignore              # Excludes node_modules/, .env, exports, logs
├── package.json            # Dependencies and scripts
├── README.md
├── screenshots
└── server.js               # Express 5 REST API server
```
## Screenshots

### Inventory Dashboard (Grid & Overdue Highlight)
![AssetTrack Inventory Dashboard](screenshots/dashboard.png)

### Item cards View
![Equipment Item Cards](screenshots/item-cards.png.png)

### QR-Linked Item Checkout Page
![AssetTrack QR Checkout Page](screenshots/qr-checkout.png)

### Checkout History
![AssetTrack Checkout History](screenshots/checkout-history.png)

## Setup & Installation

1. **Install dependencies:**
   ```bash
   npm install
   ```

2. **Initialize the MySQL database:**
   Run `database/schema.sql` in MySQL Workbench or via CLI:
   ```bash
   mysql -u root -p < database/schema.sql
   ```

3. **Configure environment variables:**
   Copy `.env.example` to `.env` and add your local MySQL credentials:
   ```env
   NODE_ENV=development
   PORT=5000
   APP_BASE_URL=http://localhost:5000
   DB_HOST=127.0.0.1
   DB_PORT=3306
   DB_USER=root
   DB_PASSWORD=your_mysql_password
   DB_NAME=assettrack_db
   DB_POOL_LIMIT=10
   CORS_ORIGINS=http://localhost:5000,http://localhost:5500,[http://127.0.0.1:5500](http://127.0.0.1:5500),http://localhost:3000,null
   ```
   > To scan QR codes from a phone on the same Wi-Fi, set `APP_BASE_URL` to your computer's LAN IP (e.g., `http://192.168.1.42:5000`).

4. **Start the server:**
   ```bash
   npm start
   ```
   - Dashboard: `http://localhost:5000`
   - QR Checkout Page example: `http://localhost:5000/checkout.html?tag=CAM-0001` (or `/checkout/CAM-0001`)
   - Health Check: `http://localhost:5000/api/health`

   *(VS Code Live Server on `127.0.0.1:5500` is also supported automatically—both frontend pages resolve API calls to `http://localhost:5000/api`.)*

## API Endpoints

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/api/health` | Server & database connectivity check |
| `GET` | `/api/categories` | List asset categories with item counts |
| `POST` | `/api/categories` | Create a new category |
| `GET` | `/api/assets/stats` | Dashboard KPI rollup and category breakdown |
| `GET` | `/api/assets/export` | Export filtered inventory as CSV |
| `GET` | `/api/assets/tag/:assetTag` | Look up asset by tag or serial number |
| `GET` | `/api/assets` | List assets with filters, search & sorting |
| `GET` | `/api/assets/:id` | Get asset details, history & audit logs |
| `POST` | `/api/assets` | Create a new asset (auto-generates tag if omitted) |
| `PATCH` | `/api/assets/:id` | Update asset metadata |
| `PATCH` | `/api/assets/:id/maintenance` | Switch between `available`, `maintenance`, and `retired` |
| `POST` | `/api/assets/:id/checkout` | Check out an available asset |
| `POST` | `/api/assets/:id/return` | Record return & condition (auto-routes damaged items to maintenance) |
| `POST` | `/api/assets/:id/qr-print` | Log a QR label print event |
| `DELETE` | `/api/assets/:id` | Delete an asset (blocked if checked out) |
| `GET` | `/api/checkouts` | List checkout history (`all\|active\|returned\|overdue`) |
| `GET` | `/api/checkouts/overdue` | List overdue active checkouts |
| `GET` | `/api/checkouts/export` | Export checkout history as CSV |
| `PATCH` | `/api/checkouts/:id/extend` | Extend an active checkout's due date |