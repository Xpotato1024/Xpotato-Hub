# Local read-only Hub MCP over stdio

This profile exposes `hub_tasks_list` to a local MCP client. Each result row contains an explicitly configured task ID and its current execution state. Use an existing Hub data file that the launching OS account can read. Choose a local path and exact IDs you intend to share with the configured client. The dispatcher reads the file at call time, so a snapshot stays at its captured state until you replace it.

## Configure the client

Use Node.js 22 or newer. For Codex, add this block to your user `config.toml` and replace the example paths and IDs. Restart the client after saving the configuration.

```toml
[mcp_servers.xpotato-hub-readonly]
command = 'C:/Program Files/nodejs/node.exe'
args = [
  'C:/path/to/repo/apps/local-hub/mcp/stdio-readonly.mjs',
  '--data', 'C:/path/to/local/hub-snapshot.json',
  '--task-id', 'example-task-01',
  '--task-id', 'example-task-02',
]
```

For clients that use the `mcpServers` JSON format, copy the server entry from [the JSON example](../../config/mcp-readonly.example.json). Use the absolute Node executable and script paths for your machine. The data path must name an existing regular file. On Windows, use a drive-qualified path. Provide one `--task-id` argument pair per ID, up to 128 distinct IDs. Each ID must be nonempty, at most 80 characters, and contain no `*`. IDs are matched exactly.

The client starts Node directly and communicates over stdin and stdout. No package install, credential, or listener is required. OS file permissions govern access to the data file. Use a trusted local client and a data path you control. The client may log the returned IDs and states.

## Verify the connection

In the client, check that the server lists one tool, `hub_tasks_list`. Call it with `{}`. A successful response contains `tasks`, with `id` and `executionState` for each configured ID found in the file. If no configured ID exists in the file, `tasks` is empty. The profile omits task titles, descriptions, revisions, run details, approval references, links, and history.

The transport negotiates MCP `2025-11-25` or `2025-06-18` and enables tool requests after `initialize` and `notifications/initialized`. Send one UTF-8 JSON-RPC message per newline with a maximum of 64 KiB per frame, excluding the newline. Protocol responses go to stdout and process diagnostics go to stderr.

From the repository root, run the focused tests with:

```text
node --test apps/local-hub/mcp/stdio-readonly.test.mjs
```

The child-process tests use an intentionally malformed local fixture to check startup validation, protocol handling, and sanitized storage errors. A separate session test checks successful result projection using a representative dispatcher response.
