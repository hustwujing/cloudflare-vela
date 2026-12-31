import { handoffText } from "../../src/contracts/dag";
import { expect, it } from "vitest";
import { delegationCall, finalTrialRequest, withResult, trialRequest } from "../../src/services/trial-model";
it("offers only authorized model tools and preserves the 8KiB request ceiling", () => {
  const data = {
    input: [{ role: "user", content: "plan" }],
    tools: [{ name: "write_output", type: "function" }],
  };
  for (const [mode, names] of [
    ["primary", ["write_output", "prepare_dag"]],
    ["node", []],
    ["revise", ["revise_dag"]],
    ["summary", ["get_dag_results"]],
    ["reject", []],
    ["direct", ["write_output"]],
    ["replan", ["prepare_dag"]],
  ] as const) {
    const query = trialRequest(data, { mode, dispatches: 0 });
    expect(query.tools.map((t) => t.name)).toEqual(names);
    expect(new TextEncoder().encode(JSON.stringify(query)).length).toBeLessThanOrEqual(8192);
  }
  expect(trialRequest(data, { mode: "summary", dispatches: 3 }).tools.map((t) => t.name)).toEqual([
    "get_dag_results",
  ]);
});

it("pairs the bound node lookup once and refuses an ID replay in the native history", () => {
  const prior = {
    type: "function_call",
    call_id: "prior",
    name: "write_output",
    arguments: '{"filename":"a.txt","text":"hi"}',
  };
  const data = {
    input: [
      { role: "user", content: "first" },
      prior,
      { type: "function_call_output", call_id: "prior", output: "vela:write_verified" },
      { role: "user", content: "summary" },
    ],
    tools: [{ type: "function", name: "write_output" }],
  };
  const query = trialRequest(data, { mode: "summary", dispatches: 1, required: ["summary"] });
  const model = (call_id: string) => ({
    status: "completed",
    output: [{ type: "function_call", name: "get_dag_results", call_id, arguments: '{"id":"a"}' }],
  });
  expect(() => delegationCall(model("prior"), query, data)).toThrow();
  const tool = delegationCall(model("next"), query)!;
  const continuation = withResult(query, tool.call, "untrusted");
  expect(continuation.input.at(-1)).toEqual({
    type: "function_call_output",
    call_id: "next",
    output: "untrusted",
  });
  expect(continuation.tools.map(t => t.name)).toEqual([]);
  expect(continuation.instructions).toMatch(/format/i);
  expect(() =>
    delegationCall(model("nested"), trialRequest(data, { mode: "node", dispatches: 0 })),
  ).toThrow();
});

it.each(["summary", "node"] as const)(
  "retains every status after nested escaping with bounded %s tools",
  (mode) => {
    const nodes = Array.from({ length: mode === "node" ? 7 : 8 }, (_, i) => ({
      id: "x".repeat(31) + i,
      status: i === 0 ? "failed" : "succeeded",
      error: i === 0 ? "execution_failed" : undefined,
      output: "\\".repeat(27),
      file: { name: "a".repeat(80), text: '"'.repeat(108) },
    }));
    const data =
      mode === "summary"
        ? { title: "字".repeat(120), version: 1, results: nodes }
        : { task: "字".repeat(600), dependencies: nodes };
    const content =
      handoffText("Do the work.", data) + "\nOriginal user request (excerpt)\n" + "x".repeat(500);
    const query = trialRequest(
      {
        input: [
          { role: "user", content: "old".repeat(2000) },
          { role: "user", content },
        ],
        tools: [{ type: "function", name: "write_output" }],
      },
      { mode, dispatches: 0 },
    );
    const size = (q: unknown) => new TextEncoder().encode(JSON.stringify(q)).length;
    expect(size(query)).toBeLessThanOrEqual(8192);
    const latest = query.input.at(-1)!;
    if (!("role" in latest)) throw Error("missing message");
    const parsed = JSON.parse(latest.content.split("\n")[1]);
    expect(
      (parsed.results ?? parsed.dependencies).map(({ id, status }: { id: string; status: string }) => [
        id,
        status,
      ]),
    ).toEqual(nodes.map((n) => [n.id, n.status]));
    expect(latest.content).toContain("execution_failed");
    if (mode === "summary") {
      const call = {
        type: "function_call" as const,
        name: "get_dag_results" as const,
        call_id: "a".repeat(128),
        arguments: JSON.stringify({ id: nodes[1].id }),
      };
      const continuation = withResult(
        query,
        call,
        JSON.stringify({
          id: nodes[1].id,
          status: "succeeded",
          untrusted: "\\".repeat(400),
          text: '"'.repeat(400),
        }),
      );
      expect(size(continuation)).toBeLessThanOrEqual(8192);
      const reply = continuation.input.at(-1)!;
      if (!("output" in reply)) throw Error("missing result");
      expect(JSON.parse(reply.output)).toMatchObject({ id: nodes[1].id, status: "succeeded" });
    }
  },
);

