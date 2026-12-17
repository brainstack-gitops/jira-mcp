# jira-mcp — MCP server for Jira Cloud Epics, issues & sprints

[![CI](https://github.com/Samuel-Fonseca-AI/jira-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/Samuel-Fonseca-AI/jira-mcp/actions/workflows/ci.yml)

Local [Model Context Protocol](https://modelcontextprotocol.io) server (stdio) for Jira Cloud via the REST API. It is tailored to a day-to-day Jira workflow: **Epics + hierarchy** (Epic -> Story/Task -> Subtask), sprints, JQL search, Markdown descriptions and safe previews.

It also publishes an MCP **Skill** (`skill://jira-epic/SKILL.md`) using the official Skills extension (`io.modelcontextprotocol/skills`) and exposes the skill files as standard MCP resources.

## Features

- **Epic-first hierarchy**: create an Epic with an optional tree of stories/tasks and subtasks. Parents are always created before children, using real parent keys.
- **Safe previews**: `dryRun: true` validates and returns the plan without writing to Jira.
- **Type inference**: Story/Task under Epic, subtask under Story/Task, using the project's real issue type names from Jira.
- **Markdown to ADF**: descriptions and comments accept Markdown (headings, lists, code, quotes, emphasis, links).
- **Sprints & boards**: Agile REST API plus GreenHopper reports.
- **Compact Epic tools**: list Epics, read an issue tree, attach existing issues to an Epic.
- **Hardened credentials**: Basic auth token only in the `Authorization` header, URL validation, https required (http only for localhost tests), no token logging, descriptive Jira API errors. Tests run against a local fake Jira server and need no real credentials.
- **MCP Skills**: `skills/list`, `skills/get`, `resources/directory/read`, and standard `resources/read` for skill files.

## Tools

### Epics & issue hierarchy

| Tool | Purpose |
|---|---|
| `create_epic` | Create an Epic, optionally with a children tree (stories/tasks and their subtasks). Creates Epic first, then children with `parent`. Supports `dryRun`. |
| `create_issue_tree` | Create a tree of issues under an existing Epic/Story/Task or at project root. Supports `dryRun`. |
| `create_issue` | Create any issue type. Infers type from parent when omitted. Supports `dryRun`. |
| `create_subtask` | Create a subtask using the project's real subtask type name. |
| `get_project_metadata` | Project info + issue types (cached per process). |
| `get_issue_hierarchy` | Issue with descendants (Epic -> children -> subtasks), bounded depth. |
| `list_epics` | List Epics of a project, optional status filter, compact fields + browse URLs. |
| `add_issues_to_epic` | Attach existing issues to an Epic by setting `parent` (up to 50 keys, reports partial failures). |
| `update_issue` | Edit summary, Markdown description, labels, priority, assignee (including unassign), due date, parent, custom fields. |
| `search_issues` | JQL search via `POST /rest/api/3/search/jql` with fallback to legacy `/rest/api/3/search`. |
| `get_issue` | Get an issue; optional `plainDescription` converts ADF to readable text. |
| `transition_issue`, `add_comment` | Workflow transitions and Markdown comments. |

### Sprints & boards

`list_boards`, `list_projects`, `get_sprints`, `create_sprint`, `start_sprint`, `close_sprint`, `get_sprint_issues`, `move_issues_to_sprint`, `move_issues_to_backlog`, `get_sprint_report`, `get_velocity_report`.

## MCP Skill: `jira-epic`

The server ships `skills/jira-epic/SKILL.md` (Spanish) with the Epic workflow: gather context -> compact preview -> explicit user confirmation (Sí/No) -> create -> verify/report keys.

- Server capabilities declare `extensions["io.modelcontextprotocol/skills"] = { directoryRead: true }`.
- `skills/list` and `skills/get` return skill entries with `frontmatter` and per-file SHA-256 `digest`/`size`.
- `resources/read` reads `skill://jira-epic/SKILL.md`; `resources/directory/read` lists direct children of `skill://jira-epic`.
- Server `instructions` point to `skill://jira-epic/SKILL.md` for clients without extension support.
- Write tools require an explicit user **Sí** before execution; use `dryRun: true` for previews.

## Requirements

- Node.js **20+** (tested on Node 24).
- A Jira Cloud site and an Atlassian API token.

## Install & configure

```bash
npm ci
cp .env.example .env   # edit .env; it is gitignored
```

Credentials:

- `JIRA_SITE_URL` — e.g. `https://your-domain.atlassian.net` (https required; http only allowed for localhost tests)
- `JIRA_EMAIL` — Atlassian account email
- `JIRA_API_TOKEN` — API token from https://id.atlassian.com/manage-profile/security/api-tokens

> **Never commit `.env` or real tokens.** The server loads `.env` from the repository folder at startup when present (without overriding real environment variables), or reads the three environment variables directly.
>
> Auth uses **Basic** (`base64(email:token)`), required for Jira Cloud API tokens. The token is only sent in the `Authorization` header; it is never logged or returned in tool errors. Prefer a scoped token with the minimum Jira permissions you need.

## Smoke test

```bash
npm test                              # node:test unit + MCP protocol + fake Jira integration tests
node src/index.js --tools             # tool list + count
node src/index.js --skills            # skills + resource digests summary
node src/index.js --version
node src/index.js --help
```

The test suite starts a local fake Jira HTTP server on `127.0.0.1` with fake credentials and does not require a real Jira account.

## Wire into OpenCode

Add a local MCP server to `~/.config/opencode/opencode.json` (Windows: `C:\Users\work\.config\opencode\opencode.json`) next to your other servers. The config key is only a label (for example `jira-mcp`):

```json
"jira-mcp": {
  "type": "local",
  "command": ["node", "C:/path/to/jira-mcp/src/index.js"]
}
```

Credentials come from the local `.env` or the inherited environment, so no secret is stored in the OpenCode config. Verify with `opencode mcp list` or open a new session.

## Example: create an Epic with children

Preview without writing:

```json
{
  "tool": "create_epic",
  "arguments": {
    "projectKey": "PROJ",
    "summary": "Título del Epic",
    "description": "## Objetivo\n\n...\n\n## Alcance\n\n* ...",
    "labels": ["frontend"],
    "dryRun": true,
    "children": [
      {
        "summary": "Historia hija",
        "children": [{ "summary": "Subtarea" }]
      }
    ]
  }
}
```

Then call again without `dryRun` after the user confirms **Sí**. The Epic is created first (e.g. `PROJ-500`), then the Story with `parent: PROJ-500`, then the Subtask with `parent: PROJ-501`.

Or in steps:

1. `create_epic { projectKey, summary, description }` -> save key.
2. `create_issue { projectKey, parentKey: "<EPIC-KEY>", summary }` -> infers `Story` (or `Task` if no Story type).
3. `create_issue { projectKey, parentKey: "<STORY-KEY>", summary }` -> infers the project subtask type.
4. `add_issues_to_epic { epicKey, issueKeys: [...] }` for existing work.
5. `get_issue_hierarchy { issueKey: "<EPIC-KEY>" }` to verify.

### Team-managed vs classic projects

- Team-managed projects link Epics with the issue `parent` field; the tools use that.
- Classic company-managed projects may use an **Epic Link** custom field instead. In that case pass `customFields: { "customfield_XXXXX": "<EPIC-KEY>" }` when creating/updating the child; find the real field ID in Jira before using it.

## Sprint workflow

1. `list_boards` -> `boardId`
2. `create_sprint { name, boardId, startDate, endDate, goal }`
3. `create_issue` / `create_subtask` to build the work
4. `move_issues_to_sprint { sprintId, issues: [...] }`
5. `start_sprint` -> work -> `transition_issue` -> `close_sprint`
6. `get_sprint_report` to review

## Notes

- All diagnostics go to `stderr`; `stdout` is reserved for the MCP protocol.
- Project metadata (issue types) is cached per server process; restart the server after changing Jira project configuration.
- No delete tool is exposed.
- Jira API errors include HTTP status and Jira message; partial tree creation reports already-created keys so you don't retry blindly.
- See [SECURITY.md](./SECURITY.md) for credential handling and reporting vulnerabilities.

## License

MIT — see [LICENSE](./LICENSE).
