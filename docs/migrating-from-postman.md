# Migrating from Postman

This guide moves a Postman collection, with its environments and scripts,
into a Peafowl workspace you can share through Git. Most collections move
in a few minutes. Every import shows a preview first and lists anything that
couldn't be carried over, so nothing is dropped silently.

For the full mapping of fields, see [Import and export](import-export.md).
For how Peafowl differs from Postman in general, see the
[comparison](comparison.md).

## 1. Export from Postman

- **Collections:** on the collection's **⋯** menu choose **Export**, then
  **Collection v2.1**. Collection v1 files aren't supported; re-export them
  as v2.1.
- **Environments:** export each environment you use from the
  **Environments** sidebar.
- **Globals:** if your requests use global variables, export the globals
  too. Peafowl imports them as an environment named "Postman globals".

Postman environment exports can contain secret values. Keep these files out
of your repository, and delete them once the import is done.

## 2. Create a workspace

A workspace is a folder, usually a Git repository. On the start screen
choose **New workspace** and pick an empty folder, or **Clone repository**
to start from a repository your team already has.

Workspaces you create are trusted. A cloned or opened workspace shows a
banner until you review and trust it, and scripts only run in trusted
workspaces. See [Security model](security.md#untrusted-workspaces).

## 3. Import

Click **Import** above the collection tree (or use the command palette) and
choose the collection and environment files. Check the preview, then
import. The import report lists anything that was changed or left out.

What carries over:

- Folders and their order; method, URL, headers (disabled ones stay
  disabled), path and query parameters.
- All body types: raw JSON, XML and text, URL-encoded, form-data and binary
  files.
- Auth: Basic, Bearer, API key and OAuth 2.0 (client credentials and
  authorization code, with or without PKCE). Requests with no auth of their
  own inherit it, as in Postman.
- Collection and folder variables.
- Pre-request and test scripts, which become pre-request and post-response
  scripts.
- Saved examples, with the request and the response.
- Environments, with secret flags kept. Imported secret values go to your
  OS credential store, never into the workspace files.

What doesn't carry over yet:

- Dynamic variables such as `{{$guid}}` and `{{$timestamp}}`. Replace them
  with a pre-request script that sets a variable.
- Disabled query parameters.
- Digest, AWS Signature, NTLM and OAuth 1.0 auth, and the OAuth 2.0 password
  and implicit grants.
- Collection- and folder-level scripts. They're kept in the files'
  `importedFrom` data so they aren't lost, but Peafowl doesn't run them.

## 4. Check your scripts

Peafowl runs scripts in a sandbox with a `pm` object that covers the parts
of Postman's script API most collections use: `pm.test`, `pm.expect`,
`pm.variables`, `pm.environment`, `pm.collectionVariables`, `pm.globals`,
`pm.iterationData`, `pm.response`, `pm.request` and `pm.info`.

Some calls fail with an error instead of being silently ignored:
`pm.sendRequest`, `pm.cookies`, `pm.visualizer`,
`pm.execution.setNextRequest` and `postman.setNextRequest`. The import
report lists the scripts that use them.

Two differences to know about:

- `pm.environment.set` and the other `set` calls write runtime variables.
  They don't change your environment files.
- Scripts are synchronous and have a 5 second time limit.

See [Postman compatibility](scripting.md#postman-compatibility) for the
details. Send a few requests, or run the collection in the collection
runner, to check that your tests pass.

## 5. Commit and share

Open the **Source control** tab, review the new files and commit. Push to
the Git host your team already uses.

Teammates clone the repository in Peafowl and enter their own secret values
once. Those are stored in each person's OS credential store. Per-person
values that aren't secret go in the gitignored `<name>.local.json` override
files. Nothing private reaches the repository, and a scan runs before every
commit to catch secrets in the wrong place.

## Going back

You're not locked in. Export any collection or folder as a Postman v2.1
collection, with its environments, from its context menu (**Export…**). You
can also export to OpenAPI 3.1 or a Bruno collection. The workspace itself
is plain, documented JSON; see [Workspace format](workspace-format.md).
