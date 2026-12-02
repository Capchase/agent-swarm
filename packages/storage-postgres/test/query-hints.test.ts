import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { QUERY_READER_TIMEOUT_HINT, QueryReaderTimeoutError } from "@desplega/storage";
import {
  dbQueryHint,
  KNOWN_COLUMN_ALIASES,
  KNOWN_TABLE_ALIASES,
  tablesOf,
} from "../src/query-hints";

/**
 * `dbQueryHint` (SAV-7321): one case per map entry, and a schema check that
 * fails when an alias names a table or column the Postgres migrations do not
 * create. Pure: no Postgres server needed.
 */

const COLUMN_CASES: { table: string; column: string; expected: string }[] = [
  { table: "script_runs", column: "createdAt", expected: '"startedAt"' },
  { table: "scripts", column: "agentId", expected: '"createdByAgentId"' },
  { table: "scripts", column: "ownerAgentId", expected: '"scopeId"' },
  { table: "scripts", column: "lastUpdatedAt", expected: '"updatedAt"' },
  { table: "workflows", column: "updatedAt", expected: '"lastUpdatedAt"' },
  { table: "scheduled_tasks", column: "updatedAt", expected: '"lastUpdatedAt"' },
  { table: "agents", column: "updatedAt", expected: '"lastUpdatedAt"' },
  { table: "swarm_config", column: "updatedAt", expected: '"lastUpdatedAt"' },
  { table: "skills", column: "updatedAt", expected: '"lastUpdatedAt"' },
  { table: "skills", column: "isSystemDefault", expected: '"systemDefault"' },
  { table: "workflow_runs", column: "createdAt", expected: '"startedAt"' },
  { table: "workflow_run_steps", column: "createdAt", expected: '"startedAt"' },
  { table: "pages", column: "designVersion", expected: "design_version" },
  { table: "kv_entries", column: "updatedAt", expected: "updated_at (epoch milliseconds)" },
  { table: "task_attachments", column: "taskId", expected: "task_id" },
  { table: "agent_tasks", column: "costUsd", expected: 'session_costs."totalCostUsd"' },
  { table: "agent_tasks", column: "totalCostUsd", expected: 'session_costs."totalCostUsd"' },
];

const TABLE_CASES: { table: string; expected: string }[] = [
  { table: "repos", expected: "use swarm_repos" },
  { table: "memories", expected: "use agent_memory" },
  { table: "memory", expected: "use agent_memory" },
  { table: "tasks", expected: "use agent_tasks" },
  { table: "schedules", expected: "use scheduled_tasks" },
  { table: "kv_store", expected: "use kv_entries" },
  { table: "agent_task_logs", expected: "use agent_log" },
  { table: "task_progress", expected: "use agent_log" },
  { table: "script_run_steps", expected: "use script_run_journal" },
  { table: "oauth_tokens", expected: "no such table; use the get-oauth-access-token MCP tool" },
];

