import { z } from "zod";
export const supported = z.enum(["gpt-6.2-sol", "gpt-6.3-astra", "gpt-oss-20b"]);
// Only local tools. Do not accept external references, hosted search, file, image or compute charges.
const tool = z.looseObject({ type: z.enum(["function", "custom"]), name: z.string().min(1) });
const tools = z
  .array(
    z.union([
      tool,
      z.looseObject({ type: z.literal("namespace"), name: z.string(), tools: z.array(tool).max(64) }),
    ]),
  )
  .max(64);
const text = z.looseObject({ type: z.enum(["input_text", "output_text"]), text: z.string() });
const message = z.looseObject({
  type: z.literal("message").optional(),
  role: z.enum(["user", "developer", "assistant", "system"]),
  content: z.union([z.string(), z.array(text).min(1)]),
});
export const payload = z.strictObject({
  model: supported,
  stream: z.literal(true),
  store: z.literal(false).optional(),
  input: z
    .array(
      z.union([
        message,
        z.looseObject({ type: z.literal("additional_tools"), role: z.literal("developer"), tools }),
        z.looseObject({ type: z.enum(["function_call", "custom_tool_call", "reasoning"]) }),
        z.looseObject({
          type: z.enum(["function_call_output", "custom_tool_call_output"]),
          output: z.union([z.string(), z.array(text)]),
        }),
      ]),
    )
    .min(1)
    .max(256)
    .refine((items) => items.some((i) => i.role === "user")),
  instructions: z.string().optional(),
  tools: tools.optional(),
  tool_choice: z.literal("auto").optional(),
  parallel_tool_calls: z.boolean().optional(),
  reasoning: z.object({ effort: z.string(), context: z.string().optional() }).optional(),
  include: z.array(z.literal("reasoning.encrypted_content")).optional(),
  text: z.object({ verbosity: z.string() }).optional(),
  prompt_cache_key: z.string().optional(),
  client_metadata: z.unknown().optional(),
});

export const trialPayload = payload.extend({
  reasoning: z
    .strictObject({ summary: z.literal("auto").optional(), effort: z.string().optional() })
    .optional(),
});
