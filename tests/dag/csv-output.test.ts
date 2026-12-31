import { expect, it } from "vitest";
import type { DagMode } from "../../src/contracts/dag";
import { finalTrialRequest, trialRequest, trialResponse } from "../../src/services/trial-model";

const filename = "report.csv";
const file = { name: filename, type: "csv" as const, required: true, columns: ["tag", "value"], minRows: 2 };
const role: DagMode = { mode: "node", dispatches: 0, tools: ["write_output"], outputs: [file] };
const data = { input: [{ role: "user", content: "report" }], tools: [{ type: "function", name: "write_output" }] };
const call = (args: unknown) => ({
  type: "function_call", name: "write_output", call_id: "write", arguments: JSON.stringify(args),
});
function write(args: unknown, mode = role, query = trialRequest(data, mode)) {
  return trialResponse({ status: "completed", output: [call(args)] }, data, query, mode);
}
async function nativeCall(reply: Response) {
  const line = (await reply.text()).split("\n").find(s => s.startsWith('data: {"type":"response.output_item.done"'))!;
  return JSON.parse(line.slice(6)).item;
}

it("offers only data rows in the approved column order and emits a canonical native write", async () => {
  const query = finalTrialRequest(trialRequest(data, role), role);
  expect(query.tools).toMatchObject([{
    name: "write_output", strict: true, parameters: {
      additionalProperties: false, required: ["filename", "rows"],
      properties: {
        filename: { enum: [filename] },
        rows: { type: "array", items: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 2 } },
      },
    },
  }]);
  const args = { filename, rows: [["A", "15"], ["B", "70"]] };
  const item = await nativeCall(write(args, role, query));
  const canonical = call({ filename, text: "tag,value\nA,15\nB,70" });
  expect(item).toMatchObject(canonical);
  const result = { type: "function_call_output", call_id: "write", output: "vela:write_verified" };
  const history = (prior: Record<string, unknown>) => ({ ...data, input: [...data.input, prior, result] });
  expect(trialRequest(history(item), role).input.slice(-2)).toEqual([canonical, result]);
  for (const prior of [call(args), { ...canonical, arguments: canonical.arguments + " " }])
    expect(() => trialRequest(history(prior), role)).toThrow();
  expect(() => trialResponse({ status: "completed", output: [call(args)] }, history(item), query, role))
    .toThrow("tool_not_allowed");
});

it("quotes CSV headers and cells, preserving whitespace, UTF-8, CRLF and literal backslashes", async () => {
  const mode = { ...role, outputs: [{ ...file, columns: ['A,"B"', "值"] }] };
  const rows = [["  文🧾 ", 'a"b,c'], ["x\r\ny", "\\n"], ["", "1"]];
  expect(await nativeCall(write({ filename, rows }, mode))).toMatchObject(call({
    filename, text: '"A,""B""",值\n  文🧾 ,"a""b,c"\n"x\r\ny",\\n\n,1',
  }));
  const single = { ...role, outputs: [{ ...file, columns: ["one"] }] };
  expect(await nativeCall(write({ filename, rows: [[""]] }, single))).toMatchObject(call({ filename, text: 'one\n""' }));
  expect(await nativeCall(write({ filename, rows: [] }))).toMatchObject(call({ filename, text: "tag,value" }));
});

it("never infers CSV from filenames or accepts typed rows outside a single granted CSV", async () => {
  const args = { filename, rows: [["A", "1"]] };
  for (const mode of [
    { ...role, mode: "primary" }, { ...role, mode: "summary", summaryFile: filename },
    { ...role, outputs: undefined }, { ...role, outputs: [{ ...file, columns: [] }] },
    { ...role, outputs: [{ name: filename, required: true, type: "text" }] },
    { ...role, outputs: [file, { ...file, name: "extra.csv", required: false }] },
    { ...role, tools: ["write_file"] }, { ...role, liveSummary: true },
  ] satisfies DagMode[]) {
    expect(trialRequest(data, mode).tools.find(t => t.name === "write_output")?.parameters.properties ?? {})
      .not.toHaveProperty("rows");
    expect(() => write(args, mode, trialRequest(data, role))).toThrow("tool_not_allowed");
  }
  expect(() => write({ ...args, filename: "extra.csv" })).toThrow("tool_not_allowed");
  const text = { filename, text: '```csv\nA,2\\nB,3\n```' };
  for (const mode of [role, { ...role, outputs: undefined }])
    expect(await nativeCall(write(text, mode))).toMatchObject(call(text));
});

it("rejects malformed cells, extra fields and post-encoding size overflow before writing", async () => {
  for (const rows of [[[1, "x"]], [["x"]], [["x", "y", "z"]], [["\0", ""]], [["\ud800", ""]], ["a,b"], "a,b"])
    expect(() => write({ filename, rows })).toThrow("invalid_tool_arguments");
  expect(() => write({ filename, rows: [], text: "ignored" })).toThrow("invalid_tool_arguments");
  const exact = "a".repeat(4085);
  expect(await nativeCall(write({ filename, rows: [[exact, ""]] })))
    .toMatchObject(call({ filename, text: "tag,value\n" + exact + "," }));
  expect(() => write({ filename, rows: [[exact, "x"]] })).toThrow("invalid_tool_arguments");
  expect(() => write({ filename, rows: [["a".repeat(4084) + ",", ""]] })).toThrow("invalid_tool_arguments");
  const protectedRole = { ...role, required: ["report"] };
  expect(() => write({ filename, rows: [["中".repeat(3000), ""]] }, protectedRole)).toThrow("input_too_large");
});