describe("dbQueryHint: 42703 undefined_column", () => {
  test("every column alias has a case", () => {
    const mapped = Object.entries(KNOWN_COLUMN_ALIASES).flatMap(([table, cols]) =>
      Object.keys(cols).map((col) => `${table}.${col}`),
    );
    const cased = COLUMN_CASES.map((c) => `${c.table}.${c.column.toLowerCase()}`);
    expect(cased.sort()).toEqual(mapped.sort());
  });

  for (const { table, column, expected } of COLUMN_CASES) {
    test(`${table}.${column}`, () => {
      // Quoted: Postgres keeps the case.
      const quoted = dbQueryHint(
        "42703",
        `column "${column}" does not exist`,
        `SELECT "${column}" FROM ${table} LIMIT 1`,
      );
      expect(quoted).toContain(expected);
      // Unquoted and qualified: Postgres folds to lower case.
      const folded = dbQueryHint(
        "42703",
        `column t.${column.toLowerCase()} does not exist`,
        `SELECT t.${column} FROM public.${table} AS t JOIN agents a ON true`,
      );
      expect(folded).toContain(expected);
    });
  }

  test("an unknown column falls back to information_schema for the table", () => {
    expect(
      dbQueryHint("42703", 'column "nope" does not exist', "SELECT nope FROM agent_tasks"),
    ).toBe("Run SELECT column_name FROM information_schema.columns WHERE table_name = 'agent_tasks'");
  });

  test("the fallback lists every table when the query names several", () => {
    expect(
      dbQueryHint(
        "42703",
        'column "nope" does not exist',
        "SELECT nope FROM agent_tasks t JOIN session_costs c ON c.\"taskId\" = t.id",
      ),
    ).toContain("table_name IN ('agent_tasks', 'session_costs')");
  });

  test("tablesOf reads FROM and JOIN with aliases", () => {
    expect(tablesOf('SELECT 1 FROM "scripts" s LEFT JOIN script_runs AS r ON true WHERE 1=1')).toEqual(
      [
        { table: "scripts", alias: "s", written: "scripts" },
        { table: "script_runs", alias: "r", written: "script_runs" },
      ],
    );
  });

  // Review B1: a bare JOIN after a table must not be read as its alias.
  test("an unaliased JOIN still finds the joined table", () => {
    expect(
      dbQueryHint(
        "42703",
        'column script_runs.createdat does not exist',
        "SELECT script_runs.createdat FROM agents JOIN script_runs ON true",
      ),
    ).toBe('script_runs has no createdat: use "startedAt" (text that holds an ISO timestamp)');
    expect(tablesOf("SELECT 1 FROM agents JOIN script_runs ON true").map((t) => t.table)).toEqual([
      "agents",
      "script_runs",
    ]);
  });

  test("an aliased JOIN finds the joined table through its alias", () => {
    expect(
      dbQueryHint(
        "42703",
        "column r.createdat does not exist",
        "SELECT r.createdat FROM agents a JOIN script_runs r ON true",
      ),
    ).toBe('script_runs has no createdat: use "startedAt" (text that holds an ISO timestamp)');
  });

  test("a LEFT JOIN after an unaliased table finds the joined table", () => {
    expect(
      dbQueryHint(
        "42703",
        "column script_runs.createdat does not exist",
        "SELECT script_runs.createdat FROM agents LEFT JOIN script_runs ON true",
      ),
    ).toBe('script_runs has no createdat: use "startedAt" (text that holds an ISO timestamp)');
  });

  test("no SQL keyword is taken as an alias", () => {
    for (const keyword of [
      "JOIN x",
      "LEFT JOIN x",
      "RIGHT JOIN x",
      "INNER JOIN x",
      "FULL OUTER JOIN x",
      "CROSS JOIN x",
      "NATURAL JOIN x",
      "WHERE true",
      "GROUP BY 1",
      "ORDER BY 1",
      "LIMIT 1",
      "OFFSET 1",
      "UNION SELECT 1",
    ]) {
      expect(tablesOf(`SELECT 1 FROM agents ${keyword}`)[0]).toEqual({
        table: "agents",
        alias: null,
        written: "agents",
      });
    }
  });

  // Review B2: the fallback must never echo a comment, a string or free text.
  test("the fallback never echoes a token from a comment or a string literal", () => {
    // Mixed case on purpose: an echo that changes case still fails the check.
    const marker = "Private_Marker_Text";
    for (const sql of [
      `SELECT nope FROM agents -- FROM ${marker}`,
      `SELECT nope FROM agents /* JOIN ${marker} */`,
      `SELECT nope FROM agents WHERE name = 'from ${marker}'`,
      `SELECT nope FROM agents WHERE name = E'join ${marker}'`,
      `SELECT nope FROM agents WHERE name = $$from ${marker}$$`,
    ]) {
      const hint = dbQueryHint("42703", 'column "nope" does not exist', sql) ?? "";
      expect(hint).toBe(
        "Run SELECT column_name FROM information_schema.columns WHERE table_name = 'agents'",
      );
      expect(hint.toLowerCase()).not.toContain(marker.toLowerCase());
    }
  });

  test("the fallback echoes only lower-case identifiers as written", () => {
    const hint =
      dbQueryHint(
        "42703",
        'column "nope" does not exist',
        'SELECT nope FROM "Sk_Live_AbCdEf" JOIN SK_LIVE_XYZ ON true',
      ) ?? "";
    expect(hint).toBe(
      "Run SELECT column_name FROM information_schema.columns WHERE table_name = '<table>'",
    );
  });
});

describe("dbQueryHint: 42P01 undefined_table", () => {
  test("every table alias has a case", () => {
    expect(TABLE_CASES.map((c) => c.table).sort()).toEqual(Object.keys(KNOWN_TABLE_ALIASES).sort());
  });

  for (const { table, expected } of TABLE_CASES) {
    test(table, () => {
      expect(
        dbQueryHint("42P01", `relation "${table}" does not exist`, `SELECT * FROM ${table}`),
      ).toBe(expected);
    });
  }

  test("an unknown table has no hint", () => {
    expect(dbQueryHint("42P01", 'relation "nope" does not exist', "SELECT * FROM nope")).toBeNull();
  });
});

