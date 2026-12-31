// Explicit staging only. No user text is interpolated into the reply or tool input.
export async function simulatedResponses(model: string, input: Record<string, unknown>[], turnText: string) {
  const last = input.at(-1);
  const prompt =
    last?.role === "user" && Array.isArray(last.content) && last.content.length === 1
      ? last.content[0]?.text
      : undefined;
  if (turnText === "VELA_CANARY_SLOW" && prompt === turnText)
    await new Promise((resolve) => setTimeout(resolve, 20000));
  if (turnText === "VELA_CANARY_FILE" && prompt === turnText) {
    const patch = "*** Begin Patch\n*** Add File: outputs/hello.txt\n+Hello from Vela!\n*** End Patch";
    return codexEvents(model, { custom: "text(await tools.apply_patch(" + JSON.stringify(patch) + "))" });
  }
  return codexEvents(model, { text: "Simulated staging reply from Vela." });
}

export function codexEvents(
  model: string,
  result: { text: string } | { custom: string } | { name: string; call_id: string; arguments: string },
  usage: object | null = { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
) {
  const id = crypto.randomUUID();
  const response = { id: "resp_" + id, object: "response", model };
  const item = { id: "msg_" + id, type: "message", role: "assistant" };
  const part = { type: "output_text", text: "text" in result ? result.text : "", annotations: [] };
  let sequence_number = 0;
  let stream = "";
  function emit(type: string, fields: object) {
    stream +=
      "event: " +
      type +
      "\ndata: " +
      JSON.stringify({ type, sequence_number: sequence_number++, ...fields }) +
      "\n\n";
  }
  emit("response.created", { response: { ...response, status: "in_progress", output: [] } });
  let output: object;
  if ("arguments" in result) {
    const tool = { id: "fc_" + id, type: "function_call", name: result.name, call_id: result.call_id };
    output = { ...tool, status: "completed", arguments: result.arguments };
    emit("response.output_item.added", {
      output_index: 0,
      item: { ...tool, status: "in_progress", arguments: "" },
    });
    emit("response.function_call_arguments.delta", {
      output_index: 0,
      item_id: tool.id,
      delta: result.arguments,
    });
    emit("response.function_call_arguments.done", {
      output_index: 0,
      item_id: tool.id,
      arguments: result.arguments,
    });
  } else if ("custom" in result) {
    const tool = {
      id: "ct_" + id,
      type: "custom_tool_call",
      namespace: "functions",
      name: "exec",
      call_id: "call_" + id,
    };
    const code = result.custom;
    output = { ...tool, status: "completed", input: code };
    emit("response.output_item.added", {
      output_index: 0,
      item: { ...tool, status: "in_progress", input: "" },
    });
    emit("response.custom_tool_call_input.delta", { output_index: 0, item_id: tool.id, delta: code });
    emit("response.custom_tool_call_input.done", { output_index: 0, item_id: tool.id, input: code });
  } else {
    const index = { output_index: 0, content_index: 0, item_id: item.id };
    output = { ...item, status: "completed", content: [part] };
    emit("response.output_item.added", {
      output_index: 0,
      item: { ...item, status: "in_progress", content: [] },
    });
    emit("response.content_part.added", { ...index, part: { ...part, text: "" } });
    emit("response.output_text.delta", { ...index, delta: part.text });
    emit("response.output_text.done", { ...index, text: part.text });
    emit("response.content_part.done", { ...index, part });
  }
  emit("response.output_item.done", { output_index: 0, item: output });
  emit("response.completed", {
    response: {
      ...response,
      status: "completed",
      output: [output],
      usage,
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}
