'use strict';

require('dotenv').config();

const path = require('path');
const crypto = require('crypto');
const express = require('express');
const mysql = require('mysql2/promise');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const NODE_ENV = process.env.NODE_ENV || 'development';
const PORT = Number(process.env.PORT) || 5000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const CONFIGURED_APP_BASE_URL = (process.env.APP_BASE_URL || '').trim().replace(/\/+$/, '');

const ALLOWED_ORIGINS = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

const VALID_ASSET_STATUSES = new Set(['available', 'checked_out', 'maintenance', 'retired']);
const VALID_CONDITIONS = new Set(['excellent', 'good', 'fair', 'damaged']);
const ASSET_FILTER_STATUSES = new Set(['available', 'checked_out', 'maintenance', 'retired', 'overdue']);

const ASSET_SORT_COLUMNS = {
  newest: 'created_at DESC, id DESC',
  name: 'name ASC, id ASC',
  tag: 'asset_tag ASC',
  status: "is_overdue DESC, FIELD(status, 'checked_out', 'maintenance', 'available', 'retired'), due_at ASC, name ASC",
  due: 'is_overdue DESC, due_at IS NULL ASC, due_at ASC, name ASC',
  overdue: 'is_overdue DESC, days_overdue DESC, due_at ASC, name ASC',
  cost: 'purchase_cost IS NULL ASC, purchase_cost DESC, name ASC',
};

// ---------------------------------------------------------------------------
// Database Connection Pool
// ---------------------------------------------------------------------------
const pool = mysql.createPool({
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'assettrack_db',
  waitForConnections: true,
  connectionLimit: Number(process.env.DB_POOL_LIMIT) || 10,
  queueLimit: 0,
});

// ---------------------------------------------------------------------------
// Error & Validation Helpers
// ---------------------------------------------------------------------------
class HttpError extends Error {
  constructor(statusCode, message, details = null) {
    super(message);
    this.name = 'HttpError';
    this.statusCode = Number.isInteger(statusCode) ? statusCode : 500;
    this.details = details;
  }
}

function getActor(req) {
  const header = req.get('X-Actor');
  const cleaned = typeof header === 'string' ? header.trim().slice(0, 100) : '';
  return cleaned || 'system';
}

function parsePositiveInt(raw, label = 'ID') {
  const str = String(raw ?? '').trim();
  if (!/^\d+$/.test(str)) {
    throw new HttpError(400, `Invalid ${label}: must be a positive integer.`);
  }
  const value = Number(str);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new HttpError(400, `Invalid ${label}: out of range.`);
  }
  return value;
}

function cleanRequiredString(raw, label, maxLen) {
  if (typeof raw !== 'string') {
    throw new HttpError(400, `${label} is required.`);
  }
  const cleaned = raw.trim();
  if (!cleaned) {
    throw new HttpError(400, `${label} cannot be empty.`);
  }
  if (cleaned.length > maxLen) {
    throw new HttpError(400, `${label} must be ${maxLen} characters or fewer.`);
  }
  return cleaned;
}

function cleanOptionalString(raw, label, maxLen) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new HttpError(400, `${label} must be a string.`);
  }
  const cleaned = raw.trim();
  if (!cleaned) return null;
  if (cleaned.length > maxLen) {
    throw new HttpError(400, `${label} must be ${maxLen} characters or fewer.`);
  }
  return cleaned;
}

function cleanEmail(raw) {
  const email = cleanOptionalString(raw, 'Email', 160);
  if (!email) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpError(400, 'Please provide a valid email address.');
  }
  return email;
}

function cleanCost(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0 || num > 99999999.99) {
    throw new HttpError(400, 'Purchase cost must be a non-negative number.');
  }
  return Number(num.toFixed(2));
}

function cleanDateOnly(raw, label = 'Date') {
  if (raw === undefined || raw === null || raw === '') return null;
  const str = String(raw).trim();
  const match = str.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    throw new HttpError(400, `${label} must use YYYY-MM-DD format.`);
  }
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const probe = new Date(y, m - 1, d);
  if (probe.getFullYear() !== y || probe.getMonth() !== m - 1 || probe.getDate() !== d) {
    throw new HttpError(400, `${label} is not a valid calendar date.`);
  }
  return str;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatLocalMysqlDateTime(dateObj) {
  return (
    `${dateObj.getFullYear()}-${pad2(dateObj.getMonth() + 1)}-${pad2(dateObj.getDate())} ` +
    `${pad2(dateObj.getHours())}:${pad2(dateObj.getMinutes())}:${pad2(dateObj.getSeconds())}`
  );
}

// Accepts "YYYY-MM-DD" (converted to end of day 23:59:59 local) or ISO/datetime strings
function parseDueDateTime(raw, label = 'Due date') {
  if (raw === undefined || raw === null || raw === '') {
    throw new HttpError(400, `${label} is required.`);
  }
  const str = String(raw).trim();
  const dateOnlyMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnlyMatch) {
    const validated = cleanDateOnly(str, label);
    const [y, m, d] = validated.split('-').map(Number);
    return {
      date: new Date(y, m - 1, d, 23, 59, 59),
      sql: `${validated} 23:59:59`,
    };
  }
  const parsed = new Date(str);
  if (Number.isNaN(parsed.getTime())) {
    throw new HttpError(400, `${label} must be a valid date or datetime.`);
  }
  return {
    date: parsed,
    sql: formatLocalMysqlDateTime(parsed),
  };
}