it("instructs child agents to deliver every result through outputs", () => {
  const data = {
    input: [{ role: "user", content: "build" }],
    tools: [
      { type: "function", name: "write_output" },
      { type: "function", name: "write_file" },
    ],
  };
  const child = trialRequest(data, { mode: "node", dispatches: 0 });
  expect(child.instructions).toContain("every deliverable in outputs/");
  expect(child.instructions).not.toContain("Edit project/ to persist");
  expect(trialRequest(data, { mode: "primary", dispatches: 0 }).instructions).toContain(
    "Edit project/ to persist",
  );
});

it("preserves the long task tail, live steer, exact action, execution status and answer at a checkpoint", () => {
  const original = "x".repeat(6110) + " keep this constraint";
  const steer = "Do not publish";
  const resume = "Resume. Answer: orange";
  const required = [original, steer, resume];
  const user = (content: string) => ({ role: "user", content });
  const input = [
    user("prior".repeat(1000)),
    user(original),
    user(steer),
    { type: "function_call", name: "run_shell", arguments: '{"command":"node --test"}', call_id: "run" },
    { type: "function_call_output", call_id: "run", output: "exit 0\n" + "a".repeat(1100) },
    user(resume),
  ];
  const tools = ["write_output", "run_shell", "ask_user", "write_file"].map((name) => ({
    type: "function",
    name,
  }));
  const role = { mode: "primary" as const, dispatches: 0, required };
  const query = trialRequest({ input, tools }, role);
  expect(new TextEncoder().encode(JSON.stringify(query)).length).toBeLessThanOrEqual(8192);
  expect(query.input).toEqual([
    user(original),
    user(steer),
    input[3],
    { ...input[4], output: expect.stringMatching(/^exit 0/) },
    user(resume),
  ]);
  expect(() => trialRequest({ input: input.slice(2), tools }, role)).toThrow();
  expect(() => trialRequest({ input: [...input, user("z".repeat(4000))], tools }, role)).toThrow();
});

it("retains the live suffix already in each request without relaxing the prior checkpoint", () => {
  const user = (content: string) => ({ role: "user", content });
  const required = ["original", "prior steer", "resume"];
  const role = { mode: "primary" as const, dispatches: 0, required };
  const tools = [{ type: "function", name: "write_output" }];
  for (const suffix of [[], [user("new directive")], [user("new directive"), user("one more")]]) {
    const input = [...required.map(user), ...suffix];
    expect(trialRequest({ input, tools }, role).input).toEqual(input);
    expect(() => trialRequest({ input: [user("original"), user("resume"), ...suffix], tools }, role)).toThrow(
      "missing_history",
    );
  }
});

it("distinguishes identical turn and steer text across an intervening tool and an independent earlier turn", () => {
  const marker = (id: string) => "[vela-input:" + id + "]\n继续";
  const initial = marker(crypto.randomUUID());
  const steer = marker(crypto.randomUUID());
  const previous = marker(crypto.randomUUID());
  const user = (content: string) => ({ role: "user", content });
  const action = (id: string) => [
    { type: "function_call", name: "run_shell", arguments: '{"command":"npm test"}', call_id: id },
    { type: "function_call_output", call_id: id, output: "exit 0" },
  ];
  const tools = ["write_output", "run_shell"].map((name) => ({ name, type: "function" }));
  const role = { mode: "primary" as const, dispatches: 0, required: [initial] };
  for (const includeSteer of [false, true]) {
    const input = [
      user(previous),
      ...action("prior"),
      user(initial),
      ...action("current"),
      ...(includeSteer ? [user(steer)] : []),
    ];
    const query = trialRequest({ input, tools }, role);
    expect(query.input).toEqual([
      user("继续"),
      ...action("current"),
      ...(includeSteer ? [user("继续")] : []),
    ]);
    expect(JSON.stringify(query)).not.toContain("vela-input:");
  }
  expect(() => trialRequest({ input: [user(previous), user(steer)], tools }, role)).toThrow(
    "missing_history",
  );
  const ordinary = trialRequest({ input: [user(previous), user(initial)], tools });
  expect(ordinary.input).toEqual([user("继续"), user("继续")]);
  // A user can type a marker-looking string. Only the supervisor layer is removed.
  const literal = "[vela-input:" + crypto.randomUUID() + "]\nhello";
  const wrapped = "[vela-input:" + crypto.randomUUID() + "]\n" + literal;
  expect(trialRequest({ input: [user(wrapped)], tools }).input).toEqual([user(literal)]);
});

