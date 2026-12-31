import { createServer } from "node:http";

// Local fixture only. The Docker build excludes this file.
export function createFakeModelServer() {
  return createServer((req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/responses") {
      res.writeHead(404).end();
      return;
    }
    req.resume();
    const message = { id: "msg_test", type: "message", role: "assistant" };
    const part = { type: "output_text", text: "VELA_OK", annotations: [] };
    const output = { ...message, status: "completed", content: [part] };
    const response = { id: "resp_test", object: "response", model: "gpt-6.2-sol" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    let sequence_number = 0;
    function emit(type: string, fields: object) {
      const data = JSON.stringify({ type, sequence_number: sequence_number++, ...fields });
      res.write(`event: ${type}\ndata: ${data}\n\n`);
    }
    const index = { output_index: 0, content_index: 0, item_id: message.id };
    emit("response.created", { response: { ...response, status: "in_progress", output: [] } });
    emit("response.output_item.added", {
      output_index: 0, item: { ...message, status: "in_progress", content: [] },
    });
    emit("response.content_part.added", { ...index, part: { ...part, text: "" } });
    emit("response.output_text.delta", { ...index, delta: part.text });
    emit("response.output_text.done", { ...index, text: part.text });
    emit("response.content_part.done", { ...index, part });
    emit("response.output_item.done", { output_index: 0, item: output });
    emit("response.completed", { response: { ...response, status: "completed", output: [output] } });
    res.end();
  });
}