function csvEscape(value) {
  if (value === null || value === undefined) return '';
  let str = value instanceof Date ? formatLocalMysqlDateTime(value) : String(value);
  // Prevent CSV formula injection in Excel / Google Sheets
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function getBaseUrl(req) {
  if (CONFIGURED_APP_BASE_URL) return CONFIGURED_APP_BASE_URL;
  return `${req.protocol}://${req.get('host')}`;
}

function formatAssetRow(row, baseUrl) {
  const activeCheckout = row.active_checkout_id
    ? {
        id: Number(row.active_checkout_id),
        checkout_code: row.active_checkout_code,
        assigned_user: row.assigned_user,
        assigned_email: row.assigned_email,
        department: row.assigned_department,
        purpose: row.checkout_purpose,
        checked_out_by: row.checked_out_by,
        checked_out_at: row.checked_out_at,
        due_at: row.due_at,
        checkout_notes: row.checkout_notes,
        is_overdue: Boolean(row.is_overdue),
        is_due_today: Boolean(row.is_due_today),
        days_overdue: Number(row.days_overdue || 0),
        hours_overdue: Number(row.hours_overdue || 0),
      }
    : null;

  return {
    id: Number(row.id),
    asset_tag: row.asset_tag,
    serial_number: row.serial_number,
    name: row.name,
    category_id: Number(row.category_id),
    category_name: row.category_name,
    category_prefix: row.category_prefix,
    category_color: row.category_color,
    brand: row.brand,
    model: row.model,
    status: row.status,
    display_status: row.display_status,
    condition_status: row.condition_status,
    location: row.location,
    purchase_date: row.purchase_date,
    purchase_cost: row.purchase_cost !== null ? Number(row.purchase_cost) : null,
    notes: row.notes,
    is_overdue: Boolean(row.is_overdue),
    is_due_today: Boolean(row.is_due_today),
    days_overdue: Number(row.days_overdue || 0),
    hours_overdue: Number(row.hours_overdue || 0),
    total_checkouts: Number(row.total_checkouts || 0),
    last_return_condition: row.last_return_condition || null,
    active_checkout: activeCheckout,
    qr_url: `${baseUrl}/checkout.html?tag=${encodeURIComponent(row.asset_tag)}`,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function buildAssetFilters(query) {
  const conditions = [];
  const params = [];

  const statusParam = typeof query.status === 'string' ? query.status.trim().toLowerCase() : '';
  if (statusParam && statusParam !== 'all') {
    if (!ASSET_FILTER_STATUSES.has(statusParam)) {
      throw new HttpError(
        400,
        'Invalid status filter. Use: all, available, checked_out, maintenance, retired, or overdue.'
      );
    }
    if (statusParam === 'overdue') {
      conditions.push('is_overdue = 1');
    } else {
      conditions.push('status = ?');
      params.push(statusParam);
    }
  }

  if (query.overdue === 'true' || query.overdue === '1') {
    conditions.push('is_overdue = 1');
  }

  if (query.due_today === 'true' || query.due_today === '1') {
    conditions.push('is_due_today = 1');
  }

  if (query.category_id !== undefined && query.category_id !== '' && query.category_id !== 'all') {
    const categoryId = parsePositiveInt(query.category_id, 'category_id');
    conditions.push('category_id = ?');
    params.push(categoryId);
  }

  const conditionParam = typeof query.condition === 'string' ? query.condition.trim().toLowerCase() : '';
  if (conditionParam && conditionParam !== 'all') {
    if (!VALID_CONDITIONS.has(conditionParam)) {
      throw new HttpError(400, 'Invalid condition filter. Use: excellent, good, fair, or damaged.');
    }
    conditions.push('condition_status = ?');
    params.push(conditionParam);
  }

  const search = typeof query.q === 'string' ? query.q.trim() : '';
  if (search) {
    const like = `%${search}%`;
    conditions.push(
      '(asset_tag LIKE ? OR serial_number LIKE ? OR name LIKE ? OR brand LIKE ? OR model LIKE ? OR location LIKE ? OR assigned_user LIKE ? OR assigned_department LIKE ?)'
    );
    params.push(like, like, like, like, like, like, like, like);
  }

  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  return { whereSql, params };
}

async function writeAuditLog(conn, assetId, action, actor, details = null) {
  await conn.execute(
    'INSERT INTO asset_audit_logs (asset_id, action, actor, details) VALUES (?, ?, ?, ?)',
    [assetId, action, actor, details ? JSON.stringify(details) : null]
  );
}

// ---------------------------------------------------------------------------
// Express App & Security Middleware
// ---------------------------------------------------------------------------
const app = express();
app.disable('x-powered-by');

app.use(
  helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    contentSecurityPolicy: NODE_ENV === 'production' ? undefined : false,
  })
);

app.use(
  cors({
    origin(origin, callback) {
      if (!origin) return callback(null, true);
      if (ALLOWED_ORIGINS.length === 0 || ALLOWED_ORIGINS.includes(origin)) {
        return callback(null, true);
      }
      return callback(new HttpError(403, `CORS blocked origin: ${origin}`));
    },
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Actor'],
  })
);

app.use(morgan(NODE_ENV === 'production' ? 'combined' : 'dev'));
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false }));

// ---------------------------------------------------------------------------
// API Routes
// ---------------------------------------------------------------------------
const api = express.Router();

// Health check
api.get('/health', async (_req, res) => {
  await pool.query('SELECT 1 AS ok');
  res.json({
    status: 'ok',
    service: 'AssetTrack API',
    database: 'connected',
    timestamp: new Date().toISOString(),
  });
});

