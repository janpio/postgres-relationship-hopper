#!/usr/bin/env node

const { Pool } = require("pg");
const express = require("express");
const path = require("path");

const connString = process.argv[2];
if (!connString) {
  console.error("Usage: hopper <postgres-connection-string>");
  console.error("  e.g. hopper postgres://user:pass@localhost:5432/mydb");
  process.exit(1);
}

const pool = new Pool({ connectionString: connString });
const app = express();
app.use(express.json());

// ---------- API ----------

// Get all tables
app.get("/api/tables", async (req, res) => {
  try {
    const query = `
      SELECT table_schema, table_name 
      FROM information_schema.tables 
      WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
        AND LEFT(table_schema, 1) != '_'
        AND table_type = 'BASE TABLE'
      ORDER BY table_schema, table_name
    `;
    console.log("[/api/tables] Running query...");
    const { rows } = await pool.query(query);
    console.log(`[/api/tables] Found ${rows.length} tables`);
    if (rows.length === 0) {
      // Debug: show ALL schemas
      const all = await pool.query(`SELECT DISTINCT table_schema FROM information_schema.tables ORDER BY table_schema`);
      console.log("[/api/tables] All schemas in DB:", all.rows.map(r => r.table_schema));
    } else {
      const schemas = [...new Set(rows.map(r => r.table_schema))];
      console.log("[/api/tables] Schemas:", schemas);
    }
    res.json(rows);
  } catch (e) {
    console.error("[/api/tables] Error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// Get columns for a table
app.get("/api/tables/:schema/:table/columns", async (req, res) => {
  try {
    const { schema, table } = req.params;
    const { rows } = await pool.query(
      `SELECT column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = $2
       ORDER BY ordinal_position`,
      [schema, table]
    );
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Get FK relationships (forward: this table references others)
app.get("/api/tables/:schema/:table/fks", async (req, res) => {
  try {
    const { schema, table } = req.params;
    const { rows } = await pool.query(
      `SELECT
         src_att.attname AS from_column,
         tgt_ns.nspname AS to_schema,
         tgt_cl.relname AS to_table,
         tgt_att.attname AS to_column,
         con.conname AS constraint_name
       FROM pg_catalog.pg_constraint con
       JOIN pg_catalog.pg_class src_cl ON con.conrelid = src_cl.oid
       JOIN pg_catalog.pg_namespace src_ns ON src_cl.relnamespace = src_ns.oid
       JOIN pg_catalog.pg_class tgt_cl ON con.confrelid = tgt_cl.oid
       JOIN pg_catalog.pg_namespace tgt_ns ON tgt_cl.relnamespace = tgt_ns.oid
       JOIN pg_catalog.pg_attribute src_att ON src_att.attrelid = con.conrelid AND src_att.attnum = ANY(con.conkey)
       JOIN pg_catalog.pg_attribute tgt_att ON tgt_att.attrelid = con.confrelid AND tgt_att.attnum = ANY(con.confkey)
       WHERE con.contype = 'f'
         AND src_ns.nspname = $1 AND src_cl.relname = $2`,
      [schema, table]
    );
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Get reverse FK relationships (other tables referencing this one)
app.get("/api/tables/:schema/:table/reverse-fks", async (req, res) => {
  try {
    const { schema, table } = req.params;
    const { rows } = await pool.query(
      `SELECT
         src_ns.nspname AS from_schema,
         src_cl.relname AS from_table,
         src_att.attname AS from_column,
         tgt_att.attname AS to_column,
         con.conname AS constraint_name
       FROM pg_catalog.pg_constraint con
       JOIN pg_catalog.pg_class src_cl ON con.conrelid = src_cl.oid
       JOIN pg_catalog.pg_namespace src_ns ON src_cl.relnamespace = src_ns.oid
       JOIN pg_catalog.pg_class tgt_cl ON con.confrelid = tgt_cl.oid
       JOIN pg_catalog.pg_namespace tgt_ns ON tgt_cl.relnamespace = tgt_ns.oid
       JOIN pg_catalog.pg_attribute src_att ON src_att.attrelid = con.conrelid AND src_att.attnum = ANY(con.conkey)
       JOIN pg_catalog.pg_attribute tgt_att ON tgt_att.attrelid = con.confrelid AND tgt_att.attnum = ANY(con.confkey)
       WHERE con.contype = 'f'
         AND tgt_ns.nspname = $1 AND tgt_cl.relname = $2
         AND LEFT(src_ns.nspname, 1) != '_'
       ORDER BY src_cl.relname, src_att.attname`,
      [schema, table]
    );
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Count reverse FK references for a row
// Body: { reverseFks: [{from_schema, from_table, from_column, to_column}], row: {col: val} }
app.post("/api/reverse-fk-counts", async (req, res) => {
  try {
    const { reverseFks, row } = req.body;
    if (!reverseFks) return res.json([]);

    // Deduplicate
    const seen = new Set();
    const unique = reverseFks.filter(rfk => {
      const key = `${rfk.from_schema}.${rfk.from_table}.${rfk.from_column}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    const results = await Promise.all(unique.map(async (rfk) => {
      // Validate names
      if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(rfk.from_schema) ||
          !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(rfk.from_table) ||
          !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(rfk.from_column)) {
        return { ...rfk, count: 0 };
      }
      try {
        if (row) {
          // Count rows referencing a specific value
          const val = row[rfk.to_column];
          if (val === null || val === undefined) {
            return { ...rfk, count: 0 };
          }
          const { rows } = await pool.query(
            `SELECT COUNT(*) as c FROM "${rfk.from_schema}"."${rfk.from_table}" WHERE "${rfk.from_column}"::text = $1`,
            [String(val)]
          );
          return { ...rfk, count: parseInt(rows[0].c) };
        } else {
          // Count all non-null FK references (total for the table)
          const { rows } = await pool.query(
            `SELECT COUNT(*) as c FROM "${rfk.from_schema}"."${rfk.from_table}" WHERE "${rfk.from_column}" IS NOT NULL`
          );
          return { ...rfk, count: parseInt(rows[0].c) };
        }
      } catch {
        return { ...rfk, count: 0 };
      }
    }));

    res.json(results);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/tables/:schema/:table/pk", async (req, res) => {
  try {
    const { schema, table } = req.params;
    const { rows } = await pool.query(
      `SELECT kcu.column_name
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
       WHERE tc.constraint_type = 'PRIMARY KEY'
         AND tc.table_schema = $1 AND tc.table_name = $2
       ORDER BY kcu.ordinal_position`,
      [schema, table]
    );
    res.json(rows.map((r) => r.column_name));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Browse rows with optional filters
app.post("/api/tables/:schema/:table/rows", async (req, res) => {
  try {
    const { schema, table } = req.params;
    const { filters = [], limit = 50, offset = 0 } = req.body;

    // Validate schema/table names (alphanumeric + underscore only)
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(schema) || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table)) {
      return res.status(400).json({ error: "Invalid schema or table name" });
    }

    let whereClause = "";
    const params = [];
    if (filters.length > 0) {
      const conditions = filters.map((f, i) => {
        // Validate column name
        if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(f.column)) {
          throw new Error("Invalid column name: " + f.column);
        }
        if (f.op === "IS NULL") {
          return `"${f.column}" IS NULL`;
        }
        if (f.op === "IS NOT NULL") {
          return `"${f.column}" IS NOT NULL`;
        }
        params.push(f.value);
        const op = f.op === "like" ? "ILIKE" : "=";
        const val = f.op === "like" ? `$${params.length}` : `$${params.length}`;
        return `"${f.column}"::text ${op} ${val}`;
      });
      whereClause = "WHERE " + conditions.join(" AND ");
    }

    // Get total count
    const countResult = await pool.query(
      `SELECT COUNT(*) as total FROM "${schema}"."${table}" ${whereClause}`,
      params
    );

    // Get rows
    params.push(limit);
    params.push(offset);
    const { rows } = await pool.query(
      `SELECT * FROM "${schema}"."${table}" ${whereClause} LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    res.json({
      rows,
      total: parseInt(countResult.rows[0].total),
      limit,
      offset,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Get row count for a table
app.get("/api/tables/:schema/:table/count", async (req, res) => {
  try {
    const { schema, table } = req.params;
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(schema) || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table)) {
      return res.status(400).json({ error: "Invalid schema or table name" });
    }
    const { rows } = await pool.query(`SELECT COUNT(*) as total FROM "${schema}"."${table}"`);
    res.json({ total: parseInt(rows[0].total) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---------- Serve frontend ----------
app.use(express.static(path.join(__dirname, "public")));
app.get("/{*splat}", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// ---------- Start ----------
const PORT = process.env.PORT || 4444;

pool.query("SELECT 1").then(() => {
  console.log("✓ Connected to database");
  app.listen(PORT, () => {
    console.log(`🐇 Hopper running at http://localhost:${PORT}`);
    // Try to open browser
    const { exec } = require("child_process");
    const cmd =
      process.platform === "darwin" ? "open" :
      process.platform === "win32" ? "start" : "xdg-open";
    exec(`${cmd} http://localhost:${PORT}`);
  });
}).catch((e) => {
  console.error("✗ Failed to connect:", e.message);
  process.exit(1);
});
