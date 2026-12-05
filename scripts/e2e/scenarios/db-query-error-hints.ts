import { asRecord, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import { callTool, registerWorker, withMcp } from "./core-helpers";

// Postgres names the real column or table when a db-query guess is wrong.
const BAD_COLUMN = {
  sql: 'SELECT "createdAt" FROM script_runs LIMIT 1',
  hint: 'HINT: script_runs has no createdat: use "startedAt" (text that holds an ISO timestamp)',
};
const BAD_TABLE = { sql: "SELECT id FROM tasks LIMIT 1", hint: "HINT: use agent_tasks" };
const UNKNOWN_COLUMN = {
  sql: "SELECT nope FROM agents LIMIT 1",
  hint: "HINT: Run SELECT column_name FROM information_schema.columns WHERE table_name = 'agents'",
};
const TIMEOUT_HINT =
  "To search agent_tasks text, use the get-tasks search tool or the full-text index in a MATERIALIZED CTE, not task LIKE '%x%'.";
// Runs far past a 300 ms budget on both engines.
const SLOW_SQL =
  "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 1000000000) SELECT COUNT(*) AS n FROM c";

/**
 * Flow `db-query-error-hints` (SAV-7321): on Postgres, POST /api/db-query and the
 * db-query MCP tool add a HINT with the real name to an undefined column or table
 * error, and a timeout names the agent_tasks search path. On SQLite the error and
 * timeout texts stay as they were.
 */
export const dbQueryErrorHints: Scenario = {
  name: "db-query-error-hints",
  order: 9_469,
  async run(ctx) {
    const postgres = ctx.db.engine === "postgres";
    const agentId = await registerWorker(ctx, "db-query-hints");

    for (const probe of [BAD_COLUMN, BAD_TABLE, UNKNOWN_COLUMN]) {
      const response = await ctx.api("POST", "/api/db-query", { body: { sql: probe.sql } });
      // SQLite reads an unknown "quoted" name as a string literal and answers 200.
      expectStatus(response, postgres ? [400] : [200, 400], `HTTP db-query: ${probe.sql}`);
      const error = String(asRecord(response.json).error ?? "");
      if (postgres) {
        expect(
          error.includes(probe.hint),
          `HTTP ${probe.sql} has no "${probe.hint}": ${response.text}`,
        );
      } else {
        expect(!error.includes("HINT:"), `SQLite error got a hint: ${error}`);
      }
    }

    await withMcp(ctx, agentId, async (conn) => {
      const outcome = await callTool(conn, "db-query", { sql: BAD_TABLE.sql });
      expect(outcome.isError, `MCP db-query answered a bad table: ${outcome.text.slice(0, 300)}`);
      const text = `${outcome.text}\n${outcome.message}`;
      if (postgres) {
        expect(text.includes(BAD_TABLE.hint), `MCP error has no hint: ${text.slice(0, 500)}`);
      } else {
        expect(!text.includes("HINT:"), `SQLite MCP error got a hint: ${text.slice(0, 500)}`);
      }
    });

    // A short HTTP budget makes the slow query time out.
    await ctx.restartSut({ env: { DB_QUERY_HTTP_BUDGET_MS: "300" } });
    try {
      const response = await ctx.api("POST", "/api/db-query", { body: { sql: SLOW_SQL } });
      expectStatus(response, [408], "HTTP db-query over its budget");
      const body = asRecord(response.json);
      const message = String(body.message);
      expect(body.error === "db_query_timeout", `timeout error code: ${response.text}`);
      expect(message.includes("300ms budget"), `timeout message: ${message}`);
      expect(
        message.includes(TIMEOUT_HINT) === postgres,
        `${ctx.db.engine} timeout message ${postgres ? "lacks" : "has"} the search hint: ${message}`,
      );
    } finally {
      await ctx.restartSut();
    }
  },
};