// --- Categories ---
api.get('/categories', async (_req, res) => {
  const [rows] = await pool.query(
    `SELECT c.id, c.name, c.code_prefix, c.color_hex, c.created_at,
            COUNT(a.id) AS asset_count
       FROM asset_categories c
       LEFT JOIN assets a ON a.category_id = c.id
      GROUP BY c.id
      ORDER BY c.name ASC`
  );
  res.json({
    categories: rows.map((r) => ({
      ...r,
      id: Number(r.id),
      asset_count: Number(r.asset_count),
    })),
  });
});

api.post('/categories', async (req, res) => {
  const body = req.body ?? {};
  const name = cleanRequiredString(body.name, 'Category name', 60);
  const rawPrefix = cleanRequiredString(body.code_prefix, 'Code prefix', 6).toUpperCase();
  if (!/^[A-Z0-9]{2,6}$/.test(rawPrefix)) {
    throw new HttpError(400, 'Code prefix must be 2–6 alphanumeric characters.');
  }
  const colorHex = cleanOptionalString(body.color_hex, 'Color hex', 7) || '#2563EB';
  if (!/^#[0-9A-Fa-f]{6}$/.test(colorHex)) {
    throw new HttpError(400, 'Color hex must match format #RRGGBB.');
  }

  const [result] = await pool.execute(
    'INSERT INTO asset_categories (name, code_prefix, color_hex) VALUES (?, ?, ?)',
    [name, rawPrefix, colorHex.toUpperCase()]
  );

  res.status(201).json({
    category: {
      id: Number(result.insertId),
      name,
      code_prefix: rawPrefix,
      color_hex: colorHex.toUpperCase(),
      asset_count: 0,
    },
  });
});

// --- Assets (note: static paths MUST stay above /assets/:id) ---
api.get('/assets/stats', async (_req, res) => {
  const [[stats]] = await pool.query('SELECT * FROM v_asset_summary_stats');
  const [byCategory] = await pool.query(
    `SELECT cat.id, cat.name, cat.color_hex,
            COUNT(a.id) AS total,
            COALESCE(SUM(a.status = 'available'), 0) AS available,
            COALESCE(SUM(a.status = 'checked_out'), 0) AS checked_out,
            COALESCE(SUM(a.status = 'maintenance'), 0) AS maintenance
       FROM asset_categories cat
       LEFT JOIN assets a ON a.category_id = cat.id
      GROUP BY cat.id, cat.name, cat.color_hex
      ORDER BY total DESC, cat.name ASC`
  );

  res.json({
    stats: {
      total_assets: Number(stats.total_assets),
      available_count: Number(stats.available_count),
      checked_out_count: Number(stats.checked_out_count),
      maintenance_count: Number(stats.maintenance_count),
      retired_count: Number(stats.retired_count),
      overdue_count: Number(stats.overdue_count),
      due_today_count: Number(stats.due_today_count),
      damaged_assets_count: Number(stats.damaged_assets_count),
      total_inventory_value: Number(stats.total_inventory_value),
      total_checkouts: Number(stats.total_checkouts),
      active_checkouts: Number(stats.active_checkouts),
      damaged_returns_count: Number(stats.damaged_returns_count),
    },
    by_category: byCategory.map((c) => ({
      id: Number(c.id),
      name: c.name,
      color_hex: c.color_hex,
      total: Number(c.total),
      available: Number(c.available),
      checked_out: Number(c.checked_out),
      maintenance: Number(c.maintenance),
    })),
  });
});

api.get('/assets/export', async (req, res) => {
  const { whereSql, params } = buildAssetFilters(req.query);
  const sortKey = typeof req.query.sort === 'string' ? req.query.sort.toLowerCase() : 'status';
  const orderSql = ASSET_SORT_COLUMNS[sortKey] || ASSET_SORT_COLUMNS.status;

  const [rows] = await pool.query(
    `SELECT * FROM v_asset_inventory ${whereSql} ORDER BY ${orderSql}`,
    params
  );

  const headers = [
    'Asset Tag',
    'Serial Number',
    'Name',
    'Category',
    'Brand',
    'Model',
    'Display Status',
    'Condition',
    'Location',
    'Assigned User',
    'Assigned Department',
    'Checked Out At',
    'Due At',
    'Overdue',
    'Days Overdue',
    'Purchase Cost',
    'Last Return Condition',
  ];

  const csvLines = [headers.join(',')];
  for (const row of rows) {
    csvLines.push(
      [
        row.asset_tag,
        row.serial_number,
        row.name,
        row.category_name,
        row.brand,
        row.model,
        row.display_status,
        row.condition_status,
        row.location,
        row.assigned_user,
        row.assigned_department,
        row.checked_out_at,
        row.due_at,
        row.is_overdue ? 'YES' : 'NO',
        row.days_overdue,
        row.purchase_cost,
        row.last_return_condition,
      ]
        .map(csvEscape)
        .join(',')
    );
  }

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="assettrack-inventory.csv"');
  res.send(csvLines.join('\r\n'));
});

// QR scan / checkout.html lookup by asset_tag OR serial_number
api.get('/assets/tag/:assetTag', async (req, res) => {
  const lookup = cleanRequiredString(req.params.assetTag, 'Asset tag', 100);
  const [rows] = await pool.query(
    'SELECT * FROM v_asset_inventory WHERE asset_tag = ? OR serial_number = ? LIMIT 1',
    [lookup, lookup]
  );
  if (rows.length === 0) {
    throw new HttpError(404, `No asset found matching tag or serial "${lookup}".`);
  }

  const assetRow = rows[0];
  const [history] = await pool.query(
    'SELECT * FROM checkouts WHERE asset_id = ? ORDER BY checked_out_at DESC, id DESC LIMIT 20',
    [assetRow.id]
  );

  res.json({
    asset: formatAssetRow(assetRow, getBaseUrl(req)),
    checkout_history: history,
  });
});