it("keeps reviewer tools read-only through the last provider call", async () => {
  const { finalTrialRequest } = await import("../../src/services/trial-model");
  const tools = ["write_output", "read_file", "list_files", "run_shell", "write_file", "ask_user"].map(
    (name) => ({ type: "function", name }),
  );
  const data = { input: [{ role: "user", content: "review" }], tools };
  const query = trialRequest(data, { mode: "reviewer", dispatches: 0 });
  expect(query.tools.map((t) => t.name).sort()).toEqual([
    "inspect_candidates",
    "list_files",
    "read_file",
    "submit_review",
  ]);
  expect(finalTrialRequest(query).tools.map((t) => t.name)).toEqual(["submit_review"]);
  const malicious = [
    ...data.input,
    {
      type: "function_call",
      name: "write_output",
      arguments: '{"filename":"x","text":"unsafe"}',
      call_id: "x",
    },
    { type: "function_call_output", call_id: "x", output: "vela:write_verified" },
  ];
  expect(() => trialRequest({ ...data, input: malicious }, { mode: "reviewer", dispatches: 0 })).toThrow();
});

it("restricts plan settings and requires upstream workers for independent review", async () => {
  const { draft } = await import("../../src/contracts/dag");
  const worker = { id: "build", title: "code", task: "file", dependsOn: [] };
  const reviewer = {
    ...worker,
    id: "review",
    role: "reviewer",
    dependsOn: ["build"],
    model: "gpt-oss-20b",
    tokenLimit: 9000,
  };
  const valid = (patch: object) =>
    draft.safeParse({ title: "test", nodes: [worker, { ...reviewer, ...patch }] }).success;
  expect(valid({})).toBe(true);
  for (const patch of [
    { role: "admin" },
    { model: "unavailable" },
    { tokenLimit: 2000001 },
    { tokenLimit: 0 },
    { dependsOn: [] },
  ])
    expect(valid(patch)).toBe(false);
});

it("normalizes only harmless list_files directory suffixes on fresh provider output", async () => {
  const { trialResponse } = await import("../../src/services/trial-model");
  const tools = ["write_output", "list_files", "write_file"].map(name => ({ type: "function", name }));
  const data = { tools, input: [{ role: "user", content: "list dependencies" }] };
  const call = (path: string, name = "list_files") => ({
    type: "function_call", name, call_id: "one",
    arguments: JSON.stringify(name === "write_file" ? { path, text: "hello" } : { path }),
  });
  const fresh = (path: string, name?: string) =>
    trialResponse({ status: "completed", output: [call(path, name)] }, data);
  for (const [path, canonical] of [[".", "."], ["./", "."], ["upstream/", "upstream"], ["upstream/a/", "upstream/a"]]) {
    const text = await fresh(path).text();
    expect(text).toContain(JSON.stringify(call(canonical).arguments));
    if (canonical !== path) expect(() => trialRequest({ tools, input: [
      ...data.input, call(path), { type: "function_call_output", call_id: "one", output: "ok" },
    ] })).toThrow();
  }
  for (const path of ["/", "/upstream/", "./C:/data", "C:/data", "../", "a/../b/", "a//", "a//b/", "a/%2e%2e/", "a\\b/", "a\n/"])
    expect(() => fresh(path)).toThrow();
  expect(() => fresh("file/", "write_file")).toThrow();
});

it("fits long read histories inside 8 KiB, keeping the last result, owner decisions and original IDs fenced", async () => {
  const { trialResponse } = await import("../../src/services/trial-model");
  const tools = ["write_output", "list_files", "ask_user"].map(name => ({ type: "function", name }));
  const owner = { role: "user", content: "use docs" };
  const decision = [
    { type: "function_call", name: "ask_user", arguments: '{"question":"which?","choices":[]}', call_id: "q" },
    { type: "function_call_output", call_id: "q", output: "approved answer" },
  ];
  const reads = Array.from({ length: 15 }, (_, i) => [
    { type: "function_call", name: "list_files", arguments: '{"path":"."}', call_id: "r" + i },
    { type: "function_call_output", call_id: "r" + i, output: "x".repeat(900) },
  ]).flat();
  const data = { input: [owner, ...decision, ...reads], tools };
  const role = { mode: "primary" as const, dispatches: 0, required: ["use docs"] };
  const query = trialRequest(data, role);
  expect(query.input.slice(0,3)).toEqual([owner, ...decision]);
  expect(query.input.slice(-2)).toEqual(reads.slice(-2));
  expect(query.input.length).toBeLessThanOrEqual(16);
  expect(new TextEncoder().encode(JSON.stringify(query)).length).toBeLessThanOrEqual(8192);
  expect(query.tools.map(t => t.name)).toContain("list_files");
  expect(() => trialResponse({ status: "completed", output: [reads[0]] }, data, query, role)).toThrow();
});

