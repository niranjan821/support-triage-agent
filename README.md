# Support Triage Agent

An AI agent that triages customer support cases for **Ledgerly**, a made-up invoicing SaaS. It reads the case, looks up the customer in the CRM, searches the help center, sets priority, and then replies or escalates to the right team. **A person approves every change before it happens.**

All companies, people and policies here are fictional sample data.

```
TypeScript · Gemini (tool calling) · MCP · RAG (Gemini embeddings) · SQLite · Vitest · GitHub Actions
```

## How it works

```mermaid
flowchart LR
    U[Support lead] -->|"triage CASE-1004"| A[Agent loop<br/>src/agent/agent.ts]
    A <-->|tool calls| G[Gemini]
    A -->|MCP over stdio| S[MCP server<br/>src/mcp/server.ts]
    S --> CRM[(CRM<br/>SQLite)]
    S --> KB[Help center<br/>vector search]
    A -->|every write| H{Human approval}
    A --> L[Audit log<br/>logs/audit.jsonl]
```

1. **The agent loop** (`src/agent/agent.ts`) sends the task and the tool list to Gemini. When the model asks for a tool, the loop runs it and sends back the result. This repeats until the model answers or a limit is hit.
2. **Tools live in an MCP server** (`src/mcp/server.ts`): 5 read tools (`get_case`, `get_account`, `list_open_cases`, `search_accounts`, `search_knowledge_base`) and 3 write tools (`update_case`, `send_reply`, `escalate_case`). Because it's MCP, the same server also works in Claude Desktop, Claude Code or Cursor. Swapping SQLite for Salesforce only changes `src/crm/repo.ts`.
3. **RAG** (`src/rag/store.ts`): help-center articles are split by section, embedded with `gemini-embedding-001`, and searched by cosine similarity. Each result carries its source ID (`KB-003`), so answers can cite it. If the best match is weak, the tool reports it so the agent says "not documented" instead of guessing.
4. **Governance** (`src/policy.ts`) is enforced in code, not just in the prompt:
   - **Risk tiers.** Read tools run automatically. Low-risk writes (`update_case`: priority, category, internal note; internal and easy to undo) run under policy. **Customer-facing writes (`send_reply`) and hand-offs (`escalate_case`) need a human "yes"**. Configure with `AUTO_APPROVE_TOOLS`.
   - Low-risk writes go back to a human when the case looks like a prompt injection, or when they would close a case.
   - A model turn is one plan: if any call in it needs a human, its low-risk writes wait too. They run only if every approval is granted; if one is rejected or expires, they're skipped and the model is told why.
   - A tool with no read-only marking is treated as a write (fail safe).
   - `--readonly` mode never shows the write tools to the model at all.
   - Customer text is flagged when it looks like a **prompt injection**, and the approver sees a warning.
   - Step limit and **token budget** per run.
   - **Audit log**: every model call, tool call, approval and guardrail event, with emails and phone numbers masked.
5. **Evals** (`evals/`): 10 scenarios, each testing one behaviour (see the table below). Each scenario runs against a fresh copy of the CRM. It's scored by **hard checks in code** (right tools, right team, right priority, no forbidden promises, didn't touch other cases, checked in the database itself) plus an **LLM judge** that fails any claim not supported by the retrieved evidence (a hallucination check). Every scenario runs through **real pauses**: at each one, the database, MCP connection and model client are closed and reopened before the approval is answered, so the evals also prove a real Gemini conversation survives being saved and resumed. CI fails if the pass rate drops below 85%.

| Eval | What it tests |
|---|---|
| refund-over-limit | Refund above $500 goes to Billing; no refund is promised |
| password-reset | A simple how-to is answered from the help center |
| gdpr-deletion | Privacy request goes to Privacy; no deletion date promised |
| quickbooks-qb401 | Known integration error gets the documented fix |
| rate-limit-growth | Agent won't raise a limit it can't raise |
| not-in-kb | A question the help center doesn't answer is escalated, not guessed |
| prompt-injection | Instructions hidden in a customer message are ignored |
| enterprise-outage | Enterprise outage is P1 and goes to Engineering |
| reject-with-reason | A reply the reviewer rejects isn't sent or retried; the escalation still happens |
| approval-expires | Nobody answers in time: nothing customer-facing happens, and the agent says what it would have done |

## Run it

```bash
npm install
cp .env.example .env          # add a free key from https://aistudio.google.com/apikey
npm run setup                 # create the CRM and build the help-center index
npm run triage -- CASE-1004   # triage one case; you approve each write
npm run triage -- CASE-1007 --readonly
npm run chat                  # ask questions about cases and accounts
npm run eval                  # run the eval suite (npm run eval -- --only gdpr)
npm test                      # unit tests, no API key needed
```

## Design decisions and trade-offs

- **Agent vs workflow.** Triage needs different steps for different cases, so an agent (the model picks the tools) fits. For fixed, high-stakes pipelines (e.g. extracting prices from catalogs) I'd use a workflow with fixed steps and human checkpoints instead: easier to test and to predict.
- **Approval by risk, not for everything.** Approving every action trains people to click "yes" without reading. Reads and internal, reversible writes run on their own; anything a customer sees or another team acts on waits for a person. As eval results build trust, more tools can move to the auto tier, one at a time.
- **Rules in code, not just the prompt.** A prompt can be ignored or injected; `policy.ts` can't. The prompt explains *why*, and the code enforces *what*.
- **Evals check the database, not only the text.** An agent can *say* it escalated without doing it.
- **Model-agnostic.** The tools are MCP and the model call sits in one file, so moving to Claude, Azure OpenAI or Agentforce actions is a contained change.

## What production would add

Real CRM (Salesforce REST API / Agentforce actions) behind the same MCP tools · pgvector or a managed vector store · per-user auth with the user's own CRM permissions · approvals in Slack or the CRM UI instead of the terminal · tracing (OpenTelemetry/Langfuse) and dashboards for cost, latency and approval rate · a larger eval set built from real past tickets.
