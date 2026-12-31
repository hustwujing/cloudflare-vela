// Shared by the Worker and the container. Rebuild definitions from this table,
// never relay provider descriptions, schemas or arbitrary Codex function names.
function define(name: string, description: string, fields: string[]) {
  return {
    name,
    description,
    type: "function" as const,
    deferLoading: false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: fields,
      properties: Object.fromEntries(fields.map((field) => [field, { type: "string" }])),
    },
  };
}
export const projectTools = [
  define("list_files", "List a project directory. Start with .", ["path"]),
  define("read_file", "Read UTF-8 project text.", ["path"]),
  define("write_file", "Write UTF-8 project text. Creates directories.", ["path", "text"]),
  define("edit_file", "Replace a unique literal in project text.", ["path", "before", "after"]),
  define("run_shell", "Offline Linux sh in project root. Node, npm, Python, zip. Deliver via outputs/.", [
    "command",
  ]),
  define("https_get", "Public text GET on registry.npmjs.org, registry.npmmirror.com or nodejs.org.", [
    "url",
  ]),
  define("npm_ci", "Install dependencies from a small npm v3 package-lock.json in a clean project.", [
    "path",
  ]),
  define("npm_install", "Install one npm package with no dependencies, e.g. is-number@7.0.0. No scripts.", [
    "package",
  ]),
];
export const resultBytes = 1152;
export const downloadBytes = 4 * 1024 * 1024;
export function publicURL(value: string) {
  const url = new URL(value);
  if (
    url.href !== value ||
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    !["registry.npmjs.org", "registry.npmmirror.com", "nodejs.org"].includes(url.hostname) ||
    value.includes("#") ||
    value.length > 512
  )
    throw Error();
  return url.href;
}
const packageSpec = /^([a-z0-9][a-z0-9._-]{0,95})@(\d{1,6}\.\d{1,6}\.\d{1,6})$/;
export function projectArgs(name: string, value: unknown) {
  const keys = projectTools.find((t) => t.name === name)?.inputSchema.required;
  if (
    !keys ||
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== keys.length
  )
    throw Error();
  const args: Record<string, string> = {};
  for (const key of keys) {
    const s = (value as Record<string, unknown>)[key];
    if (
      !Object.hasOwn(value, key) ||
      typeof s !== "string" ||
      !s.isWellFormed() ||
      s.includes("\0") ||
      s.length > 4096 ||
      (!s.length && key !== "text" && key !== "after")
    )
      throw Error();
    args[key] = s;
  }
  if (name === "npm_ci" && args.path.split("/").at(-1) !== "package-lock.json") throw Error();
  if (args.url) publicURL(args.url);
  if (args.package && !packageSpec.test(args.package)) throw Error();
  if (args.path && !(name === "list_files" && args.path === ".")) {
    const parts = args.path.split("/");
    if (
      args.path.length > 512 ||
      parts.length > 32 ||
      /[\\\x00-\x1f\x7f]/.test(args.path) ||
      parts.some((s) => !s || s === "." || s === "..")
    )
      throw Error();
  }
  return Object.freeze(args);
}

export const questionTool = {
  ...define(
    "ask_user",
    "Ask the owner one necessary question. Provide up to six choices or [] for free text.",
    ["question", "choices"],
  ),
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["question", "choices"],
    properties: { question: { type: "string" }, choices: { type: "array", items: { type: "string" } } },
  },
};
export function questionArgs(value: unknown) {
  const { question, choices } = value as { question: string; choices: string[] };
  const valid = (s: string, n: number) =>
    typeof s === "string" && s.trim() && s.isWellFormed() && !s.includes("\0") && s.length <= n;
  if (
    !valid(question, 500) ||
    !Array.isArray(choices) ||
    choices.length > 6 ||
    !choices.every((c) => valid(c, 100)) ||
    new Set(choices).size !== choices.length ||
    Object.keys(value as object).length !== 2
  )
    throw Error("invalid_request");
  return { question, choices };
}

// Label each native user item exactly once, outside the untrusted text.
// The adapter removes this outer label before constructing a provider query.
export function nativeInput(id: string, text: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error("invalid_input");
  return "[vela-input:" + id + "]\n" + text;
}
export function providerText(text: string) {
  return text.replace(/^\[vela-input:[a-f0-9-]{36}\]\n/, "");
}
