// Contract for PATCH /api/webhooks/:id.
import { z } from "zod";
import type { WebhookTrigger, WebhookTriggerInput } from "../webhooks.ts";
import { recordWith, route } from "./contract.ts";

export const webhookRoutes = {
  patch: route<Partial<WebhookTriggerInput> & {
    /** With `enabled`: on again after its bot was archived (offByArchive). */
    again?: true;
  }>()("PATCH", "/api/webhooks/:id",
    z.object({ webhook: recordWith<WebhookTrigger>("a webhook", ["id", "name", "botId", "enabled"]) })),
} as const;