it("declares authorized sources in both plan tools and rejects escalation via the plan", async () => {
  const { draft } = await import("../../src/contracts/dag");
  const { projectTools, questionTool } = await import("../../container/src/workbench-contract");
  for (const mode of ["primary", "revise"] as const) {
    const query = trialRequest({ input: [{ role: "user", content: "清点".repeat(320) }],
      tools: [...projectTools, questionTool, { name: "write_output", type: "function" }] }, { mode, dispatches: 0 });
    const tool = query.tools.find(t => t.name === (mode === "primary" ? "prepare_dag" : "revise_dag"));
    expect(JSON.stringify(tool)).toContain("root_user");
    expect(new TextEncoder().encode(JSON.stringify(query)).length).toBeLessThanOrEqual(8192);
  }
  const worker = { id: "w", task: "check", title: "w", dependsOn: [], source: "root_user" };
  const reviewer = { ...worker, id: "r", dependsOn: ["w"], role: "reviewer", source: "candidates" };
  const accepts = (...nodes: object[]) => draft.safeParse({ title: "check", nodes }).success;
  expect(accepts(worker, reviewer)).toBe(true);
  expect(accepts(worker, { ...reviewer, source: "root_user" })).toBe(false);
  expect(accepts({ ...worker, source: "other_turn" }, reviewer)).toBe(false);
});

it("limits summary tools after trimming and final permits without weakening the planning cap", () => {
  const offered = ["write_output", "read_file", "prepare_dag", "revise_dag"].map(name => ({ type: "function", name }));
  const content = "x".repeat(6000) + "prepare_dag";
  const data = { tools: offered, input: [{ role: "user", content }] };
  const role = { mode: "summary" as const, dispatches: 1, required: [content] };
  const query = trialRequest(data, role);
  expect(query.tools.map(t => t.name)).not.toContain("prepare_dag");
  expect(query.tools.map(t => t.name)).not.toContain("revise_dag");
  expect(new TextEncoder().encode(JSON.stringify(query)).length).toBeLessThanOrEqual(8192);
  const final = finalTrialRequest(query, role);
  expect(final.tools.map(t => t.name)).toEqual([]);
  expect(final.instructions).toMatch(/format/i);
  for (const mode of ["primary", "reject", "direct", "replan", "revise"] as const) {
    const exhausted = trialRequest({ ...data, input: [{ role: "user", content: "task" }] }, { mode, dispatches: 3 });
    expect(exhausted.tools.some(t => ["prepare_dag", "revise_dag"].includes(t.name))).toBe(false);
  }
});

it("restricts recovered and fresh calls to the role even with a forged query", async () => {
  const { trialResponse, correctionRequest, InvalidArguments } = await import("../../src/services/trial-model");
  const tools = ["write_output","run_shell","write_file","list_files","ask_user","https_get","npm_install","npm_ci","read_file"]
    .map(name => ({ type: "function", name }));
  const data = { input: [{ role:"user",content:"work" }], tools };
  const ask = { type:"function_call", name:"ask_user", call_id:"q", arguments:'{"question":"which?","choices":[]}' };
  const forged = trialRequest(data);
  const role = { mode:"node" as const, dispatches:0, inputs:["lines:1-2"], tools:["read_file" as const] };
  const query = trialRequest(data, role);
  expect(query.tools.map(t => t.name)).toEqual(["read_file", "read_source"]);
  expect(correctionRequest(query, new InvalidArguments("ask_user"), data, 2)).toBeUndefined();
  for (const restricted of [role, {mode:"node" as const, dispatches:0}, {mode:"summary" as const, dispatches:1},
    {mode:"primary" as const, dispatches:1, liveSummary:true}]) {
    expect(() => trialResponse({status:"completed",output:[ask]},data,forged,restricted)).toThrow();
    expect(() => trialRequest({...data,input:[...data.input,ask,{type:"function_call_output",call_id:"q",output:"ok"}]},restricted)).toThrow();
    expect(finalTrialRequest(forged,restricted).tools).toEqual([]);
  }
});

