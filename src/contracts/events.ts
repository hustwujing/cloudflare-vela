import { z } from "zod";
import { PublicErrorSchema } from "./errors";

const activityId = z.string().min(1);

export const PublicRuntimeEventSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("public_text_delta"),
    delta: z.string().min(1),
  }),
  z.strictObject({
    type: z.literal("activity_started"),
    activityId,
    label: z.string().min(1),
  }),
  z.strictObject({
    type: z.literal("activity_completed"),
    activityId,
  }),
  z.strictObject({
    type: z.literal("output_declared"),
    name: z.string().min(1),
    size: z.int().nonnegative(),
  }),
  z.discriminatedUnion("status", [
    z.strictObject({
      type: z.literal("execution_terminal"),
      status: z.enum(["succeeded", "cancelled", "checkpoint"]),
    }),
    z.strictObject({
      type: z.literal("execution_terminal"),
      status: z.literal("failed"),
      error: PublicErrorSchema,
    }),
  ]),
]);

export type PublicRuntimeEvent = z.infer<typeof PublicRuntimeEventSchema>;