describe("dbQueryHint: 42883 undefined_function", () => {
  test("timestamptz minus text", () => {
    expect(
      dbQueryHint("42883", "operator does not exist: timestamp with time zone - text", ""),
    ).toContain('"startedAt"::timestamptz');
  });

  test("text ->> (JSON in a text column)", () => {
    expect(dbQueryHint("42883", "operator does not exist: text ->> unknown", "")).toContain(
      "col::jsonb",
    );
    expect(dbQueryHint("42883", "operator does not exist: text -> unknown", "")).toContain(
      "col::jsonb",
    );
  });

  test("boolean = integer", () => {
    expect(dbQueryHint("42883", "operator does not exist: boolean = integer", "")).toContain(
      "Flags are boolean",
    );
  });

  test("jsonb LIKE", () => {
    expect(dbQueryHint("42883", "operator does not exist: jsonb ~~* unknown", "")).toContain(
      "col::text ILIKE",
    );
  });

  test("another operator has no hint", () => {
    expect(dbQueryHint("42883", "operator does not exist: integer @@ integer", "")).toBeNull();
  });
});

describe("dbQueryHint: other SQLSTATEs", () => {
  test("42809 ANY/ALL on jsonb tags", () => {
    expect(
      dbQueryHint("42809", "op ANY/ALL (array) requires array on right side", ""),
    ).toBe("tags is jsonb: use tags ? 'x'");
  });

  test("2201B invalid regex", () => {
    expect(
      dbQueryHint("2201B", "invalid regular expression: invalid repetition count(s)", ""),
    ).toContain(".{0,255}");
  });

  test("a syntax error has no hint", () => {
    expect(dbQueryHint("42601", 'syntax error at or near "FORM"', "")).toBeNull();
    expect(dbQueryHint(undefined, "boom", "")).toBeNull();
  });
});

test("the timeout error names the agent_tasks search path", () => {
  expect(new QueryReaderTimeoutError(5000).message).toContain(QUERY_READER_TIMEOUT_HINT);
  expect(QUERY_READER_TIMEOUT_HINT).toContain("MATERIALIZED CTE");
});

/** Tables and their columns as the Postgres migrations leave them. */
function migratedSchema(): Map<string, Set<string>> {
  const dir = join(import.meta.dir, "../../../src/be/migrations/postgres");
  const files = readdirSync(dir)
    .filter((f) => /^\d+_.*\.sql$/.test(f))
    .sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10));
  const schema = new Map<string, Set<string>>();
  for (const file of files) {
    const text = readFileSync(join(dir, file), "utf8");
    for (const m of text.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?"?(\w+)"? \(([\s\S]*?)\n\);/g)) {
      const cols = new Set<string>();
      for (const line of (m[2] ?? "").split("\n")) {
        const col = /^\s+"(\w+)"/.exec(line)?.[1];
        if (col) cols.add(col);
      }
      schema.set(m[1] ?? "", cols);
    }
    for (const m of text.matchAll(/ALTER TABLE "?(\w+)"? ADD COLUMN (?:IF NOT EXISTS )?"?(\w+)"?/g)) {
      schema.get(m[1] ?? "")?.add(m[2] ?? "");
    }
    for (const m of text.matchAll(/ALTER TABLE "?(\w+)"? DROP COLUMN (?:IF EXISTS )?"?(\w+)"?/g)) {
      schema.get(m[1] ?? "")?.delete(m[2] ?? "");
    }
    for (const m of text.matchAll(/DROP TABLE (?:IF EXISTS )?"?(\w+)"?/g)) {
      schema.delete(m[1] ?? "");
    }
  }
  return schema;
}

describe("alias targets exist in the Postgres schema", () => {
  const schema = migratedSchema();

  test("the schema parse found the baseline", () => {
    expect(schema.get("agent_tasks")?.has("output")).toBe(true);
  });

  for (const [table, cols] of Object.entries(KNOWN_COLUMN_ALIASES)) {
    for (const [col, alias] of Object.entries(cols)) {
      test(`${table}.${col} -> ${alias.targets.join(", ")}`, () => {
        expect(schema.has(table)).toBe(true);
        for (const target of alias.targets) {
          const [t, c] = target.includes(".") ? target.split(".") : [table, target];
          expect(schema.get(t ?? "")?.has(c ?? "")).toBe(true);
        }
      });
    }
  }

  for (const [table, alias] of Object.entries(KNOWN_TABLE_ALIASES)) {
    test(`${table} -> ${alias.target ?? "(none)"}`, () => {
      // The guessed name must stay missing, or the hint would be wrong.
      expect(schema.has(table)).toBe(false);
      if (alias.target) expect(schema.has(alias.target)).toBe(true);
    });
  }
});