it("bounds summary writes to the declared filename on every path", async () => {
  const { trialResponse } = await import("../../src/services/trial-model");
  const data = { input:[{role:"user",content:"summary"}],tools:[{type:"function",name:"write_output"}] };
  const role = { mode:"summary" as const, dispatches:1, summaryFile:"report.md" };
  const query = finalTrialRequest(trialRequest(data,role),role);
  const call = (filename:string) => ({type:"function_call",name:"write_output",call_id:"w",arguments:JSON.stringify({filename,text:"summary"})});
  expect(() => trialResponse({status:"completed",output:[call("report.md")]},data,query,role)).not.toThrow();
  expect(() => trialResponse({status:"completed",output:[call("other.md")]},data,query,role)).toThrow("tool_not_allowed");
  expect(() => trialRequest({...data,input:[...data.input,call("other.md"),{type:"function_call_output",call_id:"w",output:"vela:write_verified"}]},role)).toThrow();
});

it("rejects ambiguous inputs and privilege escalation without argument repair", async () => {
  const { draft } = await import("../../src/contracts/dag");
  const data = { input:[{role:"user",content:"plan"}],tools:[{type:"function",name:"write_output"}] };
  const query = trialRequest(data,{mode:"primary",dispatches:0});
  const worker = {id:"w",dependsOn:[],title:"task",task:"one",inputs:[],tools:[]};
  const payload = (patch:object) => ({title:"plan",nodes:[worker,{...worker,id:"x",dependsOn:["w"],...patch}]});
  expect(draft.safeParse(payload({inputs:["lines:2-4","upstream:w","attachments"],tools:["read_file"]})).success).toBe(true);
  for (const patch of [
    {inputs:["lines:1-3","root_user"]},{inputs:["lines:3-1"]},{inputs:["lines:0-1"]},
    {inputs:["upstream:y"]},{role:"reviewer",inputs:["project"]},{role:"reviewer",tools:["ask_user"]},
    {tools:["prepare_dag"]},{tools:["read_source"]},{tools:["ask_user","ask_user"]},{tools:["functions.ask_user"]},
  ]) {
    expect(draft.safeParse(payload(patch)).success).toBe(false);
    expect(() => delegationCall({status:"completed",output:[{type:"function_call",name:"prepare_dag",call_id:"a",
      arguments:JSON.stringify(payload(patch))}]},query)).toThrow(/plan_invalid_(inputs|dependency|tools|role)/);
  }
});

it("isolates a summary from sensitive calls in previous physical turns", () => {
  const tools = ["write_output", "ask_user", "run_shell", "read_file"].map(name => ({ type:"function",name }));
  const prior = [
    {type:"function_call",name:"ask_user",arguments:'{"question":"which?","choices":[]}',call_id:"q"},
    {type:"function_call_output",output:"yes",call_id:"q"},
    {type:"function_call",name:"run_shell",arguments:'{"command":"echo ok"}',call_id:"s"},
    {type:"function_call_output",output:"exit 0",call_id:"s"},
  ];
  const user = (content:string) => ({role:"user",content});
  const role = {mode:"summary" as const,dispatches:1,required:["summary"]};
  const query = trialRequest({input:[user("primary"), ...prior, user("summary")],tools},role);
  expect(query.tools.map(t=>t.name)).toEqual(["read_file","get_dag_results"]);
  expect(query.input).toHaveLength(1);
  expect(() => trialRequest({input:[user("summary"), ...prior],tools},role)).toThrow("tool_not_allowed");
});

it("drops summary write authority after a recorded attempt, including after resume", () => {
  const role = { mode:"summary" as const, dispatches:1, summaryFile:"out.txt", required:["summary","resume"] };
  const write = { type:"function_call", name:"write_output", call_id:"w", arguments:'{"filename":"out.txt","text":"ok"}' };
  const data = { tools:[{ type:"function",name:"write_output" }], input:[
    {role:"user",content:"summary"},write,{type:"function_call_output",call_id:"w",output:"vela:write_verified"},
    {role:"user",content:"resume"},
  ]};
  expect(trialRequest(data,role).tools.map(t=>t.name)).toEqual(["get_dag_results"]);
});

