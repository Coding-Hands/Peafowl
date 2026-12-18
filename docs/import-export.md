# Import and export

Formats:

| Format | Import | Export |
| --- | --- | --- |
| OpenAPI 3.0 / 3.1 (and Swagger 2.0) | Yes | OpenAPI 3.1 (YAML or JSON) |
| Postman Collection v2.0 / v2.1 | Yes | v2.1 |
| Postman environment and globals files | Yes | With a collection export |
| Bruno collection folder | Yes | Yes |
| cURL command | Yes (dialog, or paste into a URL field) | Copy as cURL, Generate code |

Import from the **Import** button above the collection tree, or the command
palette. Export from a collection's or folder's context menu (**Export…**) or
the command palette. Copy a request as cURL from its context menu.

Every import shows a preview first, and lists anything that wasn't imported
or was changed. Every export lists anything the target format can't
represent. Nothing is dropped without being reported.

## What carries over

| This app | Postman | Bruno |
| --- | --- | --- |
| Collections and nested folders | Folders (item groups) | Folders with `folder.bru` |
| Order | Item order | `seq` |
| Method, URL, headers and query parameters (incl. disabled) | Same | Same |
| Path variables `{{id}}` as a request variable | `:id` with a URL variable | `:id` with `params:path` |
| Other request variables | Not representable | `vars:pre-request` |
| Collection and folder variables | Collection / folder `variable` | `vars:pre-request` in `collection.bru` / `folder.bru` |
| Collection and folder headers | Copied into each request on export | `headers` in `collection.bru` / `folder.bru` |
| JSON, XML, text bodies | `raw` with a language | `body:json`, `body:xml`, `body:text` |
| Form URL-encoded, multipart, binary file | `urlencoded`, `formdata`, `file` | `form-urlencoded`, `multipart-form`, `file` |
| Basic, Bearer, API key, OAuth 2.0 (client credentials, authorization code ± PKCE) | Same | Same |
| Inherit / no auth | No auth on the request / `noauth` | `inherit` / `none` |
| Pre-request and post-response scripts | `prerequest` and `test` events | `script:pre-request`, `script:post-response` |
| Examples (request and response) | Saved responses (`response` with `originalRequest`) | `example` blocks |
| Follow redirects, verify TLS | `protocolProfileBehavior` | Not exported |
| Environments (secret flags kept) | Environment files | `environments/*.bru` |

Notes:

- **Secrets.** Secret values are never exported. Imported secret values
  (Postman environments can contain them) go to the OS credential store, not
  the workspace.
- **Scripts.** Imported scripts only run in a trusted workspace. If the
  workspace is already trusted, the import dialog leaves scripts out unless
  you choose to import them. Calls the script sandbox doesn't support (such as
  `pm.sendRequest`) are listed in the import report. On export, `vars.*` calls
  are translated to `pm.variables.*` or `bru.*`; other calls specific to this
  app are reported. See [scripting.md](scripting.md).
- **Collection- and folder-level scripts** aren't run by this app. When
  imported, they are kept in the file's `importedFrom` data so they aren't
  lost.
- **Bruno assertions** (`assert` blocks) and `vars:post-response` become
  `test()` and `vars.set()` code in the post-response script.
- **Examples.** Postman saved responses and Bruno `example` blocks import as
  examples with the request they were sent with and the response (status,
  headers, body). Postman examples without a saved request follow the
  request's method, URL and headers. Duplicate example names get ` 2`, ` 3`, …
  On export every example is written back the same way; Postman has no
  place for example summaries, so they're reported. Examples store what was
  sent, so query parameters disabled in an example are dropped and reported.
- **Not supported:** Postman dynamic variables (`{{$guid}}`),
  digest/AWS/NTLM/OAuth 1.0 auth and the OAuth 2.0 password and implicit
  grants. Postman Collection v1 files must be re-exported from Postman as
  v2.1.
- **cURL.** Bash, Windows cmd (browser "Copy as cURL (cmd)") and PowerShell
  syntax. Proxies, client certificates, and data read from files (`-d @file`)
  aren't imported and are reported.
- Import source metadata (format, original IDs) is stored under
  `importedFrom` in the imported files.

## OpenAPI export

**Export… → OpenAPI 3.1** writes paths and operations, path/query/header
parameters (with examples), request bodies (schemas inferred from JSON
examples, form and multipart fields), named body examples, response
examples, auth as security schemes, folders as tags, and descriptions. The collection's base URL
variable (and the environments' values for it) become `servers`. Collection
and folder headers become header parameters on each operation. Disabled
headers and query parameters are included as optional parameters.

Examples with a response are written under `responses.<status>` for their
content type: a single example named like "200 OK" as `example`, others as
named `examples` (with a schema inferred from JSON when there's none).
Example response headers aren't exported (OpenAPI describes headers with
schemas). An example's body becomes a request body example when the
examples' bodies differ from the request's.

If the collection was imported from a spec, the saved copy is used to carry
over what the collection doesn't store: responses (examples are added to
them), components (schemas and their `$ref`s), parameter descriptions, `x-`
extensions and the API version. Operations with neither get a placeholder
`default` response.

The generated document is validated with the same validator used for
imports; any problems are listed after the export together with what can't
be represented (scripts, request settings, other variables).

## Checking a spec for changes

For collections imported from OpenAPI, **Check OpenAPI spec for changes…**
(collection context menu or command palette) compares the copy of the spec
saved at import time with a new version, from its original URL, another URL
or a file:

- Operations are matched by `operationId`, or by method and path.
- The review lists added, removed and changed operations, with what changed
  (path, method, parameters, request body schema and examples, security,
  responses), plus document-level changes (version, servers, security
  schemes). Validation errors and warnings in the new spec are shown
  separately.
- Nothing changes until you apply. Changed requests are updated **field by
  field**: a field (method, URL, body, auth, description, and each example,
  header and variable) is updated only if it still equals what the old
  spec generated. Examples you added yourself are kept. Fields you edited are kept and listed. Names, scripts, tests
  and request settings are never changed, and requests with unsaved edits
  are skipped.
- New operations are added as requests in the folder named after their tag.
  Requests for removed operations are only moved to the trash if you check
  them.
- The saved spec copy, version and hash are updated, so Git shows the spec
  diff alongside the request changes.
