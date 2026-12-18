# Workspace format

A Peafowl workspace is a folder of plain JSON files, designed to be
committed to Git and reviewed in pull requests. This page describes format
version **1**. You can read and write these files with any tool; the app
reloads them from disk (`Mod+R`).

Design goals:

- **One item per file**, so two people editing different requests never
  conflict.
- **Stable IDs** that survive renames and moves.
- **Deterministic output**: keys in a fixed order, 2-space indentation, LF
  line endings and a trailing newline, so diffs stay small.
- **No secret values** in tracked files.
- **Lossless**: when the app saves a file, everything it doesn't change is
  written back exactly as it was. Keys it doesn't know are kept, at the top
  level and inside headers, variables, auth, bodies, examples (and their
  responses) and settings,
  and numbers are never rounded.

## Layout

```text
my-api/
├── api-client.json                  # workspace manifest (marks the folder as a workspace)
├── collections/
│   └── Store API/                   # each folder directly in collections/ is a collection
│       ├── _collection.json         # collection settings
│       ├── List products.request.json
│       └── Products/                # any deeper folder is a folder
│           ├── _folder.json         # folder settings
│           └── Create product.request.json
├── environments/
│   ├── Development.json             # shared values; secrets are named, not stored
│   └── Development.local.json       # your own overrides (gitignored)
├── openapi/                         # optional: copies of imported OpenAPI specs
├── .gitignore                       # contains *.local.json
└── .gitattributes                   # contains *.json text eol=lf
```

- A folder is a workspace if it contains `api-client.json`. It can be the
  root of a Git repository or any folder inside one, and a repository can
  hold several workspaces.
- Inside a collection or folder, subfolders are folders and
  `*.request.json` files are requests. Other files, entries starting with
  `.`, and symbolic links are ignored. Folders can nest up to 32 levels.
- A collection or folder without its `_collection.json` / `_folder.json`
  still loads, named after its directory.
- A file that isn't valid JSON is shown in the tree with a warning instead
  of hiding the rest of the workspace.

Creating a workspace in the app writes the manifest and empty
`collections/` and `environments/` folders, and adds these lines to
`.gitignore` and `.gitattributes` (creating them if needed):

```gitignore
# Per-user environment overrides (never commit)
*.local.json
```

```gitattributes
# API client files: always LF in the repository
*.json text eol=lf
```

## Common conventions

- **`formatVersion`**: currently `1`; assumed to be `1` when absent, and
  never changed by a save. A workspace whose manifest has a newer version
  doesn't open. Collections, folders, requests and environments with a
  newer version are shown with a warning but can't be edited.
- **`id`**: a UUID (the app generates lowercase UUID v7). Generated when an
  item is created or first saved, and never changed by renames or moves.
  The workspace and environment IDs also key the secrets stored on each
  computer, so don't change them by hand.
- **Empty values are omitted**: empty strings, arrays and objects are left
  out when the app writes a file.
- **Key order**: the keys listed for each file below come first, in that
  order, followed by any other keys.
- **Key-value items** (headers, form fields):
  `{ "key": "…", "value": "…", "enabled": false }`. `enabled` defaults to
  `true` and is omitted when true.
- **Variables**: `{ "name": "…", "value": "…", "enabled": false }`. Names
  must be unique within a list and can't contain `{` or `}`.

## Workspace manifest: `api-client.json`

| Key | Type | Description |
| --- | --- | --- |
| `formatVersion` | integer | Format version (`1`). |
| `id` | string | Workspace ID. |
| `name` | string | Display name (defaults to the folder name). |
| `description` | string | Optional description. |
| `variables` | Variable[] | Workspace variables (lowest precedence). |

```json
{
  "formatVersion": 1,
  "id": "01a222c8-49a8-73db-9dab-328139022830",
  "name": "Store API"
}
```

## Collections and folders: `_collection.json`, `_folder.json`

