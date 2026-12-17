# Security

## Credentials

This repository intentionally contains **no credentials**.

- Real credentials belong only in a local `.env` file (ignored by git) or in environment variables.
- Never commit `.env`, API tokens, DSNs, webhook URLs or personal account data. Only `.env.example` with placeholders is versioned.
- Use an Atlassian API token with the minimum scopes/permissions needed for your workflow and rotate it if it is exposed.
- The server validates `JIRA_SITE_URL`, requires `https://` (local `http://` is allowed only for localhost tests), and sends the token only in the `Authorization` header.
- Error messages do not include the token. Do not paste real API responses containing secrets into issues or pull requests.
- The test suite uses fake credentials and a local fake Jira server; it never contacts a real Jira site.
- In OpenCode or other MCP client configs, pass credentials through the environment or the local `.env` file rather than hardcoding them in config committed to a repository.

If you accidentally publish a secret, revoke/rotate it immediately in Atlassian (and any other affected service) and open a private security report.

## Reporting a vulnerability

Please report security issues privately using GitHub's **Security advisories** for this repository (or contact the maintainer directly) instead of opening a public issue with exploitable details.

Include a clear description, affected tool/endpoint, reproduction steps and impact. Keep proof-of-concept data minimal and do not include real tokens or customer data.
