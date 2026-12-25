-- ============================================================================
-- AssetTrack — Equipment & Asset Checkout Tracker
-- Target: MySQL 8.0+ (Workbench & CLI safe, idempotent seed data)
-- ============================================================================

CREATE DATABASE IF NOT EXISTS assettrack_db
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

USE assettrack_db;

-- ----------------------------------------------------------------------------
-- 1. Categories Lookup Table (drives UI pill colors & auto tag prefixes)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS asset_categories (
  id          INT UNSIGNED NOT NULL AUTO_INCREMENT,
  name        VARCHAR(60)  NOT NULL,
  code_prefix VARCHAR(6)   NOT NULL,
  color_hex   CHAR(7)      NOT NULL DEFAULT '#2563EB',
  created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_category_name (name),
  UNIQUE KEY uq_category_prefix (code_prefix),
  CONSTRAINT chk_category_color CHECK (color_hex REGEXP '^#[0-9A-Fa-f]{6}$')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 2. Assets Table (tracks serial numbers, state, condition & location)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS assets (
  id               INT UNSIGNED NOT NULL AUTO_INCREMENT,
  asset_tag        VARCHAR(32)  NOT NULL,
  serial_number    VARCHAR(100) NOT NULL,
  name             VARCHAR(150) NOT NULL,
  category_id      INT UNSIGNED NOT NULL,
  brand            VARCHAR(80)  NULL,
  model            VARCHAR(100) NULL,
  status           ENUM('available', 'checked_out', 'maintenance', 'retired')
                                NOT NULL DEFAULT 'available',
  condition_status ENUM('excellent', 'good', 'fair', 'damaged')
                                NOT NULL DEFAULT 'good',
  location         VARCHAR(120) NOT NULL DEFAULT 'Main Equipment Room',
  purchase_date    DATE         NULL,
  purchase_cost    DECIMAL(10, 2) NULL,
  notes            TEXT         NULL,
  created_at       DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at       DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP
                                ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_asset_tag (asset_tag),
  UNIQUE KEY uq_serial_number (serial_number),
  KEY idx_assets_status (status),
  KEY idx_assets_category (category_id),
  KEY idx_assets_condition (condition_status),
  KEY idx_assets_location (location),
  CONSTRAINT fk_assets_category
    FOREIGN KEY (category_id) REFERENCES asset_categories (id)
    ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT chk_asset_cost
    CHECK (purchase_cost IS NULL OR purchase_cost >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 3. Checkouts Table (assigned user, checkout/due dates, return condition)
--    MySQL 8 partial-unique emulation: active_checkout_flag = 1 when unreturned
--    and NULL once returned, allowing unlimited history but ONE active loan.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS checkouts (
  id                   INT UNSIGNED NOT NULL AUTO_INCREMENT,
  checkout_code        VARCHAR(32)  NOT NULL,
  asset_id             INT UNSIGNED NOT NULL,
  assigned_user        VARCHAR(120) NOT NULL,
  assigned_email       VARCHAR(160) NULL,
  department           VARCHAR(100) NULL,
  purpose              VARCHAR(255) NOT NULL,
  checked_out_by       VARCHAR(100) NOT NULL DEFAULT 'system',
  checked_out_at       DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  due_at               DATETIME     NOT NULL,
  returned_at          DATETIME     NULL,
  received_by          VARCHAR(100) NULL,
  return_condition     ENUM('excellent', 'good', 'fair', 'damaged') NULL,
  checkout_notes       TEXT         NULL,
  return_notes         TEXT         NULL,
  active_checkout_flag TINYINT
    GENERATED ALWAYS AS (IF(returned_at IS NULL, 1, NULL)) STORED,
  created_at           DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at           DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP
                                    ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_checkout_code (checkout_code),
  UNIQUE KEY uq_one_active_checkout (asset_id, active_checkout_flag),
  KEY idx_checkouts_asset (asset_id),
  KEY idx_checkouts_active_due (returned_at, due_at),
  KEY idx_checkouts_assigned_user (assigned_user),
  KEY idx_checkouts_checked_out_at (checked_out_at),
  CONSTRAINT fk_checkouts_asset
    FOREIGN KEY (asset_id) REFERENCES assets (id)
    ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT chk_due_after_checkout
    CHECK (due_at >= checked_out_at),
  CONSTRAINT chk_return_after_checkout
    CHECK (returned_at IS NULL OR returned_at >= checked_out_at),
  CONSTRAINT chk_return_requires_condition
    CHECK (returned_at IS NULL OR return_condition IS NOT NULL)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 4. Audit Logs Table (immutable event trail for portfolio-grade traceability)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS asset_audit_logs (
  id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  asset_id   INT UNSIGNED    NOT NULL,
  action     VARCHAR(60)     NOT NULL,
  actor      VARCHAR(100)    NOT NULL DEFAULT 'system',
  details    JSON            NULL,
  created_at DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_audit_asset_created (asset_id, created_at),
  KEY idx_audit_action (action),
  CONSTRAINT fk_audit_asset
    FOREIGN KEY (asset_id) REFERENCES assets (id)
    ON UPDATE CASCADE ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 5. Reporting Views
-- ----------------------------------------------------------------------------

-- Full inventory joined with active checkout + live Overdue calculation
CREATE OR REPLACE VIEW v_asset_inventory AS
SELECT
  a.id,
  a.asset_tag,
  a.serial_number,
  a.name,
  a.category_id,
  cat.name                                                   AS category_name,
  cat.code_prefix                                            AS category_prefix,
  cat.color_hex                                              AS category_color,
  a.brand,
  a.model,
  a.status,
  a.condition_status,
  a.location,
  a.purchase_date,
  a.purchase_cost,
  a.notes,
  a.created_at,
  a.updated_at,
  c.id                                                       AS active_checkout_id,
  c.checkout_code                                            AS active_checkout_code,
  c.assigned_user,
  c.assigned_email,
  c.department                                               AS assigned_department,
  c.purpose                                                  AS checkout_purpose,
  c.checked_out_by,
  c.checked_out_at,
  c.due_at,
  c.checkout_notes,
  CASE
    WHEN a.status = 'checked_out' AND c.id IS NOT NULL AND c.due_at < NOW()
      THEN 1
    ELSE 0
  END                                                        AS is_overdue,
  CASE
    WHEN a.status = 'checked_out' AND c.id IS NOT NULL AND c.due_at < NOW()
      THEN GREATEST(1, CEIL(TIMESTAMPDIFF(MINUTE, c.due_at, NOW()) / 1440))
    ELSE 0
  END                                                        AS days_overdue,
  CASE
    WHEN a.status = 'checked_out' AND c.id IS NOT NULL AND c.due_at < NOW()
      THEN TIMESTAMPDIFF(HOUR, c.due_at, NOW())
    ELSE 0
  END                                                        AS hours_overdue,
  CASE
    WHEN a.status = 'checked_out' AND c.id IS NOT NULL
         AND c.due_at >= NOW() AND DATE(c.due_at) = CURDATE()
      THEN 1
    ELSE 0
  END                                                        AS is_due_today,
  CASE
    WHEN a.status = 'checked_out' AND c.id IS NOT NULL AND c.due_at < NOW()
      THEN 'overdue'
    ELSE a.status
  END                                                        AS display_status,
  (SELECT COUNT(*)
     FROM checkouts ch
    WHERE ch.asset_id = a.id)                                AS total_checkouts,
  (SELECT ch2.return_condition
     FROM checkouts ch2
    WHERE ch2.asset_id = a.id AND ch2.returned_at IS NOT NULL
    ORDER BY ch2.returned_at DESC, ch2.id DESC
    LIMIT 1)                                                 AS last_return_condition
FROM assets a
INNER JOIN asset_categories cat ON cat.id = a.category_id
LEFT JOIN checkouts c
       ON c.asset_id = a.id AND c.returned_at IS NULL;

-- Overdue active checkouts queue (most overdue first)
CREATE OR REPLACE VIEW v_overdue_checkouts AS
SELECT
  c.id                                                       AS checkout_id,
  c.checkout_code,
  a.id                                                       AS asset_id,
  a.asset_tag,
  a.serial_number,
  a.name                                                     AS asset_name,
  cat.name                                                   AS category_name,
  cat.color_hex                                              AS category_color,
  a.location,
  c.assigned_user,
  c.assigned_email,
  c.department,
  c.purpose,
  c.checked_out_at,
  c.due_at,
  GREATEST(1, CEIL(TIMESTAMPDIFF(MINUTE, c.due_at, NOW()) / 1440)) AS days_overdue,
  TIMESTAMPDIFF(HOUR, c.due_at, NOW())                       AS hours_overdue
FROM checkouts c
INNER JOIN assets a ON a.id = c.asset_id
INNER JOIN asset_categories cat ON cat.id = a.category_id
WHERE c.returned_at IS NULL
  AND c.due_at < NOW()
ORDER BY c.due_at ASC;

-- Dashboard KPI strip rollup
CREATE OR REPLACE VIEW v_asset_summary_stats AS
SELECT
  COUNT(*)                                                   AS total_assets,
  COALESCE(SUM(status = 'available'), 0)                     AS available_count,
  COALESCE(SUM(status = 'checked_out'), 0)                   AS checked_out_count,
  COALESCE(SUM(status = 'maintenance'), 0)                   AS maintenance_count,
  COALESCE(SUM(status = 'retired'), 0)                       AS retired_count,
  COALESCE(SUM(is_overdue = 1), 0)                           AS overdue_count,
  COALESCE(SUM(is_due_today = 1), 0)                         AS due_today_count,
  COALESCE(SUM(condition_status = 'damaged'), 0)             AS damaged_assets_count,
  COALESCE(SUM(purchase_cost), 0.00)                         AS total_inventory_value,
  (SELECT COUNT(*) FROM checkouts)                           AS total_checkouts,
  (SELECT COUNT(*) FROM checkouts WHERE returned_at IS NULL) AS active_checkouts,
  (SELECT COUNT(*) FROM checkouts WHERE return_condition = 'damaged')
                                                             AS damaged_returns_count
FROM v_asset_inventory;

-- ----------------------------------------------------------------------------
-- 6. Idempotent Seed Data (fictional sample equipment & history)
-- ----------------------------------------------------------------------------
INSERT IGNORE INTO asset_categories (name, code_prefix, color_hex) VALUES
  ('Laptops',        'LPT', '#2563EB'),
  ('Cameras & A/V',  'CAM', '#7C3AED'),
  ('Networking',     'NET', '#0D9488'),
  ('Tools & Field',  'TOL', '#D97706'),
  ('Accessories',    'ACC', '#475569');

-- Assets (5 available, 5 checked_out [2 overdue, 1 due today, 2 upcoming], 2 maintenance)
INSERT IGNORE INTO assets
  (asset_tag, serial_number, name, category_id, brand, model, status, condition_status, location, purchase_date, purchase_cost, notes)
VALUES
  ('LPT-0001', 'SN-DLX15-88412', 'Dell XPS 15 Workstation',
    (SELECT id FROM asset_categories WHERE name = 'Laptops'),
    'Dell', 'XPS 15 9530', 'checked_out', 'excellent', 'IT Cage A-02', '2026-01-14', 2199.00, 'Includes 130W USB-C charger and sleeve'),
  ('LPT-0002', 'SN-MBP14-44109', 'MacBook Pro 14" Editing Rig',
    (SELECT id FROM asset_categories WHERE name = 'Laptops'),
    'Apple', 'MacBook Pro M3 Pro', 'available', 'excellent', 'IT Cage A-01', '2026-02-05', 2399.00, 'Preloaded with Final Cut & Docker'),
  ('LPT-0003', 'SN-TPX1C-77231', 'ThinkPad X1 Carbon Field Unit',
    (SELECT id FROM asset_categories WHERE name = 'Laptops'),
    'Lenovo', 'X1 Carbon Gen 12', 'checked_out', 'good', 'IT Cage A-04', '2025-11-20', 1749.00, 'LTE modem activated'),
  ('LPT-0004', 'SN-HPZB-30194',  'HP ZBook Firefly 16',
    (SELECT id FROM asset_categories WHERE name = 'Laptops'),
    'HP', 'ZBook Firefly 16 G10', 'maintenance', 'damaged', 'Repair Bench 1', '2025-08-18', 1620.00, 'Trackpad crack reported on return; awaiting replacement part'),
  ('CAM-0001', 'SN-SNY74-90122', 'Sony Alpha a7 IV Body + 24-70mm',
    (SELECT id FROM asset_categories WHERE name = 'Cameras & A/V'),
    'Sony', 'ILCE-7M4', 'checked_out', 'excellent', 'Media Locker B-01', '2025-12-03', 3298.00, 'Includes 2 batteries and dual 128GB SD cards'),
  ('CAM-0002', 'SN-RDEWG-51208', 'RODE Wireless PRO Mic Kit',
    (SELECT id FROM asset_categories WHERE name = 'Cameras & A/V'),
    'RODE', 'Wireless PRO', 'available', 'good', 'Media Locker B-03', '2026-03-11', 399.00, 'Check lavalier foam covers before dispatch'),
  ('CAM-0003', 'SN-EPSON-61930', 'Epson PowerLite Conference Projector',
    (SELECT id FROM asset_categories WHERE name = 'Cameras & A/V'),
    'Epson', 'PowerLite L210W', 'checked_out', 'good', 'AV Cart 2', '2025-09-27', 1150.00, 'HDMI cable and remote inside zip pouch'),
  ('NET-0001', 'SN-FLKE-19402',  'Fluke LinkIQ Cable Tester',
    (SELECT id FROM asset_categories WHERE name = 'Networking'),
    'Fluke Networks', 'LIQ-100', 'available', 'excellent', 'Net Rack Drawer 1', '2026-01-28', 2450.00, 'Calibrated Jan 2026'),
  ('NET-0002', 'SN-UBIQ-88317',  'UniFi Dream Router Test Kit',
    (SELECT id FROM asset_categories WHERE name = 'Networking'),
    'Ubiquiti', 'UDR-US', 'checked_out', 'good', 'Net Rack Drawer 2', '2026-04-02', 279.00, 'Branch-office staging router'),
  ('TOL-0001', 'SN-BSCH-24091',  'Bosch Laser Distance Measure',
    (SELECT id FROM asset_categories WHERE name = 'Tools & Field'),
    'Bosch', 'GLM165-40', 'available', 'good', 'Field Shelf C-02', '2025-10-15', 119.00, '2x AAA batteries installed'),
  ('TOL-0002', 'SN-DWL-55013',   'DeWalt 20V Cordless Drill Kit',
    (SELECT id FROM asset_categories WHERE name = 'Tools & Field'),
    'DeWalt', 'DCD791D2', 'maintenance', 'fair', 'Repair Bench 2', '2025-05-09', 269.00, 'Periodic chuck inspection and battery pack test'),
  ('ACC-0001', 'SN-ANK-71845',   'Anker 24K Power Bank 140W',
    (SELECT id FROM asset_categories WHERE name = 'Accessories'),
    'Anker', '737 PowerCore', 'available', 'excellent', 'IT Cage A-09', '2026-05-20', 149.00, 'Keep charged above 80%');

-- Active Checkouts (2 OVERDUE, 1 DUE TODAY, 2 UPCOMING)
INSERT INTO checkouts
  (checkout_code, asset_id, assigned_user, assigned_email, department, purpose, checked_out_by, checked_out_at, due_at, checkout_notes)
SELECT 'CHK-2026-0001', a.id, 'Brian Ochieng', 'brian.ochieng@example.com', 'Engineering',
       'Client API integration sprint', 'store.desk',
       DATE_SUB(NOW(), INTERVAL 11 DAY), DATE_SUB(NOW(), INTERVAL 4 DAY), 'Charger verified at desk'
  FROM assets a
 WHERE a.asset_tag = 'LPT-0001'
   AND NOT EXISTS (SELECT 1 FROM checkouts c WHERE c.checkout_code = 'CHK-2026-0001');

INSERT INTO checkouts
  (checkout_code, asset_id, assigned_user, assigned_email, department, purpose, checked_out_by, checked_out_at, due_at, checkout_notes)
SELECT 'CHK-2026-0002', a.id, 'Faith Wanjiku', 'faith.wanjiku@example.com', 'Marketing',
       'Product launch video shoot', 'media.desk',
       DATE_SUB(NOW(), INTERVAL 7 DAY), DATE_SUB(NOW(), INTERVAL 2 DAY), 'Lens cap & hood included'
  FROM assets a
 WHERE a.asset_tag = 'CAM-0001'
   AND NOT EXISTS (SELECT 1 FROM checkouts c WHERE c.checkout_code = 'CHK-2026-0002');

INSERT INTO checkouts
  (checkout_code, asset_id, assigned_user, assigned_email, department, purpose, checked_out_by, checked_out_at, due_at, checkout_notes)
SELECT 'CHK-2026-0003', a.id, 'David Kamau', 'david.kamau@example.com', 'Operations',
       'Quarterly town hall briefing', 'store.desk',
       DATE_SUB(NOW(), INTERVAL 1 DAY), TIMESTAMP(CURDATE(), '23:59:59'), 'Conference Room B setup'
  FROM assets a
 WHERE a.asset_tag = 'CAM-0003'
   AND NOT EXISTS (SELECT 1 FROM checkouts c WHERE c.checkout_code = 'CHK-2026-0003');

INSERT INTO checkouts
  (checkout_code, asset_id, assigned_user, assigned_email, department, purpose, checked_out_by, checked_out_at, due_at, checkout_notes)
SELECT 'CHK-2026-0004', a.id, 'Grace Mwangi', 'grace.mwangi@example.com', 'Field Support',
       'Site audit in Nakuru branch', 'store.desk',
       DATE_SUB(NOW(), INTERVAL 2 DAY), DATE_ADD(NOW(), INTERVAL 5 DAY), 'VPN pre-configured'
  FROM assets a
 WHERE a.asset_tag = 'LPT-0003'
   AND NOT EXISTS (SELECT 1 FROM checkouts c WHERE c.checkout_code = 'CHK-2026-0004');

INSERT INTO checkouts
  (checkout_code, asset_id, assigned_user, assigned_email, department, purpose, checked_out_by, checked_out_at, due_at, checkout_notes)
SELECT 'CHK-2026-0005', a.id, 'Samuel Njoroge', 'samuel.njoroge@example.com', 'IT Infrastructure',
       'Warehouse failover testing', 'net.lead',
       DATE_SUB(NOW(), INTERVAL 1 DAY), DATE_ADD(NOW(), INTERVAL 3 DAY), 'PoE injector packed'
  FROM assets a
 WHERE a.asset_tag = 'NET-0002'
   AND NOT EXISTS (SELECT 1 FROM checkouts c WHERE c.checkout_code = 'CHK-2026-0005');

-- Historical Returned Checkouts (demonstrates return_condition tracking)
INSERT INTO checkouts
  (checkout_code, asset_id, assigned_user, assigned_email, department, purpose, checked_out_by,
   checked_out_at, due_at, returned_at, received_by, return_condition, checkout_notes, return_notes)
SELECT 'CHK-2026-0006', a.id, 'Kevin Otieno', 'kevin.otieno@example.com', 'Design',
       'On-site stakeholder demo', 'store.desk',
       DATE_SUB(NOW(), INTERVAL 20 DAY), DATE_SUB(NOW(), INTERVAL 13 DAY),
       DATE_SUB(NOW(), INTERVAL 15 DAY), 'store.desk', 'damaged',
       'Checked out clean', 'Cracked trackpad glass reported; routed to maintenance'
  FROM assets a
 WHERE a.asset_tag = 'LPT-0004'
   AND NOT EXISTS (SELECT 1 FROM checkouts c WHERE c.checkout_code = 'CHK-2026-0006');

INSERT INTO checkouts
  (checkout_code, asset_id, assigned_user, assigned_email, department, purpose, checked_out_by,
   checked_out_at, due_at, returned_at, received_by, return_condition, checkout_notes, return_notes)
SELECT 'CHK-2026-0007', a.id, 'Mercy Achieng', 'mercy.achieng@example.com', 'Engineering',
       'Demo day keynote build', 'store.desk',
       DATE_SUB(NOW(), INTERVAL 30 DAY), DATE_SUB(NOW(), INTERVAL 25 DAY),
       DATE_SUB(NOW(), INTERVAL 26 DAY), 'store.desk', 'excellent',
       'Reset completed before loan', 'All cables intact, battery healthy'
  FROM assets a
 WHERE a.asset_tag = 'LPT-0002'
   AND NOT EXISTS (SELECT 1 FROM checkouts c WHERE c.checkout_code = 'CHK-2026-0007');

INSERT INTO checkouts
  (checkout_code, asset_id, assigned_user, assigned_email, department, purpose, checked_out_by,
   checked_out_at, due_at, returned_at, received_by, return_condition, checkout_notes, return_notes)
SELECT 'CHK-2026-0008', a.id, 'Samuel Njoroge', 'samuel.njoroge@example.com', 'IT Infrastructure',
       'Floor 3 RJ45 certification', 'net.lead',
       DATE_SUB(NOW(), INTERVAL 18 DAY), DATE_SUB(NOW(), INTERVAL 14 DAY),
       DATE_SUB(NOW(), INTERVAL 14 DAY), 'net.lead', 'good',
       'Remote adapter included', 'Minor scuff on protective boot'
  FROM assets a
 WHERE a.asset_tag = 'NET-0001'
   AND NOT EXISTS (SELECT 1 FROM checkouts c WHERE c.checkout_code = 'CHK-2026-0008');

INSERT INTO checkouts
  (checkout_code, asset_id, assigned_user, assigned_email, department, purpose, checked_out_by,
   checked_out_at, due_at, returned_at, received_by, return_condition, checkout_notes, return_notes)
SELECT 'CHK-2026-0009', a.id, 'Esther Mutua', 'esther.mutua@example.com', 'Media',
       'Podcast recording session', 'media.desk',
       DATE_SUB(NOW(), INTERVAL 12 DAY), DATE_SUB(NOW(), INTERVAL 10 DAY),
       DATE_SUB(NOW(), INTERVAL 9 DAY), 'media.desk', 'fair',
       'Both transmitters at 100%', 'Returned 1 day late; missing 1 windshield clip'
  FROM assets a
 WHERE a.asset_tag = 'CAM-0002'
   AND NOT EXISTS (SELECT 1 FROM checkouts c WHERE c.checkout_code = 'CHK-2026-0009');

-- Seed Audit Events
INSERT INTO asset_audit_logs (asset_id, action, actor, details)
SELECT a.id, 'RETURN_FLAGGED_MAINTENANCE', 'store.desk',
       JSON_OBJECT('checkout_code', 'CHK-2026-0006', 'return_condition', 'damaged', 'reason', 'Cracked trackpad glass')
  FROM assets a
 WHERE a.asset_tag = 'LPT-0004'
   AND NOT EXISTS (
     SELECT 1 FROM asset_audit_logs l WHERE l.asset_id = a.id AND l.action = 'RETURN_FLAGGED_MAINTENANCE'
   );

INSERT INTO asset_audit_logs (asset_id, action, actor, details)
SELECT a.id, 'CHECKED_OUT', 'store.desk',
       JSON_OBJECT('checkout_code', 'CHK-2026-0001', 'assigned_user', 'Brian Ochieng')
  FROM assets a
 WHERE a.asset_tag = 'LPT-0001'
   AND NOT EXISTS (
     SELECT 1 FROM asset_audit_logs l WHERE l.asset_id = a.id AND l.action = 'CHECKED_OUT'
   );

INSERT INTO asset_audit_logs (asset_id, action, actor, details)
SELECT a.id, 'CHECKED_OUT', 'media.desk',
       JSON_OBJECT('checkout_code', 'CHK-2026-0002', 'assigned_user', 'Faith Wanjiku')
  FROM assets a
 WHERE a.asset_tag = 'CAM-0001'
   AND NOT EXISTS (
     SELECT 1 FROM asset_audit_logs l WHERE l.asset_id = a.id AND l.action = 'CHECKED_OUT'
   );