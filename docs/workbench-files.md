# Workbench files

Use a new thread on the updated image. The project belongs to one primary thread and follows its successful snapshots. All browser routes require the signed-in owner and the existing staging gate. Treat names, text and file content as untrusted.

## Workspace

The shell starts in `/workspace`. File tools use paths relative to it.

| Location | What goes there |
| --- | --- |
| `inbox/current/01/<name>` through `inbox/current/10/<name>` | The original message attachments in order. Repeated names occupy different numbered directories. |
| `inbox/<batch-uuid>/01/<name>` | Additional attachments prepared at an idle tool boundary by the append hook. |
| `project/<path>` | Current project files. Edit, create or remove regular files here for version history. |
| `upstream/<node-id>/<name>` | Complete released outputs of each selected successful direct dependency. The primary summary receives all released outputs in the confirmed version. See [review gates](workbench-agents.md). |
| `outputs/<name>` | Deliverables. A successful turn publishes these separately under the existing artifact limits. |

Inbox batches and upstream node directories are temporary. An existing directory at the reserved path fails the transfer to protect unrelated files. Copy changes into the project or outputs before finishing. Uploads and archives are never executed or unpacked automatically. The manifest reaches the supervisor independently of model context limits. The model receives paths within its prompt budget and can list directories for more. No upload excerpts are added to SQL or prompts. Explicit file and shell tools can return bounded text.

The primary runtime restores only paths it tracked from the last successful snapshot before applying the current project. It preserves other workspace files, including dependencies in real `node_modules` directories. The strict project scan excludes these dependency trees. It rejects unsupported paths, links, special files and excessive changes. File versions store content only. Keep project directories writable and searchable by the supervisor, without sticky bits. For shell-created directories use mode 0770 and group 1000. An inaccessible directory fails publication before a broken snapshot can be promoted. Each child gets independent working copies of the root attachments and project only when selected in its approved plan. Child changes stay in that sandbox. Publish child work through `outputs/`.

## Owner API

Use `/api/threads/{threadId}/project` as the base path. A flat list sorted by path encodes the current tree. Split on slash to construct folders. Each version number is unique within the thread. The current revision increases even on deletion. A historical version is immutable.

| Request | Result |
| --- | --- |
| GET | `{revision, files: Version[]}` |
| GET `/history` | `{revision, versions: Version[]}` newest first, including tombstones |
| GET or HEAD `/versions/{version}/content` | Owner-only bytes. Supports single byte ranges, sandbox CSP, nosniff and `?download=1`. |
| GET `/diff?from=1&to=3` | `{lines: [{op, text}]}`. One linear-time replacement hunk. Space means unchanged, minus removed and plus added. A final empty line represents a trailing newline. |
| POST | Apply one command and return the current list. |

Owner content, HEAD, ranges, diffs and primary downloads check the recorded private R2 object version when available. A replacement returns 404 even with identical bytes. Public responses omit the R2 version.

Versions include `version`, `path`, `size`, optional `mime`, `deleted`, `author` (owner or agent), `createdAt` and nullable `expiresAt` in Unix milliseconds. Current versions do not expire. Superseded entries, tombstones and command keys are retained for 30 days. Use the private content endpoint in existing bounded preview readers. Owner uploads retain their server-detected media type. Other content is served as an octet stream. Never interpret untrusted text as HTML.

Send same-origin JSON, a fresh visible ASCII `Idempotency-Key` of 1–128 characters, and the displayed revision as `base`. Retry with the same key and identical command. Select one of these commands.

```ts
type Command =
  | { op: "put",     base: number, path: string, fileId: string }
  | { op: "rename",  base: number, version: number, path: string }
  | { op: "delete",  base: number, version: number }
  | { op: "restore", base: number, version: number }
```

Put uses a ready upload from the same thread and creates or replaces a path. Rename and delete take the current file version. Rename requires an unused destination. Restore copies a non-deleted historical version into a new version at its original path. Replacements retain the previous version. Writes conflict while a turn or proposal is active. A matching retry returns the current view. Refresh on 409. Invalid commands return 400, missing or foreign resources 404, quota exhaustion 429 and invalid ranges 416.

### Limits

- Use relative paths up to 480 UTF-8 bytes, 30 components of 1–255 bytes each. Empty, whitespace-only, dot, dot-dot and `node_modules` components, double quotes, colons, backslashes, controls and formatting characters are invalid. A file cannot also be a directory.
- Project files allow up to 512 MiB each, 128 current files and 2 GiB current bytes per thread. History including current entries allows 1024 versions and 6 GiB of logical content, counting each version. A referenced upload stays pinned and counts toward the [upload quota](files.md) even after its standalone URL expires. The diff endpoint accepts UTF-8 text without NULs, up to 64 KiB and 2048 lines per side.
- A project write can leave at most 2048 entries counting files and distinct parent directories. The runtime also limits scans to 2048 entries. Existing execution, command, disk, dependency and output limits still apply. Quota or integrity errors fail the turn and leave the last committed project intact.

## Internal contracts

SandboxDO binds the exact execution, asks ThreadDO to freeze inputs and issues a separate supervisor-only `inputs` bearer. The intercepted HTTPS POST to `ai.vela.internal/v1/inputs` accepts only `{batch}` or `{batch,index,part}`. Use `current` or an authorized append UUID. Manifest entries contain a path, size and SHA-256 of the whole file or ordered parts. File and part indexes are zero-based. The gateway validates the active owner, physical turn, generation, sandbox generation, boot and global execution switch on each request. It derives 8 MiB ranges server-side and checks R2 identity. Before serving the manifest ThreadDO checks each empty object by HEAD against its recorded R2 version, size and identity. Empty files without a recorded version must be uploaded again. The runtime retries transient errors twice, verifies bytes, then renames a private temporary file. It emits bounded activity progress. Commands cannot run during transfer.

For append delivery call `ThreadDO.freezeAppend(identity,batch,ids)` once per immutable batch. Retry with identical IDs. Use up to ten unique ready files per batch, 32 nonempty batches and 6 GiB appended per execution. At a quiescent boundary await `materializeInputs(workspace,batch,inputToken,signal,send,progress)` and include returned paths in the list passed to `clearTemporary` before snapshot. Never run this hook concurrently with a tool or command. If the send permit fails or the native task explicitly rejects a batch, remove that batch before the next tool runs. A missing or ambiguous native receipt keeps the files available until normal cleanup. See [live input](workbench-control.md).

DagDO captures immutable artifact receipts on successful child completion. Its internal `transfer` checks the signed-in owner, root, confirmed version and running recipient identity or resuming source. ThreadDO derives the target from the child account or primary source. File paths and receipts stay separate from workflow state and public plan views. Downloads continue to use the [node route](agent-dag-api.md).

The supervisor stages changed project files and deletions apart from output declarations. SandboxDO validates and streams each changed file to an immutable private R2 key with checksum verification, then seals metadata in ThreadDO. The existing workflow collects outputs before taking the snapshot. ThreadDO publishes project versions in the same terminal transaction as artifact receipts and the snapshot reference. Replays cannot add duplicate revisions. Failed or cancelled turns discard the metadata. The cleanup alarm removes abandoned writes, expired history and unreferenced uploads. No additional workflow payload carries project content.

Run `npm run check` for the local suite and `node tests/dag/integration.mjs` after building for the local simulated DAG. Image checks use an offline Linux amd64 jail and include binary transfers and UID separation. No hosted deployment is involved.