api.get('/assets', async (req, res) => {
  const { whereSql, params } = buildAssetFilters(req.query);
  const sortKey = typeof req.query.sort === 'string' ? req.query.sort.toLowerCase() : 'status';
  const orderSql = ASSET_SORT_COLUMNS[sortKey] || ASSET_SORT_COLUMNS.status;

  const limitRaw = req.query.limit !== undefined ? Number(req.query.limit) : 100;
  const offsetRaw = req.query.offset !== undefined ? Number(req.query.offset) : 0;
  const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 250) : 100;
  const offset = Number.isInteger(offsetRaw) && offsetRaw >= 0 ? offsetRaw : 0;

  const [[countRow]] = await pool.query(
    `SELECT COUNT(*) AS total FROM v_asset_inventory ${whereSql}`,
    params
  );

  const [rows] = await pool.query(
    `SELECT * FROM v_asset_inventory ${whereSql} ORDER BY ${orderSql} LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  const baseUrl = getBaseUrl(req);
  res.json({
    total: Number(countRow.total),
    limit,
    offset,
    assets: rows.map((row) => formatAssetRow(row, baseUrl)),
  });
});

api.get('/assets/:id', async (req, res) => {
  const assetId = parsePositiveInt(req.params.id, 'asset ID');
  const [rows] = await pool.query('SELECT * FROM v_asset_inventory WHERE id = ? LIMIT 1', [assetId]);
  if (rows.length === 0) {
    throw new HttpError(404, 'Asset not found.');
  }

  const [history] = await pool.query(
    'SELECT * FROM checkouts WHERE asset_id = ? ORDER BY checked_out_at DESC, id DESC',
    [assetId]
  );
  const [auditLogs] = await pool.query(
    'SELECT id, asset_id, action, actor, details, created_at FROM asset_audit_logs WHERE asset_id = ? ORDER BY created_at DESC, id DESC LIMIT 50',
    [assetId]
  );

  res.json({
    asset: formatAssetRow(rows[0], getBaseUrl(req)),
    checkout_history: history,
    audit_logs: auditLogs,
  });
});

api.post('/assets', async (req, res) => {
  const body = req.body ?? {};
  const actor = getActor(req);

  const name = cleanRequiredString(body.name, 'Asset name', 150);
  const serialNumber = cleanRequiredString(body.serial_number, 'Serial number', 100);
  const categoryId = parsePositiveInt(body.category_id, 'category_id');
  const customTag = cleanOptionalString(body.asset_tag, 'Asset tag', 32);
  const normalizedTag = customTag ? customTag.toUpperCase() : null;
  if (normalizedTag && !/^[A-Z0-9-]+$/.test(normalizedTag)) {
    throw new HttpError(400, 'Asset tag may only contain letters, numbers, and hyphens.');
  }

  const brand = cleanOptionalString(body.brand, 'Brand', 80);
  const model = cleanOptionalString(body.model, 'Model', 100);
  const location = cleanOptionalString(body.location, 'Location', 120) || 'Main Equipment Room';
  const purchaseDate = cleanDateOnly(body.purchase_date, 'Purchase date');
  const purchaseCost = cleanCost(body.purchase_cost);
  const notes = cleanOptionalString(body.notes, 'Notes', 2000);

  const status = (body.status || 'available').toString().trim().toLowerCase();
  if (!['available', 'maintenance'].includes(status)) {
    throw new HttpError(
      400,
      'New assets must start as "available" or "maintenance". Use the checkout endpoint to assign an asset.'
    );
  }

  const conditionStatus = (body.condition_status || 'good').toString().trim().toLowerCase();
  if (!VALID_CONDITIONS.has(conditionStatus)) {
    throw new HttpError(400, 'Condition must be: excellent, good, fair, or damaged.');
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [catRows] = await conn.execute(
      'SELECT id, code_prefix FROM asset_categories WHERE id = ? LIMIT 1',
      [categoryId]
    );
    if (catRows.length === 0) {
      throw new HttpError(400, 'Selected category does not exist.');
    }

    const tempTag = normalizedTag || `TMP-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    const [insertRes] = await conn.execute(
      `INSERT INTO assets
        (asset_tag, serial_number, name, category_id, brand, model, status, condition_status, location, purchase_date, purchase_cost, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        tempTag,
        serialNumber,
        name,
        categoryId,
        brand,
        model,
        status,
        conditionStatus,
        location,
        purchaseDate,
        purchaseCost,
        notes,
      ]
    );

    const newId = Number(insertRes.insertId);
    let finalTag = normalizedTag;
    if (!finalTag) {
      const candidate = `${catRows[0].code_prefix}-${String(newId).padStart(4, '0')}`;
      const [dup] = await conn.execute(
        'SELECT id FROM assets WHERE asset_tag = ? AND id <> ? LIMIT 1',
        [candidate, newId]
      );
      finalTag =
        dup.length === 0
          ? candidate
          : `${candidate}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
      await conn.execute('UPDATE assets SET asset_tag = ? WHERE id = ?', [finalTag, newId]);
    }

    await writeAuditLog(conn, newId, 'ASSET_CREATED', actor, {
      asset_tag: finalTag,
      serial_number: serialNumber,
      status,
      condition_status: conditionStatus,
    });

    await conn.commit();

    const [createdRows] = await pool.query('SELECT * FROM v_asset_inventory WHERE id = ? LIMIT 1', [
      newId,
    ]);
    res.status(201).json({ asset: formatAssetRow(createdRows[0], getBaseUrl(req)) });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
});