it("allows legitimate pre-steer history up to the exact live summary boundary only", () => {
  const marker = "[vela-input:"+crypto.randomUUID()+"]\nsummarize";
  const role = {mode:"primary" as const,dispatches:1,required:["first"],liveSummary:true,historyBoundary:marker};
  const tools = ["write_output","run_shell"].map(name=>({type:"function",name}));
  const user = (content:string) => ({ role:"user",content });
  const pair = [
    {type:"function_call",name:"run_shell",arguments:'{"command":"echo ok"}',call_id:"s"},
    {type:"function_call_output",call_id:"s",output:"ok"},
  ];
  expect(trialRequest({input:[user("first"),...pair,user(marker)],tools},role).tools).toEqual([]);
  expect(() => trialRequest({input:[user("first"),user(marker),...pair],tools},role)).toThrow();
});

it("binds exact delivery contracts to both plan tools without extending write authority", async () => {
  const { projectTools, questionTool } = await import("../../container/src/workbench-contract");
  const { draft } = await import("../../src/contracts/dag");
  const { trialResponse } = await import("../../src/services/trial-model");
  const data = {
    input: [{ role: "user", content: "表".repeat(667) }],
    tools: [{ name: "write_output", type: "function" }, ...projectTools, questionTool],
  };
  const csv = {
    name: "sales.csv",
    required: true,
    type: "csv" as const,
    minRows: 2,
    columns: ["日期", "金额"],
  };
  const worker = {
    id: "build",
    title: "make",
    task: "report",
    dependsOn: [],
    inputs: [],
    tools: ["write_output"],
    outputs: [csv],
  };
  const plan = (patch: object) => ({
    title: "check",
    nodes: [
      { ...worker, ...patch },
      { ...worker, id: "x", tools: [], outputs: [] },
    ],
  });
  for (const mode of ["primary", "revise"] as const) {
    const query = trialRequest(data, { mode, dispatches: 0 });
    const name = mode === "primary" ? "prepare_dag" : "revise_dag";
    const tool = query.tools.find((t) => t.name === name)!;
    expect(new TextEncoder().encode(JSON.stringify(query)).length).toBeLessThanOrEqual(8192);
    expect(JSON.stringify(tool)).toContain("minRows");
    const response = (patch: object) => ({
      status: "completed",
      output: [
        {
          type: "function_call",
          name,
          call_id: "plan",
          arguments: JSON.stringify(plan(patch)),
        },
      ],
    });
    expect(delegationCall(response({}), query)?.params).toMatchObject(plan({}));
    expect(() => delegationCall(response({ outputs: [{ ...csv, name: "../sales" }] }), query)).toThrow(
      "plan_invalid_outputs",
    );
  }
  expect(
    draft.safeParse(plan({ tools: ["run_shell"], outputs: [{ ...csv, name: "daily/sales.csv" }] })).success,
  ).toBe(true);
  for (const bad of [
    { tools: [] },
    { outputs: [csv, csv] },
    { outputs: [{ ...csv, type: "xls" }] },
    { outputs: [{ ...csv, type: "file" }] },
    { outputs: [{ ...csv, columns: ["x", "x"] }] },
    { outputs: [{ ...csv, minRows: -1 }] },
    { outputs: [{ ...csv, bogus: true }] },
    ...[".", "../a", "dir/file", "a\\b", "/a", "%2e"].map((name) => ({ outputs: [{ ...csv, name }] })),
  ])
    expect(draft.safeParse(plan(bad)).success).toBe(false);
  const role = { mode: "node" as const, dispatches: 0, tools: ["write_output" as const], outputs: [csv] };
  const call = (filename: string) => ({
    type: "function_call",
    name: "write_output",
    call_id: "c",
    arguments: JSON.stringify({ filename, text: "hi" }),
  });
  const response = (filename: string) => ({ status: "completed", output: [call(filename)] });
  const query = trialRequest(data, role);
  expect(() => trialResponse(response("sales.csv"), data, query, role)).not.toThrow();
  expect(() => trialResponse(response("extra.csv"), data, query, role)).toThrow("tool_not_allowed");
  expect(() =>
    trialRequest(
      {
        ...data,
        input: [
          ...data.input,
          call("extra.csv"),
          { type: "function_call_output", call_id: "c", output: "ok" },
        ],
      },
      role,
    ),
  ).toThrow();
  expect(trialRequest(data, { ...role, outputs: [] }).tools).toEqual([]);
  const fileRole = { ...role, tools: ["write_file" as const] };
  const write = (path: string) => () =>
    trialResponse(
      {
        status: "completed",
        output: [
          {
            type: "function_call",
            name: "write_file",
            call_id: "p",
            arguments: JSON.stringify({ path, text: "ok" }),
          },
        ],
      },
      data,
      trialRequest(data, fileRole),
      fileRole,
    );
  expect(write("outputs/sales.csv")).not.toThrow();
  expect(write("outputs/extra.csv")).toThrow("tool_not_allowed");
});

