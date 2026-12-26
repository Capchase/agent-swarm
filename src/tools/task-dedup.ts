import { withoutSenderLine } from "@desplega/extensions/runtime-operations";
import { findRecentSimilarTasks } from "@/be/db";
import type { AgentTask } from "@/types";

function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^\w\s]/g, " ")
      .split(/\s+/)
      .filter((word) => word.length > 0),
  );
}

function wordSetSimilarity(wordsA: Set<string>, wordsB: Set<string>): number {
  if (wordsA.size === 0 && wordsB.size === 0) return 1;
  if (wordsA.size === 0 || wordsB.size === 0) return 0;

  let intersection = 0;
  for (const w of wordsA) {
    if (wordsB.has(w)) intersection++;
  }
  const union = wordsA.size + wordsB.size - intersection;
  return intersection / union;
}

/** Jaccard similarity on normalized word sets. */
export function jaccardSimilarity(a: string, b: string): number {
  return wordSetSimilarity(tokenize(a), tokenize(b));
}

/**
 * The explicit work identity a send-task call declares. Each part is compared
 * on its own: a combined hash lets shared tags hide distinct tickets and lets a
 * changed optional field hide a true duplicate.
 */
export interface TaskDedupIdentity {
  key?: string;
  tags?: string[];
  /** `<repo>#<number>`; a repository alone describes the workspace, not a piece of work. */
  vcs?: string;
}

/** Serializes the explicit identity, or returns undefined when the call declares none. */
export function taskDedupIdentity({
  key,
  tags,
  vcsRepo,
  vcsNumber,
}: {
  key?: string;
  tags?: string[];
  vcsRepo?: string;
  vcsNumber?: number;
}): string | undefined {
  const identity: TaskDedupIdentity = {};
  if (key) identity.key = key;
  if (tags?.length) identity.tags = [...new Set(tags)].sort();
  if (vcsRepo && vcsNumber !== undefined) identity.vcs = `${vcsRepo}#${vcsNumber}`;
  return Object.keys(identity).length > 0 ? JSON.stringify(identity) : undefined;
}

function parseTaskDedupIdentity(raw: string | null | undefined): TaskDedupIdentity | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as TaskDedupIdentity)
      : null;
  } catch {
    return null;
  }
}

/**
 * - `distinct`: a VCS item, key, or tag set differs, so the tasks are different work.
 * - `same`: the same VCS item or key, so text identifiers do not separate the tasks.
 * - `unknown`: no part decides, so the text match compares identifiers as usual.
 */
export function compareTaskDedupIdentity(
  a: TaskDedupIdentity | null,
  b: TaskDedupIdentity | null,
): "distinct" | "same" | "unknown" {
  if (!a || !b) return "unknown";
  if (a.vcs && b.vcs && a.vcs !== b.vcs) return "distinct";
  if (a.key && b.key && a.key !== b.key) return "distinct";
  if ((a.vcs && a.vcs === b.vcs) || (a.key && a.key === b.key)) return "same";
  // Tags decide only when neither a key nor a VCS item does. Equal tags are
  // shared labels, not proof of the same ticket.
  if (a.tags && b.tags && a.tags.join("\0") !== b.tags.join("\0")) return "distinct";
  return "unknown";
}

function hasDistinctIdentifier(words: Set<string>, other: Set<string>): boolean {
  for (const word of words) {
    if (/\d/.test(word) && !other.has(word)) return true;
  }
  return false;
}

/** Similarity above which any two task descriptions are considered duplicates */
const HIGH_SIMILARITY_THRESHOLD = 0.8;
/** Lower threshold used when the tasks also target the same agent */
const SAME_AGENT_SIMILARITY_THRESHOLD = 0.6;

/**
 * Rows one duplicate check scans. The JS similarity match needs more than the
 * query's default 50 (an older duplicate can sit behind newer unrelated tasks),
 * but the scan must stay bounded: send-task runs it twice per call, once inside
 * the write transaction.
 */
export const DEDUP_SCAN_LIMIT = 500;

export interface DedupMatch {
  task: AgentTask;
  reason: string;
}

/**
 * The description-similarity rules shared by the duplicate check and the
 * follow-up re-delegation guard: a very similar description matches any
 * target, a moderately similar one matches only the same target agent.
 */
export function matchSimilarTask(
  existing: AgentTask,
  opts: { taskDescription: string; targetAgentId?: string; compareIdentifiers?: boolean },
): DedupMatch | null {
  // The fixed sender line of an extension task is the same in every task: compare the rest.
  const existingWords = tokenize(withoutSenderLine(existing.task));
  const requestedWords = tokenize(withoutSenderLine(opts.taskDescription));
  if (
    opts.compareIdentifiers !== false &&
    hasDistinctIdentifier(existingWords, requestedWords) &&
    hasDistinctIdentifier(requestedWords, existingWords)
  ) {
    return null;
  }
  const similarity = wordSetSimilarity(existingWords, requestedWords);

  // Very similar task description: likely duplicate regardless of target
  if (similarity > HIGH_SIMILARITY_THRESHOLD) {
    return {
      task: existing,
      reason: `similar task description (${(similarity * 100).toFixed(0)}% match)`,
    };
  }

  // Same target agent + moderately similar task: lower threshold
  if (
    opts.targetAgentId &&
    existing.agentId === opts.targetAgentId &&
    similarity > SAME_AGENT_SIMILARITY_THRESHOLD
  ) {
    return {
      task: existing,
      reason: `similar task to same agent (${(similarity * 100).toFixed(0)}% match)`,
    };
  }

  return null;
}

/**
 * Check for duplicate tasks created recently.
 * Returns the first matching duplicate, or null if none found.
 */
export async function findDuplicateTask(opts: {
  taskDescription: string;
  creatorAgentId: string;
  targetAgentId?: string;
  slackChannelId?: string;
  slackThreadTs?: string;
  windowMinutes?: number;
  identity?: string;
}): Promise<DedupMatch | null> {
  const recentTasks = await findRecentSimilarTasks({
    creatorAgentId: opts.creatorAgentId,
    windowMinutes: opts.windowMinutes ?? 10,
    limit: DEDUP_SCAN_LIMIT,
  });

  const requested = parseTaskDedupIdentity(opts.identity);
  for (const { task: existing, dedupIdentity } of recentTasks) {
    // 1. Exact Slack thread match — definitely a duplicate
    if (
      opts.slackChannelId &&
      opts.slackThreadTs &&
      existing.slackChannelId === opts.slackChannelId &&
      existing.slackThreadTs === opts.slackThreadTs
    ) {
      return {
        task: existing,
        reason: `same Slack thread (${opts.slackChannelId}/${opts.slackThreadTs})`,
      };
    }

    const identity = compareTaskDedupIdentity(requested, parseTaskDedupIdentity(dedupIdentity));
    if (identity === "distinct") continue;

    const match = matchSimilarTask(existing, { ...opts, compareIdentifiers: identity !== "same" });
    if (match) return match;
  }

  return null;
}
