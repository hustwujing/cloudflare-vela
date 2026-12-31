export interface NativeCodexEvent {
  method: string;
  id?: number | string;
  params?: {
    delta?: string;
    item?: { type: string; id: string; [key: string]: unknown };
    turn?: { status: string };
    [key: string]: unknown;
  };
}

export const failure = {
  type: "execution_terminal",
  status: "failed",
  error: { code: "internal_error", message: "Internal error" },
} as const;

export type PublicRuntimeEvent =
  | typeof failure
  | { type: "execution_terminal"; status: "succeeded" | "cancelled" | "checkpoint" }
  | { type: "public_text_delta"; delta: string }
  | { type: "activity_started"; activityId: string; label: string }
  | { type: "activity_completed"; activityId: string }
  | { type: "output_declared"; name: string; size: number };

const dynamicLabels = new Map([
  ["ask_user", "Waiting for user"],
  ["write_output", "Writing output"],
  ["read_file", "Reading file"],
  ["list_files", "Listing files"],
  ["write_file", "Editing files"],
  ["edit_file", "Editing files"],
  ["run_shell", "Running command"],
  ["https_get", "Fetching public data"],
  ["npm_ci", "Installing dependencies"],
  ["npm_install", "Installing package"],
]);

export function normalizeCodexEvent({ method, id, params }: NativeCodexEvent): PublicRuntimeEvent | null {
  // Never grant a native permission request. Only supervised dynamic tools are interactive.
  if (method === "vela/checkpoint") return { type: "execution_terminal", status: "checkpoint" };
  if (id != null || /approval|requestUserInput/i.test(method)) return failure;
  if (method === "turn/completed") {
    return params?.turn?.status === "completed"
      ? { type: "execution_terminal", status: "succeeded" }
      : failure;
  }
  if (method === "item/agentMessage/delta" && typeof params?.delta === "string" && params.delta) {
    return { type: "public_text_delta", delta: params.delta };
  }
  const item = params?.item;
  if (!item || typeof item.id !== "string" || !/^[\w.-]{1,128}$/.test(item.id)) return null;
  const label =
    item.type === "dynamicToolCall" && typeof item.tool === "string"
      ? dynamicLabels.get(item.tool)
      : item.type === "commandExecution"
        ? "Running command"
        : item.type === "fileChange"
          ? "Editing files"
          : null;
  if (!label) return null;
  if (method === "item/started") return { type: "activity_started", activityId: item.id, label };
  if (method === "item/completed") return { type: "activity_completed", activityId: item.id };
  return null;
}