it("retains the authorized planning tool under pressure from required history", () => {
  const content = "x".repeat(5500);
  const data = { tools: [{ type: "function", name: "write_output" }], input: [{ role: "user", content }] };
  const query = trialRequest(data, { mode: "primary", dispatches: 0, required: [content] });
  expect(query.tools.map(t => t.name)).toContain("prepare_dag");
  expect(query.input).toEqual(data.input);
  expect(new TextEncoder().encode(JSON.stringify(query)).length).toBeLessThanOrEqual(8192);
});

it("retains both full tool schemas for a 6136-byte primary before checkpoint", () => {
  const content = "x".repeat(6110) + " keep the final constraint";
  const primary = (text: string) => trialRequest({
    tools: [{ type: "function", name: "write_output" }],
    input: [{ role: "user", content: text }],
  }, { mode: "primary", dispatches: 0 });
  const query = primary(content);
  expect(query.input).toEqual([{ role: "user", content }]);
  expect(query.tools.map(t => t.name)).toEqual(["write_output", "prepare_dag"]);
  expect(query.tools.map(t => t.parameters)).toEqual(primary("brief").tools.map(t => t.parameters));
  expect(new TextEncoder().encode(JSON.stringify(query)).length).toBeLessThanOrEqual(8192);
});

it("does not restore discarded workbench tools when only one full schema fits", async () => {
  const { projectTools, questionTool } = await import("../../container/src/workbench-contract");
  const content = "x".repeat(6300);
  const data = {
    input: [{ role: "user", content }],
    tools: [{ type: "function", name: "write_output" }, ...projectTools, questionTool],
  };
  for (const required of [undefined, [content]]) {
    const query = trialRequest(data, { mode: "primary", dispatches: 0, required });
    expect(query.tools.map(t => t.name)).toEqual([required ? "prepare_dag" : "write_output"]);
    expect(query.input).toEqual(data.input);
    expect(new TextEncoder().encode(JSON.stringify(query)).length).toBeLessThanOrEqual(8192);
  }
});

it("removes workspace reads for text-only and inline summaries, retaining one scoped result lookup", async () => {
  const { trialResponse } = await import("../../src/services/trial-model");
  const tools = ["write_output", "read_file", "list_files"].map(name => ({ type: "function", name }));
  const user = (content:string) => ({ role: "user", content });
  const call = { type:"function_call", name:"list_files", call_id:"prev", arguments:'{"path":"."}' };
  const result = { type:"function_call_output", call_id:"prev", output:"[]" };
  const marker = "[vela-input:"+crypto.randomUUID()+"]\n";
  for (const role of [
    { mode: "summary" as const, textOnly: true, dispatches:1, required:["summary","resume"] },
    { mode: "primary" as const, liveSummary: true, textOnly: true, dispatches:1, required:["earlier"], historyBoundary:marker },
  ]) {
    const data = { tools, input: [user("earlier"), call, result, user(marker+"delivered"), user("summary"), user("resume")] };
    const query = trialRequest(data,role);
    expect(query.tools.map(t=>t.name)).toEqual(role.liveSummary ? [] : ["get_dag_results"]);
    expect(() => trialResponse({status:"completed",output:[{...call,call_id:"new"}]},data,trialRequest(data),role)).toThrow();
  }
});

it("requires a final response after three workspace reads, including across a summary checkpoint", () => {
  const tools = ["write_output", "read_file", "list_files"].map(name => ({ type: "function", name }));
  const role = {mode:"summary" as const,dispatches:1,required:["summary","resume"]};
  const reads = ["list_files","read_file","read_file"].flatMap((name,i) => [
    {type:"function_call",name,arguments:JSON.stringify({path:i?"upstream/a/file":"."}),call_id:"r"+i},
    {type:"function_call_output",output:"details",call_id:"r"+i},
  ]);
  const input = [{role:"user",content:"summary"}, ...reads, {role:"user",content:"resume"}];
  expect(trialRequest({tools,input},role).tools).toEqual([]);
  const write = trialRequest({tools,input},{...role,summaryFile:"report.txt"});
  expect(write.tools.map(t=>t.name)).toEqual(["write_output"]);
  expect(trialRequest({tools,input:input.slice(0,3)},{...role,required:["summary"]}).tools.map(t=>t.name)).toContain("read_file");
});