api.patch('/assets/:id', async (req, res) => {
  const assetId = parsePositiveInt(req.params.id, 'asset ID');
  const body = req.body ?? {};
  const actor = getActor(req);

  const updates = [];
  const params = [];

  if (body.name !== undefined) {
    updates.push('name = ?');
    params.push(cleanRequiredString(body.name, 'Asset name', 150));
  }
  if (body.serial_number !== undefined) {
    updates.push('serial_number = ?');
    params.push(cleanRequiredString(body.serial_number, 'Serial number', 100));
  }
  if (body.category_id !== undefined) {
    updates.push('category_id = ?');
    params.push(parsePositiveInt(body.category_id, 'category_id'));
  }
  if (body.brand !== undefined) {
    updates.push('brand = ?');
    params.push(cleanOptionalString(body.brand, 'Brand', 80));
  }
  if (body.model !== undefined) {
    updates.push('model = ?');
    params.push(cleanOptionalString(body.model, 'Model', 100));
  }
  if (body.location !== undefined) {
    updates.push('location = ?');
    params.push(cleanRequiredString(body.location, 'Location', 120));
  }
  if (body.condition_status !== undefined) {
    const cond = String(body.condition_status).trim().toLowerCase();
    if (!VALID_CONDITIONS.has(cond)) {
      throw new HttpError(400, 'Condition must be: excellent, good, fair, or damaged.');
    }
    updates.push('condition_status = ?');
    params.push(cond);
  }
  if (body.purchase_date !== undefined) {
    updates.push('purchase_date = ?');
    params.push(cleanDateOnly(body.purchase_date, 'Purchase date'));
  }
  if (body.purchase_cost !== undefined) {
    updates.push('purchase_cost = ?');
    params.push(cleanCost(body.purchase_cost));
  }
  if (body.notes !== undefined) {
    updates.push('notes = ?');
    params.push(cleanOptionalString(body.notes, 'Notes', 2000));
  }

  if (body.status !== undefined) {
    throw new HttpError(
      400,
      'Use /checkout, /return, or /maintenance endpoints to transition asset status.'
    );
  }

  if (updates.length === 0) {
    throw new HttpError(400, 'No updatable fields were provided.');
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [existing] = await conn.execute('SELECT id FROM assets WHERE id = ? FOR UPDATE', [assetId]);
    if (existing.length === 0) {
      throw new HttpError(404, 'Asset not found.');
    }

    await conn.execute(`UPDATE assets SET ${updates.join(', ')} WHERE id = ?`, [
      ...params,
      assetId,
    ]);
    await writeAuditLog(conn, assetId, 'ASSET_UPDATED', actor, {
      fields: Object.keys(body),
    });
    await conn.commit();

    const [rows] = await pool.query('SELECT * FROM v_asset_inventory WHERE id = ? LIMIT 1', [assetId]);
    res.json({ asset: formatAssetRow(rows[0], getBaseUrl(req)) });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
});

// Toggle Maintenance / Retired / Available (blocks checked_out assets)
api.patch('/assets/:id/maintenance', async (req, res) => {
  const assetId = parsePositiveInt(req.params.id, 'asset ID');
  const body = req.body ?? {};
  const actor = getActor(req);

  const targetStatus = String(body.status || '').trim().toLowerCase();
  if (!['available', 'maintenance', 'retired'].includes(targetStatus)) {
    throw new HttpError(400, 'Target status must be "available", "maintenance", or "retired".');
  }

  let newCondition = null;
  if (body.condition_status !== undefined && body.condition_status !== '') {
    newCondition = String(body.condition_status).trim().toLowerCase();
    if (!VALID_CONDITIONS.has(newCondition)) {
      throw new HttpError(400, 'Condition must be: excellent, good, fair, or damaged.');
    }
  }
  const note = cleanOptionalString(body.notes, 'Maintenance notes', 2000);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.execute(
      'SELECT id, status, condition_status, notes FROM assets WHERE id = ? FOR UPDATE',
      [assetId]
    );
    if (rows.length === 0) {
      throw new HttpError(404, 'Asset not found.');
    }
    const asset = rows[0];
    if (asset.status === 'checked_out') {
      throw new HttpError(
        409,
        'Cannot change status while asset is checked out. Record the return first.'
      );
    }

    const updatedCondition = newCondition || asset.condition_status;
    const updatedNotes = note !== null ? note : asset.notes;

    await conn.execute(
      'UPDATE assets SET status = ?, condition_status = ?, notes = ? WHERE id = ?',
      [targetStatus, updatedCondition, updatedNotes, assetId]
    );

    await writeAuditLog(conn, assetId, `STATUS_${targetStatus.toUpperCase()}`, actor, {
      previous_status: asset.status,
      new_status: targetStatus,
      condition_status: updatedCondition,
      notes: note,
    });

    await conn.commit();

    const [fresh] = await pool.query('SELECT * FROM v_asset_inventory WHERE id = ? LIMIT 1', [assetId]);
    res.json({ asset: formatAssetRow(fresh[0], getBaseUrl(req)) });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
});

// Check Out Asset (atomic transaction preventing double-checkout)
api.post('/assets/:id/checkout', async (req, res) => {
  const assetId = parsePositiveInt(req.params.id, 'asset ID');
  const body = req.body ?? {};
  const actor = getActor(req);

  const assignedUser = cleanRequiredString(body.assigned_user, 'Assigned user', 120);
  const assignedEmail = cleanEmail(body.assigned_email);
  const department = cleanOptionalString(body.department, 'Department', 100);
  const purpose = cleanRequiredString(body.purpose, 'Purpose', 255);
  const checkoutNotes = cleanOptionalString(body.checkout_notes, 'Checkout notes', 2000);
  const dueInput = body.due_at !== undefined ? body.due_at : body.due_date;
  const due = parseDueDateTime(dueInput, 'Due date');

  if (due.date.getTime() <= Date.now()) {
    throw new HttpError(400, 'Due date must be in the future.');
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [assetRows] = await conn.execute(
      'SELECT id, asset_tag, status, condition_status FROM assets WHERE id = ? FOR UPDATE',
      [assetId]
    );
    if (assetRows.length === 0) {
      throw new HttpError(404, 'Asset not found.');
    }

    const asset = assetRows[0];
    if (asset.status !== 'available') {
      throw new HttpError(
        409,
        `Asset ${asset.asset_tag} is currently "${asset.status}" and cannot be checked out.`
      );
    }

    const tempCode = `TMP-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    const checkedOutAt = formatLocalMysqlDateTime(new Date());
    const [insertRes] = await conn.execute(
      `INSERT INTO checkouts
        (checkout_code, asset_id, assigned_user, assigned_email, department, purpose, checked_out_by, checked_out_at, due_at, checkout_notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        tempCode,
        assetId,
        assignedUser,
        assignedEmail,
        department,
        purpose,
        actor,
        checkedOutAt,
        due.sql,
        checkoutNotes,
      ]
    );

    const checkoutId = Number(insertRes.insertId);
    const checkoutCode = `CHK-${new Date().getFullYear()}-${String(checkoutId).padStart(4, '0')}`;
    await conn.execute('UPDATE checkouts SET checkout_code = ? WHERE id = ?', [
      checkoutCode,
      checkoutId,
    ]);

    await conn.execute("UPDATE assets SET status = 'checked_out' WHERE id = ?", [assetId]);

    await writeAuditLog(conn, assetId, 'CHECKED_OUT', actor, {
      checkout_code: checkoutCode,
      assigned_user: assignedUser,
      department,
      due_at: due.sql,
    });

    await conn.commit();

    const [freshAsset] = await pool.query('SELECT * FROM v_asset_inventory WHERE id = ? LIMIT 1', [
      assetId,
    ]);
    const [[checkout]] = await pool.query('SELECT * FROM checkouts WHERE id = ? LIMIT 1', [
      checkoutId,
    ]);

    res.status(201).json({
      asset: formatAssetRow(freshAsset[0], getBaseUrl(req)),
      checkout,
    });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
});

// Return Asset (records return_condition; auto-routes damaged returns to Maintenance)
api.post('/assets/:id/return', async (req, res) => {
  const assetId = parsePositiveInt(req.params.id, 'asset ID');
  const body = req.body ?? {};
  const actor = getActor(req);

  const returnCondition = String(body.return_condition || '').trim().toLowerCase();
  if (!VALID_CONDITIONS.has(returnCondition)) {
    throw new HttpError(400, 'Return condition is required: excellent, good, fair, or damaged.');
  }
  const returnNotes = cleanOptionalString(body.return_notes, 'Return notes', 2000);
  const sendToMaintenance = Boolean(body.send_to_maintenance);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [assetRows] = await conn.execute(
      'SELECT id, asset_tag, status, notes FROM assets WHERE id = ? FOR UPDATE',
      [assetId]
    );
    if (assetRows.length === 0) {
      throw new HttpError(404, 'Asset not found.');
    }

    const [activeRows] = await conn.execute(
      'SELECT * FROM checkouts WHERE asset_id = ? AND returned_at IS NULL LIMIT 1 FOR UPDATE',
      [assetId]
    );
    if (activeRows.length === 0) {
      throw new HttpError(409, `Asset ${assetRows[0].asset_tag} does not have an active checkout.`);
    }

    const active = activeRows[0];
    const returnedAt = formatLocalMysqlDateTime(new Date());
    const wasOverdue = new Date(active.due_at).getTime() < Date.now();
    const autoFlaggedMaintenance = returnCondition === 'damaged' || sendToMaintenance;
    const nextStatus = autoFlaggedMaintenance ? 'maintenance' : 'available';

    await conn.execute(
      `UPDATE checkouts
          SET returned_at = ?, received_by = ?, return_condition = ?, return_notes = ?
        WHERE id = ?`,
      [returnedAt, actor, returnCondition, returnNotes, active.id]
    );

    const updatedNotes =
      autoFlaggedMaintenance && returnNotes ? returnNotes : assetRows[0].notes;

    await conn.execute(
      'UPDATE assets SET status = ?, condition_status = ?, notes = ? WHERE id = ?',
      [nextStatus, returnCondition, updatedNotes, assetId]
    );

    await writeAuditLog(
      conn,
      assetId,
      autoFlaggedMaintenance ? 'RETURN_FLAGGED_MAINTENANCE' : 'RETURNED',
      actor,
      {
        checkout_code: active.checkout_code,
        assigned_user: active.assigned_user,
        return_condition: returnCondition,
        was_overdue: wasOverdue,
        return_notes: returnNotes,
      }
    );

    await conn.commit();

    const [freshAsset] = await pool.query('SELECT * FROM v_asset_inventory WHERE id = ? LIMIT 1', [
      assetId,
    ]);
    const [[checkout]] = await pool.query('SELECT * FROM checkouts WHERE id = ? LIMIT 1', [
      active.id,
    ]);

    res.json({
      asset: formatAssetRow(freshAsset[0], getBaseUrl(req)),
      checkout,
      was_overdue: wasOverdue,
      auto_flagged_maintenance: autoFlaggedMaintenance,
    });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
});

// Log QR label print events
api.post('/assets/:id/qr-print', async (req, res) => {
  const assetId = parsePositiveInt(req.params.id, 'asset ID');
  const actor = getActor(req);
  const [rows] = await pool.execute('SELECT id, asset_tag FROM assets WHERE id = ? LIMIT 1', [
    assetId,
  ]);
  if (rows.length === 0) {
    throw new HttpError(404, 'Asset not found.');
  }
  await writeAuditLog(pool, assetId, 'QR_LABEL_PRINTED', actor, {
    asset_tag: rows[0].asset_tag,
  });
  res.status(201).json({ logged: true, asset_id: assetId, asset_tag: rows[0].asset_tag });
});

api.delete('/assets/:id', async (req, res) => {
  const assetId = parsePositiveInt(req.params.id, 'asset ID');
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.execute(
      'SELECT id, asset_tag, status FROM assets WHERE id = ? FOR UPDATE',
      [assetId]
    );
    if (rows.length === 0) {
      throw new HttpError(404, 'Asset not found.');
    }
    if (rows[0].status === 'checked_out') {
      throw new HttpError(
        409,
        'Cannot delete an asset while it is checked out. Return the item first.'
      );
    }
    await conn.execute('DELETE FROM assets WHERE id = ?', [assetId]);
    await conn.commit();
    res.json({ deleted: true, id: assetId, asset_tag: rows[0].asset_tag });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
});

// --- Checkouts History & Overdue Queue ---
api.get('/checkouts/overdue', async (_req, res) => {
  const [rows] = await pool.query('SELECT * FROM v_overdue_checkouts');
  res.json({
    total: rows.length,
    checkouts: rows.map((r) => ({
      ...r,
      checkout_id: Number(r.checkout_id),
      asset_id: Number(r.asset_id),
      days_overdue: Number(r.days_overdue),
      hours_overdue: Number(r.hours_overdue),
    })),
  });
});

api.get('/checkouts/export', async (_req, res) => {
  const [rows] = await pool.query(
    `SELECT c.checkout_code, a.asset_tag, a.serial_number, a.name AS asset_name,
            c.assigned_user, c.assigned_email, c.department, c.purpose,
            c.checked_out_by, c.checked_out_at, c.due_at,
            c.returned_at, c.received_by, c.return_condition,
            c.checkout_notes, c.return_notes
       FROM checkouts c
       INNER JOIN assets a ON a.id = c.asset_id
      ORDER BY c.checked_out_at DESC, c.id DESC`
  );

  const headers = [
    'Checkout Code',
    'Asset Tag',
    'Serial Number',
    'Asset Name',
    'Assigned User',
    'Assigned Email',
    'Department',
    'Purpose',
    'Checked Out By',
    'Checked Out At',
    'Due At',
    'Returned At',
    'Received By',
    'Return Condition',
    'Checkout Notes',
    'Return Notes',
  ];

  const lines = [headers.join(',')];
  for (const r of rows) {
    lines.push(
      [
        r.checkout_code,
        r.asset_tag,
        r.serial_number,
        r.asset_name,
        r.assigned_user,
        r.assigned_email,
        r.department,
        r.purpose,
        r.checked_out_by,
        r.checked_out_at,
        r.due_at,
        r.returned_at,
        r.received_by,
        r.return_condition,
        r.checkout_notes,
        r.return_notes,
      ]
        .map(csvEscape)
        .join(',')
    );
  }

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="assettrack-checkouts.csv"');
  res.send(lines.join('\r\n'));
});

api.get('/checkouts', async (req, res) => {
  const conditions = [];
  const params = [];

  const state = typeof req.query.state === 'string' ? req.query.state.trim().toLowerCase() : 'all';
  if (state === 'active') {
    conditions.push('c.returned_at IS NULL');
  } else if (state === 'returned') {
    conditions.push('c.returned_at IS NOT NULL');
  } else if (state === 'overdue') {
    conditions.push('c.returned_at IS NULL AND c.due_at < NOW()');
  } else if (state !== 'all' && state !== '') {
    throw new HttpError(400, 'Invalid state filter. Use: all, active, returned, or overdue.');
  }

  if (req.query.asset_id !== undefined && req.query.asset_id !== '') {
    conditions.push('c.asset_id = ?');
    params.push(parsePositiveInt(req.query.asset_id, 'asset_id'));
  }

  const search = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  if (search) {
    const like = `%${search}%`;
    conditions.push(
      '(c.checkout_code LIKE ? OR c.assigned_user LIKE ? OR c.department LIKE ? OR a.asset_tag LIKE ? OR a.serial_number LIKE ? OR a.name LIKE ?)'
    );
    params.push(like, like, like, like, like, like);
  }

  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const limitRaw = req.query.limit !== undefined ? Number(req.query.limit) : 100;
  const offsetRaw = req.query.offset !== undefined ? Number(req.query.offset) : 0;
  const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 250) : 100;
  const offset = Number.isInteger(offsetRaw) && offsetRaw >= 0 ? offsetRaw : 0;

  const [rows] = await pool.query(
    `SELECT c.*, a.asset_tag, a.serial_number, a.name AS asset_name,
            cat.name AS category_name, cat.color_hex AS category_color,
            CASE WHEN c.returned_at IS NULL AND c.due_at < NOW() THEN 1 ELSE 0 END AS is_overdue,
            CASE
              WHEN c.returned_at IS NULL AND c.due_at < NOW()
                THEN GREATEST(1, CEIL(TIMESTAMPDIFF(MINUTE, c.due_at, NOW()) / 1440))
              ELSE 0
            END AS days_overdue
       FROM checkouts c
       INNER JOIN assets a ON a.id = c.asset_id
       INNER JOIN asset_categories cat ON cat.id = a.category_id
       ${whereSql}
      ORDER BY (c.returned_at IS NULL AND c.due_at < NOW()) DESC,
               (c.returned_at IS NULL) DESC,
               c.checked_out_at DESC,
               c.id DESC
      LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  res.json({
    total: rows.length,
    checkouts: rows.map((r) => ({
      ...r,
      id: Number(r.id),
      asset_id: Number(r.asset_id),
      is_overdue: Boolean(r.is_overdue),
      days_overdue: Number(r.days_overdue || 0),
    })),
  });
});

// Extend an active checkout's due date
api.patch('/checkouts/:id/extend', async (req, res) => {
  const checkoutId = parsePositiveInt(req.params.id, 'checkout ID');
  const body = req.body ?? {};
  const actor = getActor(req);

  const dueInput = body.due_at !== undefined ? body.due_at : body.due_date;
  const newDue = parseDueDateTime(dueInput, 'New due date');
  const reason = cleanOptionalString(body.reason, 'Extension reason', 255);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.execute('SELECT * FROM checkouts WHERE id = ? FOR UPDATE', [
      checkoutId,
    ]);
    if (rows.length === 0) {
      throw new HttpError(404, 'Checkout record not found.');
    }
    const checkout = rows[0];
    if (checkout.returned_at !== null) {
      throw new HttpError(409, 'Cannot extend a checkout that has already been returned.');
    }
    if (newDue.date.getTime() <= new Date(checkout.checked_out_at).getTime()) {
      throw new HttpError(400, 'New due date must be after the original checkout date.');
    }

    await conn.execute('UPDATE checkouts SET due_at = ? WHERE id = ?', [newDue.sql, checkoutId]);
    await writeAuditLog(conn, checkout.asset_id, 'DUE_DATE_EXTENDED', actor, {
      checkout_code: checkout.checkout_code,
      previous_due_at: checkout.due_at,
      new_due_at: newDue.sql,
      reason,
    });
    await conn.commit();

    const [[updated]] = await pool.query('SELECT * FROM checkouts WHERE id = ? LIMIT 1', [
      checkoutId,
    ]);
    res.json({ checkout: updated });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
});

app.use('/api', api);

// Unknown /api route -> clean JSON 404 (avoids Express 5 bare '*' syntax error)
app.use('/api', (req, _res, next) => {
  next(new HttpError(404, `API endpoint not found: ${req.method} ${req.originalUrl}`));
});

// ---------------------------------------------------------------------------
// Static Frontend Serving
// ---------------------------------------------------------------------------
app.use(express.static(PUBLIC_DIR));

// Pretty QR URL fallback: /checkout/LPT-0001 -> public/checkout.html
app.get('/checkout/:tag', (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'checkout.html'));
});

// 404 handler for non-API routes
app.use((req, res) => {
  res.status(404).send(`Not found: ${req.originalUrl}`);
});

// ---------------------------------------------------------------------------
// Centralized Error Handler (Express 5 forwards async rejections automatically)
// ---------------------------------------------------------------------------
app.use((err, _req, res, _next) => {
  if (err instanceof HttpError) {
    return res.status(err.statusCode).json({
      error: err.message,
      ...(err.details ? { details: err.details } : {}),
    });
  }

  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Malformed JSON in request body.' });
  }

  if (err && err.code) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({
        error: 'Duplicate record: serial number, asset tag, category, or active checkout already exists.',
      });
    }
    if (err.code === 'ER_NO_REFERENCED_ROW_2' || err.code === 'ER_ROW_IS_REFERENCED_2') {
      return res.status(400).json({ error: 'Referenced category or asset record does not exist.' });
    }
    if (err.code === 'ER_CHECK_CONSTRAINT_VIOLATED') {
      return res.status(400).json({ error: 'Database constraint violation: please check your values.' });
    }
  }

  console.error('[AssetTrack Error]', err);
  return res.status(500).json({
    error: NODE_ENV === 'production' ? 'Internal server error.' : err.message || 'Internal server error.',
  });
});

// ---------------------------------------------------------------------------
// Server Startup & Graceful Shutdown
// ---------------------------------------------------------------------------
let server;

async function startServer() {
  try {
    await pool.query('SELECT 1');
    console.log('MySQL connected (%s)', process.env.DB_NAME || 'assettrack_db');
    server = app.listen(PORT, () => {
      console.log(`AssetTrack API running at http://localhost:${PORT}`);
      console.log(`   Health check: http://localhost:${PORT}/api/health`);
    });
  } catch (err) {
    console.error('❌ Failed to connect to MySQL:', err.message);
    process.exit(1);
  }
}

async function shutdown(signal) {
  console.log(`\nReceived ${signal}, shutting down gracefully...`);
  if (server) {
    server.close(async () => {
      await pool.end();
      process.exit(0);
    });
  } else {
    await pool.end();
    process.exit(0);
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

startServer();