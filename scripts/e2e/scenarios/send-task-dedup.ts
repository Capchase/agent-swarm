import { asRecord, expect } from "../http";
import type { Scenario } from "../run";
import {
  cancelQuietly,
  expectToolError,
  expectToolOk,
  registerWorker,
  withMcp,
} from "./core-helpers";

function iconTask(issue: string, change: string) {
  return `Implement ${issue}: ${change}

Repository: example/client
Replace the deprecated icon with the matching design-system icon.
Read the replacement guide and inspect the surrounding component.
Preserve visual size, color, accessibility, and any click handling.
Reuse the existing icon export and remove the unused import.
Run the package lint, type check, and relevant component tests.
Open a draft pull request with the ticket link and test results.
Capture before and after screenshots if the icon appearance changes.`;
}

export const sendTaskDedup: Scenario = {
  name: "send-task-dedup",
  order: 226,
  async run(ctx) {
    const creatorId = await registerWorker(ctx, "dedup-creator");
    await withMcp(ctx, creatorId, async (creator) => {
      const send = async (task: string, fields: Record<string, unknown> = {}) => {
        const result = await expectToolOk(creator, "send-task", { task, ...fields });
        return String(asRecord(result.data.task).id);
      };
      const reject = (task: string, fields: Record<string, unknown> = {}) =>
        expectToolError(creator, "send-task", { task, ...fields }, "Duplicate task detected");

      const errorIcon = iconTask("SWA-533", "Replace the error icon in the payment details");
      const cardIcon = iconTask("SWA-527", "Replace the card icon in the dashboard details");
      const errorKey = { key: "shared/swa/SWA-533" };
      const cardKey = { key: "shared/swa/SWA-527" };

      const errorTask = await send(errorIcon, errorKey);
      const cardTask = await send(cardIcon, cardKey);
      expect(cardTask !== errorTask, "Distinct issue keys should create distinct tasks");
      // Identical text proves that the keys alone can distinguish two tasks.
      const sameTextTask = await send(errorIcon, { key: "shared/swa/another-issue" });
      await reject(errorIcon, errorKey);
      // A matching explicit key keeps text matching even when both descriptions
      // carry different identifiers.
      await reject(cardIcon, errorKey);
      // A child that omits its key does not declare an identity.
      await reject(errorIcon, { parentTaskId: cardTask });
      await cancelQuietly(ctx, sameTextTask);
      await cancelQuietly(ctx, cardTask);
      await cancelQuietly(ctx, errorTask);

      // A stored inherited key must not make a later explicit key look distinct.
      const parent = await send("Check the provisioning audit queue", cardKey);
      const child = await send(errorIcon, { parentTaskId: parent });
      await reject(errorIcon, errorKey);
      await cancelQuietly(ctx, child);
      await cancelQuietly(ctx, parent);

      const errorPr = errorIcon.replace("SWA-533", "SWA-533 and PR 34525");
      const cardPr = cardIcon.replace("SWA-527", "SWA-527 and PR 34533");
      const errorPrTask = await send(errorPr);
      const cardPrTask = await send(cardPr);
      await reject(errorPr.replace("inspect the surrounding component", "check the component"));
      await reject(`${errorPr}\nSee line 86 for context.`);
      await cancelQuietly(ctx, cardPrTask);
      await cancelQuietly(ctx, errorPrTask);

      const repo = { vcsRepo: "example/client" };
      const taggedTask = await send(errorIcon, { ...repo, tags: ["icon", "SWA-533"] });
      await reject(errorIcon, { ...repo, tags: ["SWA-533", "icon"] });
      const otherTaggedTask = await send(errorIcon, { ...repo, tags: ["icon", "SWA-527"] });
      await cancelQuietly(ctx, otherTaggedTask);
      await cancelQuietly(ctx, taggedTask);

      const linkedPr = await send(errorIcon, { ...repo, vcsNumber: 34525 });
      await reject(errorIcon, { ...repo, vcsNumber: 34525 });
      const otherLinkedPr = await send(errorIcon, { ...repo, vcsNumber: 34533 });
      await cancelQuietly(ctx, otherLinkedPr);
      await cancelQuietly(ctx, linkedPr);

      // B1 case 1: shared tags alone do not hide distinct ticket identifiers.
      const shared = { tags: ["design-system", "icons"] };
      const sharedChange = "Replace the warning icon in the billing settings";
      const firstShared = await send(iconTask("SWA-601", sharedChange), shared);
      const secondShared = await send(iconTask("SWA-602", sharedChange), shared);
      expect(secondShared !== firstShared, "Shared tags must not hide distinct ticket ids");
      await reject(iconTask("SWA-601", sharedChange), shared);
      // Distinct VCS items win over shared tags.
      const sharedPr = await send(iconTask("SWA-603", sharedChange), {
        ...shared,
        ...repo,
        vcsNumber: 40001,
      });
      const otherSharedPr = await send(iconTask("SWA-603", sharedChange), {
        ...shared,
        ...repo,
        vcsNumber: 40002,
      });
      await cancelQuietly(ctx, otherSharedPr);
      await cancelQuietly(ctx, sharedPr);
      await cancelQuietly(ctx, secondShared);
      await cancelQuietly(ctx, firstShared);

      // B1 case 2: the same key and intent dedups when optional metadata changes.
      const keyed = { key: "shared/swa/SWA-610" };
      const keyedChange = "Replace the info icon in the invoice table";
      const keyedTask = await send(iconTask("SWA-610", keyedChange), { ...keyed, tags: ["icons"] });
      await reject(iconTask("SWA-610", keyedChange), {
        ...keyed,
        tags: ["icons", "urgent"],
        ...repo,
        vcsNumber: 40010,
      });
      await reject(iconTask("SWA-610", keyedChange), keyed);
      await cancelQuietly(ctx, keyedTask);
    });
  },
};
