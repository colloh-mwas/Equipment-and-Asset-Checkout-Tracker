USE assettrack_db;

-- 1. Dashboard KPI strip snapshot
SELECT * FROM v_asset_summary_stats;

-- 2. Full inventory ordered with Overdue items pinned to the top
SELECT asset_tag, serial_number, name, category_name, display_status,
       condition_status, assigned_user, due_at, days_overdue
  FROM v_asset_inventory
 ORDER BY is_overdue DESC,
          FIELD(status, 'checked_out', 'maintenance', 'available', 'retired'),
          due_at ASC,
          name ASC;

-- 3. Overdue aging report (portfolio flex filter)
SELECT checkout_code, asset_tag, asset_name, assigned_user, department,
       due_at, days_overdue, hours_overdue
  FROM v_overdue_checkouts;

-- 4. Inventory breakdown by category & status
SELECT
  cat.name                                          AS category,
  COUNT(a.id)                                       AS total_items,
  SUM(a.status = 'available')                       AS available,
  SUM(a.status = 'checked_out')                     AS checked_out,
  SUM(a.status = 'maintenance')                     AS maintenance,
  COALESCE(SUM(a.purchase_cost), 0.00)              AS category_value
  FROM asset_categories cat
  LEFT JOIN assets a ON a.category_id = cat.id
 GROUP BY cat.id, cat.name
 ORDER BY total_items DESC;

-- 5. Borrower accountability report (checkouts, late returns, damaged returns)
SELECT
  c.assigned_user,
  COALESCE(c.department, 'Unassigned')              AS department,
  COUNT(*)                                          AS total_loans,
  SUM(c.returned_at IS NULL)                        AS active_loans,
  SUM(c.returned_at IS NULL AND c.due_at < NOW())   AS currently_overdue,
  SUM(c.returned_at > c.due_at)                     AS returned_late,
  SUM(c.return_condition = 'damaged')               AS damaged_returns
  FROM checkouts c
 GROUP BY c.assigned_user, c.department
 ORDER BY currently_overdue DESC, damaged_returns DESC, total_loans DESC;

-- 6. Average loan duration (hours) per category for returned assets
SELECT
  cat.name AS category,
  COUNT(c.id) AS completed_loans,
  ROUND(AVG(TIMESTAMPDIFF(HOUR, c.checked_out_at, c.returned_at)), 1) AS avg_hours_out
  FROM checkouts c
  INNER JOIN assets a ON a.id = c.asset_id
  INNER JOIN asset_categories cat ON cat.id = a.category_id
 WHERE c.returned_at IS NOT NULL
 GROUP BY cat.id, cat.name;

-- 7. Full lifecycle timeline for one specific asset by tag or serial number
SELECT l.created_at, l.action, l.actor, l.details
  FROM asset_audit_logs l
  INNER JOIN assets a ON a.id = l.asset_id
 WHERE a.asset_tag = 'LPT-0004' OR a.serial_number = 'SN-HPZB-30194'
 ORDER BY l.created_at DESC, l.id DESC;

-- 8. Items due back within the next 48 hours (reminder queue)
SELECT c.checkout_code, a.asset_tag, a.name, c.assigned_user, c.assigned_email, c.due_at
  FROM checkouts c
  INNER JOIN assets a ON a.id = c.asset_id
 WHERE c.returned_at IS NULL
   AND c.due_at BETWEEN NOW() AND DATE_ADD(NOW(), INTERVAL 48 HOUR)
 ORDER BY c.due_at ASC;