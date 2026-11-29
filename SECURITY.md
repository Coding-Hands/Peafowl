# Security policy

## Reporting a vulnerability

Please **don't open a public issue** for security problems. Report them
privately through GitHub:
**Security → Report a vulnerability** on this repository
([direct link](https://github.com/Coding-Hands/Peafowl/security/advisories/new)).

Include what you found, how to reproduce it, and the impact you expect.
We'll acknowledge the report within a few days, keep you updated while we
work on a fix, and credit you in the release notes unless you'd rather we
didn't.

## Supported versions

Peafowl is in early development. Security fixes are made in the latest
release only; please update before reporting.

## Scope

Examples of what we'd like to hear about:

- A workspace (for example a cloned repository) that can read or write
  files outside its folder, run code without the workspace being trusted,
  or escape the script sandbox.
- Secrets (environment secrets, OAuth tokens, Git tokens) written to
  workspace files, logs or crash reports, or sent anywhere unexpected.
- Ways for a web page or API response to run code in the app.
- Problems with update signing or verification.

How the app protects these is described in
[docs/security.md](docs/security.md).
