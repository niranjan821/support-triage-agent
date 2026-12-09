# Support Triage Agent

AI agent that triages support cases for Ledgerly, a fictional invoicing SaaS. It runs on TypeScript, Gemini tool calling, MCP tools over a SQLite CRM, and RAG over help-center articles in `data/kb/`. Every customer-facing write needs a human's approval. All companies, people and policies are sample data.

- `src/agent/`: the agent loop, MCP client and audit log (`logs/audit.jsonl`)
- `src/mcp/server.ts`: read and write tools exposed over MCP
- `src/policy.ts`: risk-tier approval rules and guardrails, enforced in code
- `src/rag/`: embedding index and search
- `src/crm/`: SQLite repo and seed data
- `evals/`: scenario evals (code checks plus an LLM judge); CI fails below an 85% pass rate

## Commands

```bash
npm install
cp .env.example .env          # needs a Gemini API key
npm run setup                 # seed CRM + build KB index
npm run triage -- CASE-1004   # add --readonly to block writes
npm run chat
npm run mcp                   # run the MCP server alone
npm run eval                  # npm run eval -- --only <name>
npm test                      # unit tests, no API key needed
npm run typecheck
```

## Goal

It should look and behave like a production system: pausable runs with saved state, a web UI with a live architecture view, and deployable. Deployment target: GCP Cloud Run.
