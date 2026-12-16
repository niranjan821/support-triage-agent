// Names for the MCP `_meta` fields this project uses. Shared by the server and the agent.
//
// Idempotency (docs/design/pausable-runs.md, "Idempotency keys"):
// - a write tool that dedupes by key says so in its listing: _meta[IDEMPOTENT_TOOL] = true
// - the agent sends the key with each write call: _meta[IDEMPOTENCY_KEY] = "runId:step:callIndex"
// The key travels in _meta, not in the tool's arguments, so the model never sees it
// and the arguments stay exactly what the approver saw.
export const IDEMPOTENT_TOOL = "ledgerly/idempotent";
export const IDEMPOTENCY_KEY = "ledgerly/idempotencyKey";
