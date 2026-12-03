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
  // A repository alone describes the workspace, not a piece of work.
  if (!key && !tags?.length && !(vcsRepo && vcsNumber !== undefined)) return undefined;
  const sortedTags = [...new Set(tags)].sort();
  return Bun.SHA256.hash(JSON.stringify([key, sortedTags, vcsRepo, vcsNumber]), "hex");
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
  const existingWords = tokenize(existing.task);
  const requestedWords = tokenize(opts.taskDescription);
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

    const hasBothIdentities = Boolean(opts.identity && dedupIdentity);
    if (hasBothIdentities && opts.identity !== dedupIdentity) continue;

    const match = matchSimilarTask(existing, { ...opts, compareIdentifiers: !hasBothIdentities });
    if (match) return match;
  }

  return null;
}
