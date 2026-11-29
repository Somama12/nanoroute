# Security policy

## Reporting a vulnerability

Please **do not** open a public issue for security problems. Instead, use GitHub's private vulnerability reporting: go to the repository's **Security** tab and click **Report a vulnerability**.

Include a description, steps to reproduce, and the impact you expect. You should receive a response within a few days.

## Supported versions

Security fixes are released for the latest published version.

## Scope notes

- `createHandler` is intended to be internet-facing. Issues that let a client bypass task allowlists, size limits or `authorize`, or that leak upstream errors or keys, are in scope.
- Language models can be influenced by text in their input (prompt injection). nanoroute validates output shape (labels, JSON schema) but cannot guarantee a model follows instructions. Treat model output as untrusted, and never render it as HTML without sanitizing it.
