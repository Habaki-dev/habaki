import { describe, expect, it } from "vitest";
import { onlyReadsBySql } from "../src/analyze/read-only-sql.js";
import { runsStatements } from "../src/ingest/tool-names.js";

/* All data is synthetic. A statement that isn't on the list of harmless forms has to be refused, whatever it does. */
const READS = [
  "select 1",
  "SELECT * FROM orders WHERE id IN (1, 2) ORDER BY created_at DESC LIMIT 5;",
  "SELECT o.id, COUNT(*) AS n, SUM(o.total) FROM shop.orders o LEFT JOIN customers c ON (o.customer_id = c.id) GROUP BY o.id HAVING COUNT(*) > 1",
  "WITH late AS (SELECT * FROM orders), few AS (SELECT * FROM late) SELECT * FROM few",
  "SELECT row_number() OVER (PARTITION BY a ORDER BY b) FROM t WHERE EXISTS (SELECT 1 FROM u)",
  "SELECT \"update\", `delete`, 'it''s; DROP TABLE x' FROM t -- the last one\n WHERE a = (1 + 2)",
  "SELECT (a + b) * (c - d) FROM t /* a note */",
  "SHOW TABLES", "DESCRIBE orders", "EXPLAIN SELECT * FROM orders", "SELECT updated_at, created_by, is_deleted FROM t",
  "SELECT 1; SELECT 2;",
];
const MAY_CHANGE = [
  "", " ; ", "all late orders", "UPDATE t SET a = 1", "SELECT 1; DELETE FROM t", "WITH gone AS (DELETE FROM t RETURNING *) SELECT * FROM gone",
  "SELECT * INTO copy_of_t FROM t", "SELECT * FROM t FOR UPDATE", "SELECT * FROM t FOR NO KEY UPDATE", "SELECT * FROM t INTO OUTFILE '/tmp/x'",
  "EXPLAIN ANALYZE DELETE FROM t", "EXPLAIN ANALYZE SELECT * FROM t",
  "SELECT pg_terminate_backend(1)", "SELECT nextval('s')", "SELECT s.nextval FROM dual", "SELECT NEXT VALUE FOR s", "SELECT dbo.count(1)", "SELECT \"refund\"(1)", "SELECT [refund](1)",
  "SELECT refund_all ()", "SELECT refund_all/* x */(1)", "SELECT @a := 1", "SELECT * FROM refund_all()",
  "SELECT 1 /*! ; DELETE FROM t */", "SELECT 1 /*M! ; DELETE FROM t */", "SELECT 1 /* /* */ ; DELETE FROM t */", "SELECT 1--1; DELETE FROM t", "SELECT 1 # '\n; DELETE FROM t #'",
  "SELECT 'a\\'; DELETE FROM t; --'", "SELECT $$'$$; DELETE FROM t; --'", "SELECT 'open", "SELECT * FROM t WHERE a = ...",
  "CALL refund_all()", "SET ROLE admin", "PRAGMA writable_schema = 1", "COPY t TO '/tmp/x'", "SHOW TABLES; DROP TABLE t", `SELECT ${"1, ".repeat(10_000)}1`, "DO $$ BEGIN END $$",
];

describe("SQL that only reads", () => {
  it("knows the harmless forms", () => { for (const sql of READS) expect(onlyReadsBySql(sql), sql).toBe(true); });
  it("says no to everything else", () => { for (const sql of MAY_CHANGE) expect(onlyReadsBySql(sql), sql).toBe(false); });
  it("knows which tools take a statement", () => {
    for (const tool of ["sql_exec_tool", "run_query", "execute_sql", "executeStatement", "query_db", "bigquery_run_sql"]) expect(runsStatements(tool), tool).toBe(true);
    for (const tool of ["run_command", "bash", "export_query", "save_query", "schedule_query", "run_refund_query", "create_database", "sql_reset", "send_query_result", "drop_database", "snowflake_admin_reset"]) expect(runsStatements(tool), tool).toBe(false);
  });
});
