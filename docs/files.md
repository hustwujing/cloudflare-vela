# Private chat files

All routes require the existing signed-in session. Mutations require same-origin requests. Use the primary thread only. Paths below are relative to `/api/threads/{threadId}/files`.

| Method and suffix | Body | Success |
| --- | --- | --- |
| POST | JSON `{name, size, mime?}` | 201 FileView, always a fresh reservation |
| GET | — | 200 `{files: FileView[]}` including incomplete uploads |
| PUT `/{id}/parts/{number}` | Raw bytes and header `X-Content-SHA256` with lowercase hex digest of this part | 200 FileView |
| POST `/{id}/complete` | JSON `{}` | 200 FileView |
| DELETE `/{id}` | — | 204 abort incomplete or delete unused |
| GET or HEAD `/{id}/content` | Optional single HTTP byte range | 200 or 206 |
| GET or HEAD `/{id}/content?download=1` | Optional single HTTP byte range | 200 or 206, forced download |

```ts
type FileView = {
  id: string
  name: string
  size: number
  mime: string
  status: "pending" | "ready"
  expiresAt: number  // milliseconds since Unix epoch
  partSize: number  // 8388608
  parts: {number: number, sha256: string}[]  // received parts while pending
  used: boolean
  context: "metadata" | "excerpt" | "none"
}
```

Send JSON as `application/json`. Use a single filename of up to 255 UTF-8 bytes without paths, controls, formatting characters, double quotes or colons. All file formats are accepted. Each file can contain 0 to 536870912 bytes. A thread reserves up to 128 files and 6 GiB, including pending uploads. Pending reservations expire after 24 hours. Ready files expire 30 days after completion and disappear from lists and history.

Slice the file into 8 MiB parts starting at number 1. Send sequentially per file, with the exact remaining length for the last part. For zero bytes, skip PUT and complete directly. Retry a lost PUT response with identical bytes and checksum, or compare local checksums with pending receipts in GET. Completion can also be retried. Use the returned MIME for ready files. Server signatures enable inline JPEG, PNG, GIF, WebP, MP4, QuickTime, WebM, WAV, FLAC, Ogg audio, tagged MP3, M4A and PDF. Everything else downloads as octet-stream. Never render arbitrary downloaded bytes as HTML. Use the authenticated content URL directly for media playback and seeking.

## Sending messages

POST `/api/threads/{threadId}/turns` with the usual Idempotency-Key, nonempty text and optional `attachmentIds` array of up to ten unique ready IDs from this thread. Preserve order on retry. Both the turn response and its user message in GET messages include optional `attachments: FileView[]` in that order. Files can be reused. Once bound, deletion is blocked until expiry.

For new workbench turns, `metadata` means the sandbox path, size and server MIME fit the prompt budget. `none` means those details were omitted. Old messages may still display `excerpt`. Original bytes are delivered independently to numbered directories under `inbox/current/`, including files with duplicate names. The assistant can use file tools there. See [workbench files](workbench-files.md) for the project API and retention of referenced uploads.

Part URLs accept numbers 1 through 99 without leading zeros. Other number formats or values return 404. A matching number outside the file’s part count returns 400. Invalid names, sizes, checksums, duplicate IDs and incomplete completion also return 400. Missing, expired, foreign or child-thread resources return 404. Changed part bytes, concurrent writes to the same file, deletion after binding and conflicting turn retries return 409. Invalid or multiple ranges return 416 with the total size. Thread quota exhaustion returns 429.
