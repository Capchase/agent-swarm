/**
 * Hints for the errors `db-query` callers hit most on Postgres (SAV-7321).
 *
 * Postgres names the column or table it cannot find, but it does not list
 * the real names, so a caller guesses again. {@link dbQueryHint} maps the
 * SQLSTATE, the message and the SQL text to one line that names the real
 * column, table or cast. It is pure: it never runs a query.
 *
 * Every alias target must exist in the Postgres schema. The unit test reads
 * `src/be/migrations/postgres/*.sql` and fails when one does not.
 */

const SQLSTATE_UNDEFINED_COLUMN = "42703";
const SQLSTATE_UNDEFINED_TABLE = "42P01";
const SQLSTATE_UNDEFINED_FUNCTION = "42883";
const SQLSTATE_WRONG_OBJECT_TYPE = "42809";
const SQLSTATE_INVALID_REGULAR_EXPRESSION = "2201B";

/** A column a caller guessed, and what to use instead. */
export type ColumnAlias = {
  /** Columns the hint names, as `column` (same table) or `table.column`. */
  targets: readonly string[];
  hint: string;
};

/** A table a caller guessed, and what to use instead. */
export type TableAlias = {
  /** The table the hint names, or null when there is no table to use. */
  target: string | null;
  hint: string;
};

const LAST_UPDATED_AT: ColumnAlias = { targets: ["lastUpdatedAt"], hint: 'use "lastUpdatedAt"' };
const STARTED_AT: ColumnAlias = { targets: ["startedAt"], hint: 'use "startedAt"' };
const SCRIPTS_OWNER: ColumnAlias = {
  targets: ["createdByAgentId", "scope", "scopeId"],
  hint: `scripts has no agent column: use "createdByAgentId", or scope = 'agent' AND "scopeId" = '<agentId>'`,
};
const TASK_COST: ColumnAlias = {
  targets: ["session_costs.totalCostUsd", "session_costs.taskId"],
  hint: 'agent_tasks has no cost column: SUM(session_costs."totalCostUsd") joined on session_costs."taskId" = agent_tasks.id',
};

/** Keys are lower case: Postgres folds unquoted identifiers before it reports them. */
export const KNOWN_COLUMN_ALIASES: Readonly<Record<string, Readonly<Record<string, ColumnAlias>>>> =
  {
    script_runs: {
      createdat: {
        targets: ["startedAt"],
        hint: 'use "startedAt" (text that holds an ISO timestamp)',
      },
    },
    scripts: {
      agentid: SCRIPTS_OWNER,
      owneragentid: SCRIPTS_OWNER,
      lastupdatedat: { targets: ["updatedAt"], hint: 'use "updatedAt"' },
    },
    workflows: { updatedat: LAST_UPDATED_AT },
    scheduled_tasks: { updatedat: LAST_UPDATED_AT },
    agents: { updatedat: LAST_UPDATED_AT },
    swarm_config: { updatedat: LAST_UPDATED_AT },
    skills: {
      updatedat: LAST_UPDATED_AT,
      issystemdefault: { targets: ["systemDefault"], hint: 'use "systemDefault"' },
    },
    workflow_runs: { createdat: STARTED_AT },
    workflow_run_steps: { createdat: STARTED_AT },
    pages: { designversion: { targets: ["design_version"], hint: "use design_version" } },
    kv_entries: {
      updatedat: { targets: ["updated_at"], hint: "use updated_at (epoch milliseconds)" },
    },
    task_attachments: { taskid: { targets: ["task_id"], hint: "use task_id" } },
    agent_tasks: { costusd: TASK_COST, totalcostusd: TASK_COST },
  };

/** Keys are lower case, as Postgres reports the name. */
export const KNOWN_TABLE_ALIASES: Readonly<Record<string, TableAlias>> = {
  repos: { target: "swarm_repos", hint: "use swarm_repos" },
  memories: { target: "agent_memory", hint: "use agent_memory" },
  memory: { target: "agent_memory", hint: "use agent_memory" },
  tasks: { target: "agent_tasks", hint: "use agent_tasks" },
  schedules: { target: "scheduled_tasks", hint: "use scheduled_tasks" },
  kv_store: { target: "kv_entries", hint: "use kv_entries" },
  agent_task_logs: { target: "agent_log", hint: "use agent_log" },
  task_progress: { target: "agent_log", hint: "use agent_log" },
  script_run_steps: { target: "script_run_journal", hint: "use script_run_journal" },
  oauth_tokens: {
    target: null,
    hint: "no such table; use the get-oauth-access-token MCP tool",
  },
};

const TEXT_TIME_HINT = `A text time column: script_runs."startedAt" is ISO text. Compare as text with to_char(... AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS') or cast it: "startedAt"::timestamptz`;
const TEXT_JSON_HINT = "The column is text that holds JSON. Cast it: col::jsonb";
const BOOLEAN_HINT = "Flags are boolean: write enabled, not enabled = 1";
const JSONB_LIKE_HINT = "Cast jsonb to text before LIKE: col::text ILIKE";
const TAGS_HINT = "tags is jsonb: use tags ? 'x'";
const REGEX_HINT = "A bounded repetition takes at most 255: .{0,255}";