| Key | Type | Description |
| --- | --- | --- |
| `formatVersion` | integer | Format version. |
| `id` | string | Item ID. |
| `name` | string | Display name (defaults to the directory name). |
| `order` | integer | Position among siblings; see [ordering](#ordering-and-file-names). |
| `description` | string | Markdown description. |
| `headers` | KeyValue[] | Headers added to every request inside. |
| `authentication` | Auth | Auth for every request inside; absent means inherit. |
| `variables` | Variable[] | Variables for every request inside. |

## Requests: `*.request.json`

| Key | Type | Description |
| --- | --- | --- |
| `formatVersion` | integer | Format version. |
| `id` | string | Item ID. |
| `name` | string | Display name (defaults to the file name). |
| `order` | integer | Position among siblings. |
| `description` | string | Markdown description (shown in the Docs tab). |
| `protocol` | string | `"websocket"` for WebSocket requests; omitted for HTTP. |
| `method` | string | HTTP method, upper case. Any valid token, including custom methods. Default `GET`. |
| `url` | string | URL as sent, including the query string. May contain `{{variables}}`. |
| `disabledParams` | DisabledParam[] | Query parameters that are switched off, so not in `url`: `[{ "key", "value", "index" }]`. `index` is the position (from 0) in the Params table, counting enabled parameters too. |
| `headers` | KeyValue[] | Request headers. |
| `authentication` | Auth | Absent means inherit from the folder or collection. |
| `body` | Body | Absent means no body. For WebSocket requests, the message to send. |
| `examples` | Example[] | Saved examples: the request as sent and, optionally, its response. |
| `variables` | Variable[] | Request variables. |
| `scripts` | Scripts | Pre-request and post-response scripts. |
| `settings` | Settings | Per-request options. |

```json
{
  "formatVersion": 1,
  "id": "01a222c8-4a81-7499-926d-e77e0c51e0a3",
  "name": "Create product",
  "order": 2000,
  "description": "Adds a product to the catalogue.",
  "method": "POST",
  "url": "{{baseUrl}}/products",
  "body": {
    "type": "json",
    "content": {
      "name": "Wireless Headphones",
      "price": 4999,
      "stock": 25
    }
  }
}
```

### Body

| `type` | Other keys |
| --- | --- |
| `json` | `content`: the JSON value, with numbers and escapes exactly as written (so very large numbers and long decimals are safe), or a string holding the text when it isn't valid JSON. |
| `text`, `xml` | `content`: string. |
| `graphql` | `query`: string; `variables`: JSON value (or string, as for `json`). |
| `formUrlEncoded` | `content`: KeyValue[]. |
| `multipart` | `content`: `[{ "key", "value", "type": "file", "enabled": false }]`. `type` is omitted for text parts; for file parts `value` is a file path. |
| `binary` | `file`: file path, or `null`. |

File paths in bodies point at files on your computer and may contain
`{{variables}}`; use a variable if the path differs between people.

### Auth

`authentication` is an object with a `type`:

| `type` | Other keys |
| --- | --- |
| `none` | No auth (stops inheritance). |
| `basic` | `username`, `password`. |
| `bearer` | `token`; optional `prefix` (default `Bearer`; `-` sends the bare token). |
| `apiKey` | `key`, `value`, `in`: `header` (default) or `query`. |
| `oauth2` | `grantType` (`authorizationCode` or `clientCredentials`), `authUrl`, `tokenUrl`, `clientId`, `clientSecret`, `scope`, `audience`, `usePkce` (default `true`), `redirectUri` (empty for an automatic loopback address), `clientAuth` (`body` or `basic`), `tokenPrefix`. |

Credentials should be `{{variables}}` that point at
[secret environment variables](#secret-variables); the app warns when a
value is typed in directly. OAuth tokens are never written to the
workspace.

### Scripts, examples and settings

```json
"scripts": {
  "preRequest": ["vars.set(\"ts\", Date.now());"],
  "postResponse": [
    "test(\"created\", () => {",
    "  expect(res.status).to.equal(201);",
    "});"
  ]
},
"examples": [
  { "name": "Minimal", "summary": "Only required fields", "body": { "type": "json", "content": { "name": "Mug" } } },
  {
    "name": "201 Created",
    "method": "POST",
    "url": "{{baseUrl}}/products",
    "headers": [{ "key": "Content-Type", "value": "application/json" }],
    "body": { "type": "json", "content": { "name": "Mug" } },
    "response": {
      "status": 201,
      "statusText": "Created",
      "headers": [{ "key": "Location", "value": "/products/7" }],
      "body": { "type": "json", "content": { "id": 7, "name": "Mug" } }
    }
  }
],
"settings": { "timeoutMs": 5000, "followRedirects": false, "verifyTls": false }
```

- Scripts are stored one array element per line so diffs stay readable;
  see the [scripting API](scripting.md).
- Each example has a `name` (unique within the request) and optionally a
  `summary`, the `method`, `url`, `headers` and `body` it sent, and the
  `response` it got. A missing `method`, `url` or `headers` means the
  request's own; examples imported from OpenAPI don't store them.
  `response` has a `status` and optionally `statusText`, `headers` and a
  `body`. Both bodies use the same shape as the request's `body`; a response
  body is `json`, `xml` or `text`.
- `settings` keys are all optional: `timeoutMs` (default 30000; `0` means
  no timeout), `followRedirects` (default `true`, up to 10 redirects),
  `verifyTls` (default `true`).

## Environments: `environments/<name>.json`

| Key | Type | Description |
| --- | --- | --- |
| `formatVersion` | integer | Format version. |
| `id` | string | Environment ID. |
| `name` | string | Display name; the file name follows it. |
| `variables` | array | `{ "name", "value", "enabled": false }`, or `{ "name", "secret": true }` for a secret. Other keys on a variable are kept when it's edited or renamed. |

```json
{
  "formatVersion": 1,
  "id": "01a222c8-4d0a-74bb-86fe-d21bb638562f",
  "name": "Development",
  "variables": [
    { "name": "baseUrl", "value": "http://localhost:8080" },
    { "name": "apiToken", "secret": true }
  ]
}
```

### Secret variables

A secret variable's name is committed but its value isn't: each person
enters it once, and it's stored in their OS credential store, keyed by the
workspace ID, environment ID and variable name. If a committed file
contains a value for a secret variable, the app flags it and moves the
value into the credential store on the next save.

### Local overrides: `<name>.local.json`

Gitignored, per-person values for non-secret variables of the matching
environment, for example a local `baseUrl`:

```json
{
  "variables": [{ "name": "baseUrl", "value": "http://localhost:3000" }]
}
```

An override replaces the shared value; it doesn't add variables. The app
deletes the file when there are no overrides left.

## Variables

`{{name}}` is replaced in the URL, headers, bodies (including file paths)
and auth fields. Spaces inside the braces are ignored, values aren't
expanded again, and a request with an unknown variable isn't sent.

Precedence, lowest to highest:

1. Workspace (`api-client.json`)
2. Collection
3. Selected environment (with your local overrides)
4. Folders, outermost first
5. Request
6. Runner data row (CSV/JSON data files)
7. Runtime variables set by scripts (in memory only)

## Inheritance

- **Headers:** collection headers, then each folder's. A deeper level
  replaces a header with the same name (case-insensitive), and the
  request's own enabled headers win.
- **Auth:** a request without `authentication` uses its nearest folder or
  collection that has one; if none does, no auth is sent. `"none"` stops
  inheritance. An explicit `Authorization` header on the request wins.

## Ordering and file names

- Items in a collection or folder are sorted by `order` (ascending; items
  without one come last), then by name, then by ID. Folders and requests
  share one sequence.
- New items get the largest sibling `order` plus 1000. Moving an item up or
  down picks a value between its new neighbours, so other files rarely
  change. Storing the order in each item (instead of a list in the parent)
  means two people adding requests to the same folder don't conflict.
- File and folder names are derived from display names: characters not
  allowed on Windows, macOS or Linux (`<>:"/\|?*` and control characters)
  become `-`, names are trimmed and limited to 80 characters, reserved
  Windows names get a `_` suffix, and clashes get ` 2`, ` 3`, … Display
  names themselves can be up to 200 characters.
- The `name` key is what the app shows; the file name is only cosmetic. If
  they drift apart (for example after editing `name` by hand), **Rename**
  in the tree renames the file to match, even when the name is unchanged.

## Import metadata

Imports may add these keys, which the app keeps and uses later:

- `importedFrom` on collections, folders and requests: where an item came
  from (`{ "format": "postman" | "bruno", … }`), including scripts that
  couldn't be converted.
- `openapi` on collections imported from OpenAPI: the spec's `title`,
  `version`, `specVersion`, `source` (`{ "url" }` or `{ "file" }`), `sha256`,
  `importedAt` and `copy` (the path of the saved copy in `openapi/`). On
  requests: `operationId`, `method` and `path`. [Spec sync](import-export.md#checking-a-spec-for-changes)
  uses these to match operations.
