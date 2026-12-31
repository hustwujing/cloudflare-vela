# Staging workbench tools

Start a fresh thread on the new Linux amd64 image. Native Codex stores dynamic tool definitions with the session. The staging `gpt-oss-20b` adapter advertises only recognized tools that the app-server offered. It reconstructs their schemas, validates canonical call arguments and paired results, and reserves space for the continuation before emitting a call. Each additional provider request goes through the existing budget checks. With at most three provider calls per physical turn, combine build and test steps. The last available permit suppresses all tools that would require another provider call, including project tools and DAG result lookups. This count includes internal lookup continuations. A verified `write_output` keeps its existing direct acknowledgement.

## Model interface

Arguments are required strings except for the CSV row arrays below. Project paths are relative to the workspace. The supervisor sees `/opt/workbench/workspace` and the shell starts at `/workspace`. Preserve that root, use `inbox/` for attached files and put deliverables in `outputs/`. Create shared files with group 1000 and mode 0660, directories with 0770. The output collector stages only changed regular files after successful completion. It rejects unsafe paths, links, special files and excessive output. The pre-turn scan skips unsupported links and special entries in place so a subsequent turn can remove them. Publication remains blocked until the output tree passes validation.

| Tool | Arguments | Behavior |
|---|---|---|
| list_files | path | Use `.` for the root. Reads up to 128 directory entries. |
| read_file | path | Bounded UTF-8 excerpt of a regular file up to 1 MiB. |
| write_file | path, text | Atomic replacement, creates missing parents. |
| edit_file | path, before, after | Replaces one unique literal match in UTF-8 text up to 1 MiB. |
| write_output | filename, text | One UTF-8 download, up to 4096 UTF-16 units. For a single declared CSV with explicit columns, the [worker adapter](agent-dag-api.md#delivery-contracts) requests `filename` and `rows` (arrays of string cells) and serializes them to text. |
| run_shell | command | Owner approval required. Offline Linux sh with Node 24, npm, Python 3, make, tar, zip, unzip and basic file utilities. |
| https_get | url | Owner approval required. Public UTF-8 GET on registry.npmmirror.com, registry.npmjs.org or nodejs.org. |
| npm_ci | path | Owner approval required. Install a clean project from `package-lock.json` or `inbox/demo/package-lock.json`, including transitive dependencies. |
| npm_install | package | Owner approval required. One unscoped, exact `name@major.minor.patch` with no dependencies, e.g. `is-number@7.0.0`. |

Project tools reject unexpected fields and arguments over 4096 UTF-16 code units. A result is bounded to 1152 JSON-encoded bytes and marked when truncated. Shell results include exit status and combined output. Tool activity events contain an ID and a fixed label. The gateway treats file and tool content as untrusted input.

Example approved command for an existing JavaScript project with local dependencies

```sh
set -e
npm run build
node --test
mkdir -p outputs
zip -qr outputs/dist.zip dist
```

Example standalone Python check and delivery

```sh
set -e
python3 -m unittest discover
mkdir -p outputs
python3 -m zipfile -c outputs/project.zip src tests
```

## Reproducible npm projects

Use `npm_ci` for a small uploaded project with an adjacent `package.json` and npm lockfile v3. Start with no `node_modules`. The owner authorizes the relative lock path, exact SHA-256 and package count. Only the path comes from the model. Both manifests are rechecked after approval and after downloading. The operation consumes one model tool call and returns a bounded result using the same continuation budget as other project tools.

- Maximum 128 KiB per manifest, 16 lock entries, 8 levels, 4 MiB per tarball, 8 MiB total verified tarballs, 45 seconds fetching. The normal 20-second shell bound applies separately to installation.
- Supports public scoped and unscoped packages, regular dependencies and dev dependencies. Versions must be numeric X.Y.Z and direct ranges may use exact, caret, tilde or star. Each resolved URL must match the package and version on the npm registry or npmmirror. SHA-512 integrity is mandatory and checked before installation.
- No local or Git sources, arbitrary registries, aliases, workspaces, links, optional, peer or bundled dependencies, custom overrides, lifecycle scripts or binary shims. Unsupported dependency trees may require a smaller project. Existing dependency directories are never replaced.
- Only sanitized dependencies, regenerated offline lock data and verified bytes enter a fresh private installer directory. Project configuration is ignored. The isolated npm process receives no network or token. Installed package identities are checked before publishing `node_modules` to the project. Verify the project with a separately approved command such as `cd inbox/demo && node --test`.

## Authority and containment

`CodexExecutionRequest.tools` accepts a trusted `ToolPolicy`. Set `readOnly: true` for review to allow only list and read. The supervisor invokes `approve({name, arguments}, signal)` once per sensitive operation with the exact immutable request. Only literal true authorizes it. Missing approval, invalid arguments and revoked operations cannot execute. The approval service must bind the decision to the current owner, execution, request and abort signal. Never deserialize policy from model or browser input.

The supervisor receives a separate execution-bound workbench bearer. Its `download` function posts only a URL to the intercepted `https://ai.vela.internal/v1/workbench`. The Worker rechecks trial mode, the current tool grant, running execution, global availability and the latest consumed, unexpired approval. It spends the exact HTTP URL once or checks the approved npm package URL. For `npm_ci` the Worker bounds canonical tarballs by the approved package count and the trusted supervisor verifies the exact lock contents, package URLs and integrity. Only a failed mirror fetch observed by the Worker permits one matching registry fallback. Lost gateway replies fail closed. It constructs a fresh HTTPS GET with no incoming headers, rejects credentials, redirects and non-default ports, and limits each fetch to 7.5 seconds and 4 MiB. Package tarballs use the domestic mirror first, then the public npm registry on fetch failure. npm runs offline in a new directory with scripts disabled and the installed name and version checked before moving the package into the project. Existing nonempty package directories are preserved. Registry bytes and installed code are untrusted. There is no general dependency resolver or build toolchain for native modules.

The supervisor remains `node` (uid 1000). Codex runs outside the project so it cannot auto-load project hooks or configuration. The static launcher alone needs Linux file capabilities `cap_sys_chroot,cap_setgid,cap_setuid=ep`, normal Docker capability bounds, `close_range`, child subreaping and seccomp filtering. The jail root and its curated runtime are image-owned. The launcher closes extra descriptors, enters the fixed root, changes to uid 1001 and gid 1000, drops all capabilities and sets no-new-privileges before executing user code. No procfs, supervisor files, bearer, native session, control channel or host mounts enter the command. The seccomp allowlist permits anonymous local pairs for subprocess stdio and denies socket creation, connections, namespace creation and process-group escape. Raw container Internet remains disabled.

The launcher kills and reaps the entire command group on shell exit, cancellation, supervisor disconnect or approximately 20 seconds. Per-process limits include 12 CPU seconds, 64 MiB file size, 2 GiB virtual address space, 256 descriptors and 40 tasks per command uid. The supervisor stops excessive output above 1 MiB and checks aggregate RSS against 384 MiB every 100 ms. The launcher samples free space and inodes for growth over 256 MiB or 32768 entries. Sampling can overshoot between checks. Container resource limits remain necessary. Unsupported privileges or kernel features fail closed. There is no fallback to host execution.

## Local checks

From the repository root with Node 24.22.0, the pinned Codex CLI and a Linux amd64 Docker engine

```sh
export VELA_TARGET=staging
npm --prefix container test
npm test -- tests/gateway/ tests/dag/model.test.ts
docker build --platform linux/amd64 -t vela:workbench container
node scripts/check-workbench-image.mjs vela:workbench
npm run check
```

Image checks use network-disabled containers with no host mounts. They include the real app-server against local test responses, approved command execution, an offline fixture tarball, cancellation and a second run with all capabilities dropped. The release check runs against the exact local build. These checks do not establish whether hosted snapshots preserve Linux file capabilities. Verify that separately on an authorized staging run before relying on shell execution.
