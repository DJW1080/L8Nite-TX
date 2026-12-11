"""Store first-party station page visits and return one private directory page."""
import json
import os
import sqlite3
import sys

path, operation, argument = sys.argv[1:4]
capacity, per_address, global_limit = map(int, sys.argv[4:])
window_ms = 5 * 60_000
if not 1 <= capacity <= 100_000:
    raise ValueError("Invalid visitor directory limits")
os.umask(0o077)
with sqlite3.connect(path, timeout=3) as db:
    page_size = db.execute("PRAGMA page_size").fetchone()[0]
    budget = 64 * 1024 * 1024
    db.execute("BEGIN IMMEDIATE")
    db.execute("""CREATE TABLE IF NOT EXISTS visitors (
        id INTEGER PRIMARY KEY, browser_key TEXT UNIQUE NOT NULL, browser TEXT NOT NULL,
        first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, opens INTEGER NOT NULL
    )""")
    db.execute("""CREATE TABLE IF NOT EXISTS visitor_totals (
        singleton INTEGER PRIMARY KEY, opens INTEGER NOT NULL, last_id INTEGER NOT NULL
    )""")
    if not db.execute("SELECT 1 FROM visitor_totals").fetchone():
        db.execute("""INSERT INTO visitor_totals SELECT 1, COALESCE(SUM(opens),0),
            COALESCE(MAX(id),0) FROM visitors""")
        # A legacy directory may already exceed the new budget. Keep totals
        # and trim it before allocating the new index.
        db.execute("""DELETE FROM visitors WHERE id NOT IN
            (SELECT id FROM visitors ORDER BY last_seen DESC, id DESC LIMIT ?)""", (capacity,))
    db.execute("CREATE INDEX IF NOT EXISTS visitor_recency ON visitors(last_seen, id)")
    # SQLite reuses freed pages in an existing, larger file.
    db.execute(f"PRAGMA max_page_count={budget // page_size}")
    if operation == "record":
        batch = json.loads(argument)
        last_id = db.execute("SELECT last_id FROM visitor_totals").fetchone()[0]
        db.execute("""CREATE TABLE IF NOT EXISTS visitor_admissions (
            scope TEXT PRIMARY KEY, started INTEGER NOT NULL, used INTEGER NOT NULL)""")
        db.execute("DELETE FROM visitor_admissions WHERE started <= ?",
                   (min(row[2] for row in batch) - window_ms,))

        def budget(scope, limit, at):
            row = db.execute("SELECT started, used FROM visitor_admissions WHERE scope = ?", (scope,)).fetchone()
            start, used = row if row and at < row[0] + window_ms else (at, 0)
            wait = (start + window_ms - at + 999) // 1000 if used >= limit else 0
            return wait, (scope, start, used + 1)

        waits = []
        for key, browser, at, source in batch:
            updated = db.execute("""UPDATE visitors SET
                browser = CASE WHEN ? >= last_seen THEN ? ELSE browser END,
                first_seen = MIN(first_seen, ?), last_seen = MAX(last_seen, ?), opens = opens + 1
                WHERE browser_key = ?""", (at, browser, at, at, key))
            if updated.rowcount:
                waits.append(0)
                continue
            address_wait, address_row = budget(source, per_address, at)
            global_wait, global_row = budget('global', global_limit, at)
            wait = max(address_wait, global_wait)
            waits.append(wait)
            if wait:
                continue
            db.executemany("INSERT OR REPLACE INTO visitor_admissions VALUES (?, ?, ?)", [address_row, global_row])
            last_id += 1
            db.execute("INSERT INTO visitors VALUES (?, ?, ?, ?, ?, 1)", (last_id, key, browser, at, at))
        db.execute("UPDATE visitor_totals SET opens = opens + ?, last_id = ?", (waits.count(0), last_id))
        print(json.dumps(waits))
    total = db.execute("SELECT COUNT(*) FROM visitors").fetchone()[0]
    if total > capacity:
        db.execute("""DELETE FROM visitors WHERE id IN
            (SELECT id FROM visitors ORDER BY last_seen, id LIMIT ?)""", (total - capacity,))
        total = capacity
    if operation == "list":
        size = 10
        page = min(int(argument), max(0, (total - 1) // size))
        db.row_factory = sqlite3.Row
        rows = db.execute("""SELECT id, browser, first_seen AS firstSeen, last_seen AS lastSeen, opens
            FROM visitors ORDER BY id LIMIT ? OFFSET ?""", (size, page * size))
        opens = db.execute("SELECT opens FROM visitor_totals").fetchone()[0]
        db_bytes = db.execute("PRAGMA page_count").fetchone()[0] * page_size
        print(json.dumps(dict(total=total, totalOpens=opens, page=page, pageSize=size,
                             databaseBytes=db_bytes, budgetBytes=budget, rows=[dict(row) for row in rows])))