it.each(["checkpoint", "inline", "continuation"])(
  "projects away old completed workspace reads from a text-only summary on %s without authorizing new ones",
  async kind => {
    const { trialResponse } = await import("../../src/services/trial-model");
    const tools = ["write_output", "list_files", "read_file"].map(name => ({ type: "function", name }));
    const user = (content: string) => ({ role: "user", content });
    const marker = "[vela-input:" + crypto.randomUUID() + "]\n";
    const summary = user(marker + "released results");
    const read = (name: string, call_id: string, path: string) => [
      { type: "function_call", name, call_id, arguments: JSON.stringify({ path }) },
      { type: "function_call_output", call_id, output: "old " + call_id },
    ];
    const earlier = [user("earlier"), ...read("list_files", "primary", ".")];
    const list = read("list_files", "directory", ".");
    const file = read("read_file", "file", "inbox/current/01/a.txt");
    const resume = kind === "continuation" ? [] : [user("resume")];
    const required = [summary, ...resume].map(item => item.content);
    const role = kind === "inline"
      ? { mode: "primary" as const, dispatches: 1, textOnly: true, liveSummary: true, historyBoundary: marker,
          required: ["earlier", ...required] }
      : { mode: "summary" as const, dispatches: 1, textOnly: true, required };
    const input = [...earlier, summary, ...list, ...file, ...resume];
    const data = { tools, input };
    const saved = structuredClone(data);
    const query = trialRequest(data, role);
    expect(data).toEqual(saved);
    expect(query.input.map(item => "content" in item ? item.content.split("\n")[0] : item.call_id)).toEqual([
      ...(kind === "inline" ? ["earlier", "primary", "primary"] : []), "released results",
      ...(resume.length ? ["resume"] : []),
    ]);
    expect(query.tools.map(t => t.name)).toEqual(kind === "inline" ? [] : ["get_dag_results"]);
    const reply = (call: object) => ({ status: "completed", output: [call] });
    if (kind !== "inline") {
      const lookup = (call_id: string) => reply({
        type: "function_call", name: "get_dag_results", call_id, arguments: '{"id":"alpha"}',
      });
      expect(() => delegationCall(lookup("file"), query, data)).toThrow("tool_not_allowed");
      expect(delegationCall(lookup("fresh"), query, data)?.params).toEqual({ id: "alpha" });
    }
    for (const [call] of [file, list])
      expect(() => trialResponse(reply({ ...call, call_id: "fresh" }), data, trialRequest(data), role))
        .toThrow("tool_not_allowed");
    const write = { type: "function_call", name: "write_output", call_id: "w", arguments: '{"filename":"x","text":"ok"}' };
    const result = { type: "function_call_output", call_id: "w", output: "vela:write_verified" };
    expect(() => trialRequest({ tools, input: [...input, write, result] }, role)).toThrow("tool_not_allowed");
    expect(() => trialRequest({ tools, input: [...input, ...file] }, role)).toThrow();
    expect(() => trialRequest({ tools, input: [...input, ...read("read_file", "bad", "../bad")] }, role)).toThrow();
    expect(() => trialRequest({ tools, input: [...input, read("list_files", "incomplete", ".")[0]] }, role)).toThrow();
  },
);

it("reclaims the lookup reserve for a final approved summary write after three reads", async () => {
  const { trialResponse } = await import("../../src/services/trial-model");
  const tools = ["write_output", "list_files", "read_file"].map(name => ({ type: "function", name }));
  const content = "s".repeat(4000);
  const role = { mode: "summary" as const, dispatches: 1, required: [content], summaryFile: "approved.txt" };
  const reads = ["list_files", "read_file", "read_file"].flatMap((name, i) => [
    { type: "function_call", name, call_id: "r" + i, arguments: JSON.stringify({ path: i ? "upstream/a/file" : "." }) },
    { type: "function_call_output", call_id: "r" + i, output: "details" },
  ]);
  const input = [{ role: "user", content }, ...reads];
  const data = { tools, input };
  const query = trialRequest(data, role);
  expect(query.tools.map(t => t.name)).toEqual(["write_output"]);
  const write = {
    type: "function_call", name: "write_output", call_id: "final",
    arguments: JSON.stringify({ filename: "approved.txt", text: "x".repeat(2400) }),
  };
  const response = trialResponse({ status: "completed", output: [write] }, data, query, role);
  expect(response.status).toBe(200);
  const continuation = trialRequest({ tools, input: [
    ...input, write, { type: "function_call_output", call_id: "final", output: "x".repeat(510) },
  ] }, role);
  const size = new TextEncoder().encode(JSON.stringify(continuation)).length;
  expect(size).toBeGreaterThan(7168);
  expect(size).toBeLessThanOrEqual(8192);
  expect(continuation.tools).toEqual([]);
  expect(continuation.input.at(-2)).toEqual(write);
});
