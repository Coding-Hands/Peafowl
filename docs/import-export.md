# Import and export

Formats (plan §6.7):

| Format | Import | Export |
| --- | --- | --- |
| OpenAPI 3.0 / 3.1 (and Swagger 2.0) | Yes | Planned (M9) |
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
| Method, URL, headers (incl. disabled) | Same | Same |
| Path variables `{{id}}` as a request variable | `:id` with a URL variable | `:id` with `params:path` |
| Other request variables | Not representable | `vars:pre-request` |
| Collection and folder variables | Collection / folder `variable` | `vars:pre-request` in `collection.bru` / `folder.bru` |
| Collection and folder headers | Copied into each request on export | `headers` in `collection.bru` / `folder.bru` |
| JSON, XML, text bodies | `raw` with a language | `body:json`, `body:xml`, `body:text` |
| Form URL-encoded, multipart, binary file | `urlencoded`, `formdata`, `file` | `form-urlencoded`, `multipart-form`, `file` |
| Basic, Bearer, API key, OAuth 2.0 (client credentials, authorization code ± PKCE) | Same | Same |
| Inherit / no auth | No auth on the request / `noauth` | `inherit` / `none` |
| Pre-request and post-response scripts | `prerequest` and `test` events | `script:pre-request`, `script:post-response` |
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
- **Not supported:** Postman dynamic variables (`{{$guid}}`), disabled query
  parameters, saved example responses (request bodies from examples become
  body examples), GraphQL bodies (imported as JSON `{ query, variables }`),
  digest/AWS/NTLM/OAuth 1.0 auth and the OAuth 2.0 password and implicit
  grants. Postman Collection v1 files must be re-exported from Postman as
  v2.1.
- **cURL.** Bash, Windows cmd (browser "Copy as cURL (cmd)") and PowerShell
  syntax. Proxies, client certificates, and data read from files (`-d @file`)
  aren't imported and are reported.
- Import source metadata (format, original IDs) is stored under
  `importedFrom` in the imported files.
