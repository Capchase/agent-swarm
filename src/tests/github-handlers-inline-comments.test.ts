/**
 * Tests for inline PR review comment surfacing in handlePullRequestReview.
 *
 * Covers:
 * - CHANGES_REQUESTED review with inline comments → task description includes them
 * - commented-no-body-with-inline-comments → task is created (not skipped)
 * - commented-no-body-no-inline-comments → task is skipped (existing behavior preserved)
 * - commented-no-body-no-installation → graceful fallback, task is skipped
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { closeDb, createAgent, getDb, initDb } from "../be/db";
import { handlePullRequestReview } from "../github/handlers";
import { GITHUB_BOT_NAME } from "../github/mentions";
import type { PullRequestReviewEvent } from "../github/types";

// Mock GitHub App credentials so fetchReviewComments can obtain a token
// without a real RSA key. Must come before the handlers import is evaluated.
mock.module("../github/app", () => ({
  getInstallationToken: async (installationId: number) => {
    if (installationId > 0) return "mock-token-for-tests";
    return null;
  },
  isReactionsEnabled: () => false,
  initGitHub: () => true,
  resetGitHub: () => {},
  getWebhookSecret: () => null,
  isGitHubEnabled: () => true,
  verifyWebhookSignature: async () => false,
}));

const TEST_DB_PATH = "./test-github-handlers-inline.sqlite";

beforeAll(async () => {
  await unlink(TEST_DB_PATH).catch(() => {});
  await unlink(`${TEST_DB_PATH}-wal`).catch(() => {});
  await unlink(`${TEST_DB_PATH}-shm`).catch(() => {});
  initDb(TEST_DB_PATH);
  createAgent({
    id: "lead-inline-test",
    name: "InlineTestLead",
    status: "idle",
    isLead: true,
  });
});

afterAll(async () => {
  closeDb();
  await unlink(TEST_DB_PATH).catch(() => {});
  await unlink(`${TEST_DB_PATH}-wal`).catch(() => {});
  await unlink(`${TEST_DB_PATH}-shm`).catch(() => {});
});

beforeEach(() => {
  getDb().prepare("DELETE FROM agent_tasks").run();
});

// ── Helpers ──

const BASE_REPO = { full_name: "test/repo", html_url: "https://github.com/test/repo" };

let reviewIdCounter = 9000;

function makeReviewEvent(opts: {
  state: "changes_requested" | "commented";
  body: string | null;
  installationId?: number;
  prUserLogin?: string;
}): PullRequestReviewEvent {
  const id = ++reviewIdCounter;
  return {
    action: "submitted",
    review: {
      id,
      body: opts.body,
      state: opts.state,
      html_url: `https://github.com/test/repo/pull/99#pullrequestreview-${id}`,
      user: { login: "reviewer" },
      submitted_at: "2026-01-01T00:00:00Z",
    },
    pull_request: {
      number: 99,
      title: "Bot PR",
      body: null,
      html_url: "https://github.com/test/repo/pull/99",
      user: { login: opts.prUserLogin ?? GITHUB_BOT_NAME },
      head: { ref: "feature" },
      base: { ref: "main" },
    },
    repository: BASE_REPO,
    sender: { login: "reviewer" },
    ...(opts.installationId !== undefined ? { installation: { id: opts.installationId } } : {}),
  };
}

const SAMPLE_INLINE_COMMENTS = [
  {
    id: 1001,
    path: "src/domain_tables.go",
    line: 77,
    body: "This logic looks wrong — should use a map instead.",
    html_url: "https://github.com/test/repo/pull/99#discussion_r1001",
    diff_hunk: "@@ -75,6 +75,8 @@ func buildTable() {",
  },
  {
    id: 1002,
    path: "config/table-renderers.json",
    line: 7,
    body: "Why is this hardcoded? Should come from config.",
    html_url: "https://github.com/test/repo/pull/99#discussion_r1002",
    diff_hunk: "@@ -5,7 +5,9 @@ {",
  },
];

function mockFetchWithComments(
  comments: typeof SAMPLE_INLINE_COMMENTS | [],
): ReturnType<typeof spyOn> {
  return spyOn(globalThis, "fetch").mockImplementationOnce(
    async () =>
      new Response(JSON.stringify(comments), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  );
}

function getLastTaskText(): string | undefined {
  const row = getDb()
    .prepare<{ task: string }, never>("SELECT task FROM agent_tasks ORDER BY rowid DESC LIMIT 1")
    .get();
  return row?.task;
}

// ── Tests ──

describe("inline review comment surfacing", () => {
  test("CHANGES_REQUESTED review with inline comments: task includes path:line and bodies", async () => {
    const fetchSpy = mockFetchWithComments(SAMPLE_INLINE_COMMENTS);

    const event = makeReviewEvent({
      state: "changes_requested",
      body: "CI is not green",
      installationId: 123,
    });
    const result = await handlePullRequestReview(event);

    fetchSpy.mockRestore();

    expect(result.created).toBe(true);
    const text = getLastTaskText();
    expect(text).toBeDefined();
    expect(text).toContain("src/domain_tables.go:77");
    expect(text).toContain("This logic looks wrong");
    expect(text).toContain("config/table-renderers.json:7");
    expect(text).toContain("Why is this hardcoded?");
    expect(text).toContain("Inline review comments");
    expect(text).toContain("reply to and resolve each inline review thread");
  });

  test("commented review with no body but with inline comments: task is created, not skipped", async () => {
    const fetchSpy = mockFetchWithComments([SAMPLE_INLINE_COMMENTS[0]]);

    const event = makeReviewEvent({ state: "commented", body: null, installationId: 123 });
    const result = await handlePullRequestReview(event);

    fetchSpy.mockRestore();

    expect(result.created).toBe(true);
  });

  test("commented review with no body and no inline comments: task is skipped", async () => {
    const fetchSpy = mockFetchWithComments([]);

    const event = makeReviewEvent({ state: "commented", body: null, installationId: 123 });
    const result = await handlePullRequestReview(event);

    fetchSpy.mockRestore();

    expect(result.created).toBe(false);
  });

  test("commented review with no body and no installation: graceful fallback, task is skipped", async () => {
    const event = makeReviewEvent({ state: "commented", body: null });
    const result = await handlePullRequestReview(event);
    expect(result.created).toBe(false);
  });

  test("review comments fetch failure: task still created (graceful degradation)", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementationOnce(
      async () => new Response("Internal Server Error", { status: 500 }),
    );

    const event = makeReviewEvent({
      state: "changes_requested",
      body: "Needs work",
      installationId: 123,
    });
    const result = await handlePullRequestReview(event);

    fetchSpy.mockRestore();

    // Task should still be created even if the inline comments fetch fails
    expect(result.created).toBe(true);
    const text = getLastTaskText();
    expect(text).toContain("Needs work");
    // No inline comments section when fetch failed
    expect(text).not.toContain("Inline review comments");
  });
});
