# Peafowl compared with Postman, Insomnia and Bruno

Peafowl is for people who want their API requests to live in Git next to
their code, with no account in between. This page says where that choice
helps, and where the other tools are ahead.

The other tools change quickly, especially their plans and pricing, so this
page sticks to design differences and avoids prices and plan limits. Check
each project's own site for current details. Last reviewed December 2026.

## At a glance

| | Peafowl | Postman | Insomnia | Bruno |
| --- | --- | --- | --- | --- |
| Where collections live | Plain JSON files in a folder | Postman workspaces, synced through its cloud | App database, with optional cloud or Git sync | Plain-text `.bru` files in a folder |
| Account required | No | To save and sync collections | Optional | No |
| Open source | MIT | No | Yes | Yes (core is MIT) |
| gRPC | Not yet | Yes | Yes | Yes |
| Git built into the app | Yes: stage, commit, branches, pull, push, stash, conflicts | n/a | Git sync | Files work with Git; check their docs for in-app features |
| Secrets kept out of the repo | OS credential store, plus a pre-commit scan | n/a | n/a | n/a |
| Telemetry | None | n/a | n/a | n/a |
| Installer size | About 5 MB (Tauri) | n/a | n/a | n/a |

"n/a" means we haven't verified it, not that the feature is missing. Cells for
other tools may not match your plan or version. Corrections are welcome as
pull requests.

## Feature coverage

What Peafowl supports today, and the one thing it doesn't yet:

| Capability | Peafowl |
| --- | --- |
| HTTP, any method, all common body types | Yes |
| GraphQL | Yes |
| WebSocket | Yes |
| Server-sent events | Yes |
| gRPC | Not yet |
| MQTT | Not yet |
| OAuth 2.0 (authorization code with PKCE, client credentials) | Yes |
| Basic, Bearer and API key auth | Yes |
| Pre-request and post-response scripts, assertions | Yes (sandboxed QuickJS, chai-style, partial `pm.*` shim) |
| Collection runner with CSV/JSON data files and JUnit reports | Yes |
| Environments with per-person overrides and secret variables | Yes |
| OpenAPI import, export (3.1) and sync with a new spec version | Yes |
| Code generation | cURL, JavaScript `fetch`, Python `requests` |
| Request history | Not yet (use Git history of the files) |
| Persistent cookie jar | Not yet |
| Client certificates, manual proxy settings | Not yet |
| Collection- and folder-level scripts | Not yet (imported ones are kept, not run) |
| Mock servers, hosted monitors, public API network | No, and not planned: they need a server |

## When Peafowl is a good fit

- Your team already reviews code in pull requests and wants API requests
  reviewed the same way.
- You can't, or would rather not, put collections and secrets in a vendor's
  cloud.
- You want one small app with no sign-in, telemetry or subscription.
- You work from OpenAPI specs and want the collection and the spec to stay
  in step.

## When another tool is a better fit

- You need gRPC or MQTT today.
- You rely on hosted mock servers, scheduled monitors, or a shared public
  API catalogue. These are cloud features Peafowl doesn't have.
- Your team works inside a vendor's cloud workspace and wants live
  collaboration in the app rather than through Git.
- You depend on request history, a persistent cookie jar, client
  certificates or digest/NTLM/AWS auth.

## Moving to Peafowl

| From | How |
| --- | --- |
| Postman | **Import** a Collection v2.0/v2.1 file and any environment and globals files. Scripts, auth, variables and examples carry over; see [Migrating from Postman](migrating-from-postman.md). |
| Bruno | **Import** a collection folder. Assertions become tests. |
| Insomnia | No direct importer yet. Export your requests from Insomnia as cURL, or as OpenAPI if you maintain a spec, and import those. |
| Anything else | Paste a cURL command into the URL field, or import an OpenAPI or Swagger file. |

Every import shows a preview first and lists anything that couldn't be
carried over. Nothing is dropped silently. See
[Import and export](import-export.md).

## Moving away

Your workspace is plain, documented JSON ([workspace format](workspace-format.md)).
You can also export a collection as a Postman v2.1 collection, a Bruno
collection folder or an OpenAPI 3.1 document, so Peafowl doesn't lock you in.
