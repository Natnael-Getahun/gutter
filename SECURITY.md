# Security policy

Gutter is a local-first app with no Gutter server and no account. Please report
security problems privately rather than opening a public issue.

## Reporting a vulnerability

Use the repository's **Security → Report a vulnerability** private report form.
Include the version, browser or platform, exact steps to reproduce and any
evidence you can share. Do not include real tokens, passphrases or private
book files.

## Scope and expectations

- Gutter stores books and reading data on this device and only talks to the
  GitHub repository and Hugging Face dataset you configure yourself.
- Sync tokens are sealed on this device and are never included in backups.
  Remote files are not end-to-end encrypted by Gutter; use private remotes and
  fine-grained tokens.
- We will acknowledge a report as soon as practical and coordinate a fix and
  disclosure with you. This is a young single-maintainer project, so no fixed
  response time is promised.
