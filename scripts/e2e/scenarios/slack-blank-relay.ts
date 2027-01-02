import { sql } from "../db";
import { asRecord, expect, expectStatus, pollUntil } from "../http";
import type { Scenario } from "../run";
import { claim, finish, registerLead } from "./slack-helpers";

export const slackBlankRelay: Scenario = {
  name: "slack-blank-relay",
  order: 121,
  async run(ctx) {
    const leadId = await registerLead(ctx, "e2e-lead-blank-relay");
    // Bind the task to Slack without a mention, so it starts without a progress card.
    const blankThread = await ctx.slack.postMessage({
      channel: "general",
      user: "alice",
      text: `blank relay ${ctx.nonce}`,
    });
    const blankTask = await ctx.api("POST", "/api/tasks", {
      body: {
        task: "complete without output",
        routingReason: "human_pinned",
        agentId: leadId,
        source: "slack",
        slackChannelId: blankThread.channel,
        slackThreadTs: blankThread.ts,
      },
    });
    expectStatus(blankTask, [201], "create a Slack relay without a progress card");
    const blankTaskId = String(asRecord(blankTask.json).id);
    await claim(ctx, leadId, blankTaskId);
    await finish(ctx, leadId, blankTaskId, { status: "completed", output: " \t\n" });
    const blankDelivered = await pollUntil(
      () =>
        ctx.db.get<{ delivered_at: string | null }>(
          sql`SELECT delivered_at FROM slack_relay_obligations WHERE task_id = ${blankTaskId}`,
        )?.delivered_at != null,
      30_000,
    );
    expect(blankDelivered, "The blank completion relay was not acknowledged");
    expect(
      !ctx.slack
        .apiCalls("chat.postMessage")
        .some((call) => call.args.thread_ts === blankThread.ts),
      "The blank completion relay attempted to post a Slack card",
    );
  },
};