/** `table` without a schema prefix or quotes, in lower case. */
function bareName(name: string): string {
  const last = name.split(".").pop() ?? name;
  return last.replace(/"/g, "").toLowerCase();
}

/**
 * SQL words that can follow a table name. The alias pattern must not take
 * one as an alias: `FROM agents JOIN script_runs` would then use up `JOIN`
 * and miss `script_runs`.
 */
const NOT_AN_ALIAS =
  "where|on|using|join|left|right|inner|outer|full|cross|natural|lateral|group|order|limit|offset|having|window|union|intersect|except|fetch|for|returning|tablesample|as";

/** A plain identifier that is safe to quote back to the caller. */
const SAFE_IDENTIFIER = /^[a-z_][a-z0-9_$]{0,62}$/;

/**
 * `sql` with comments and string literals replaced by a space, so a name or
 * a token inside them never reaches a hint. Quoted identifiers stay.
 */
export function stripCommentsAndStrings(sql: string): string {
  return sql.replace(
    /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|[eE]?'(?:[^']|'')*(?:'|$)|\$([A-Za-z_]\w*)?\$[\s\S]*?(?:\$\1\$|$)|("(?:[^"]|"")*")/g,
    (match, _tag, quoted) => (quoted ? match : " "),
  );
}

/** The tables after FROM and JOIN in `sql`, with the alias each one has (lower case). */
export function tablesOf(
  sql: string,
): { table: string; alias: string | null; written: string }[] {
  const found: { table: string; alias: string | null; written: string }[] = [];
  const pattern = new RegExp(
    `\\b(?:from|join)\\s+((?:"[^"]+"|\\w+)(?:\\.(?:"[^"]+"|\\w+))?)(?:\\s+(?:as\\s+)?(?!(?:${NOT_AN_ALIAS})\\b)("[^"]+"|\\w+))?`,
    "gi",
  );
  for (const match of stripCommentsAndStrings(sql).matchAll(pattern)) {
    const written = (match[1] ?? "").split(".").pop()?.replace(/"/g, "") ?? "";
    const table = written.toLowerCase();
    const alias = match[2] ? bareName(match[2]) : null;
    if (table && !found.some((t) => t.table === table && t.alias === alias)) {
      found.push({ table, alias, written });
    }
  }
  return found;
}

function undefinedColumnHint(message: string, sql: string): string | null {
  const match = /column "?((?:[\w$]+\.)?[\w$]+)"? does not exist/i.exec(message);
  if (!match?.[1]) return null;
  const parts = match[1].toLowerCase().split(".");
  const column = parts[parts.length - 1] ?? "";
  const qualifier = parts.length > 1 ? parts[0] : null;

  const all = tablesOf(sql);
  // `sr.createdat`: look only at the table behind `sr` when the SQL names it.
  const scoped = qualifier ? all.filter((t) => t.alias === qualifier || t.table === qualifier) : [];
  const tables = scoped.length > 0 ? scoped : all;

  const hints: string[] = [];
  for (const { table } of tables) {
    const alias = KNOWN_COLUMN_ALIASES[table]?.[column];
    if (alias) {
      const line = `${table} has no ${column}: ${alias.hint}`;
      if (!hints.includes(line)) hints.push(line);
    }
  }
  if (hints.length > 0) return hints.join("; ");

  // Quote back only plain lower-case identifiers, as the caller wrote them: a
  // hint never echoes free text, and never changes the case of what it echoes.
  const names = [
    ...new Set(
      tables.filter((t) => t.written === t.table && SAFE_IDENTIFIER.test(t.table)).map((t) => t.table),
    ),
  ];
  const where =
    names.length === 1
      ? `table_name = '${names[0]}'`
      : names.length > 1
        ? `table_name IN (${names.map((n) => `'${n}'`).join(", ")})`
        : "table_name = '<table>'";
  return `Run SELECT column_name FROM information_schema.columns WHERE ${where}`;
}

function undefinedTableHint(message: string): string | null {
  const match = /relation "([^"]+)" does not exist/i.exec(message);
  if (!match?.[1]) return null;
  return KNOWN_TABLE_ALIASES[bareName(match[1])]?.hint ?? null;
}

function undefinedFunctionHint(message: string): string | null {
  if (/\btext\b/.test(message) && message.includes("timestamp with time zone")) {
    return TEXT_TIME_HINT;
  }
  if (/\btext ->>?/.test(message)) return TEXT_JSON_HINT;
  if (message.includes("boolean = integer")) return BOOLEAN_HINT;
  if (message.includes("jsonb ~~")) return JSONB_LIKE_HINT;
  return null;
}

/**
 * One hint line for a failed `db-query` statement, or null when there is
 * none. `errno` is the Postgres SQLSTATE.
 */
export function dbQueryHint(
  errno: string | undefined,
  message: string,
  sql: string,
): string | null {
  switch (errno) {
    case SQLSTATE_UNDEFINED_COLUMN:
      return undefinedColumnHint(message, sql);
    case SQLSTATE_UNDEFINED_TABLE:
      return undefinedTableHint(message);
    case SQLSTATE_UNDEFINED_FUNCTION:
      return undefinedFunctionHint(message);
    case SQLSTATE_WRONG_OBJECT_TYPE:
      return /ANY\/ALL/i.test(message) ? TAGS_HINT : null;
    case SQLSTATE_INVALID_REGULAR_EXPRESSION:
      return REGEX_HINT;
    default:
      return null;
  }
}
