# AgentOrg

> **Treat AI Agents Like Employees — Role JDs, Live Multi-Model Probation, Scoped Offer Signing, and Progressive Autonomy.**
>
> **把 AI Agent 当员工管：定岗定权、容器隔离真活赛马、计入人工成本的 `EffectiveCost` 试用期考核、老板亲签可裁剪正式 Offer。**

---

## Why AgentOrg?

Most open-source AI frameworks treat agents as **chatbots in a group chat** or **nodes in a static workflow DAG**. When indie developers and one-person companies rely on AI agents for real daily work, they hit **organizational & governance problems**:

- **Which model actually deserves the job long-term?** Two models fix the same bug: one spends **$0.03** with **0 wasted actions**; another spends **$0.18** with **3 exploratory retries**. Both pass unit tests—AgentOrg proves which employee is worth hiring.
- **Cheap API bills can hide expensive Boss rework.** If Model A costs $1 across 10 tasks but fails 2 tasks (forcing the Boss to spend time rescuing them), while Model B costs $2 and passes 10/10 with zero intervention, Model B wins on true **EffectiveCost**.
- **Passing probation $\neq$ automatic production write trust.** AgentOrg **never silently auto-promotes** an agent to `L2`. Qualifying on metrics generates a **Probation Evaluation Dossier (`《试用期转正评估报告》`)**; only when the Human Boss reviews failure history, optionally crops permissions, and clicks **Sign Formal Offer** does permission elevation occur—anchored by an immutable SHA-256 hash-chained audit event.
- **Prompt flags are not security boundaries.** `--mcp-config` alone cannot stop an `L0` shadow CLI agent from bypassing your Outbox via `curl` or `gh` in Bash. AgentOrg isolates workers inside **Linux Docker containers attached to a `--internal` network** with zero public WAN route, zero host credentials, and `/dev/null`-masked `.git` metadata—forcing 100% of inference and external tool traffic through **AgentOrg LLM Proxy** and **AgentOrg MCP Gateway**.

---

## Core Governance Architecture

```text
┌─────────────────────────────────────────────────────────────────────────┐
│                   Locked Linux Container Sandbox                        │
│  • Docker --internal network (zero public internet route / WAN DROP)    │
│  • Isolated Git Worktree (/workspace) + /dev/null masked .git           │
│  • Zero host SSH / GitHub / upstream LLM API keys mounted               │
│  • Shell command allowlist + non-root UID:GID + --cap-drop=ALL          │
└───────────────────┬─────────────────────────────────┬───────────────────┘
                    │ Inference ONLY                  │ Tools ONLY
                    ▼                                 ▼
      ┌──────────────────────────┐      ┌─────────────────────────────────┐
      │   AgentOrg LLM Proxy     │      │     AgentOrg MCP Gateway        │
      │ • Ephemeral run token    │      │ • L0: Staged in Outbox          │
      │ • Exact token/$ metering │      │ • L1 / offer_pending: Approval  │
      │ • Real-time budget cutoff│      │ • L2: Scoped Offer subset check │
      └──────────────────────────┘      └─────────────────────────────────┘
```

### Per-Level Explicit Autonomy Manifest (`role.yaml`)

`L2` never inherits unlimited permissions. High-risk operations remain permanently gated under `approval_required`, and the Boss can crop `external_write` when signing the Formal Offer:

```yaml
autonomy:
  L0:
    filesystem: isolated
    external_write: staged
  L1:
    filesystem: isolated
    external_write: approval_required
  L2:
    filesystem: worktree
    external_write:
      - github.create_issue
      - slack.post_message
    approval_required:
      - github.merge_pr
      - payment.execute
```

### True Total Cost of Ownership (`EffectiveCost`)

$$\text{EffectiveCost} = \frac{\text{ModelCost} + (N_{\text{edit}} \times C_{\text{edit}} + N_{\text{fail/rework}} \times C_{\text{rework}})}{\text{AcceptedTasks}}$$

---

## Platform Security Support Matrix (`v0.1`)

AgentOrg refuses to fake cross-platform parity by silently dropping security isolation:

| Platform | Runtime Mode | Security Guarantee |
| :--- | :--- | :--- |
| **Linux (Ubuntu/Debian + Docker)** | `linux-container` (**Tier-1**) | Full `--internal` network namespace WAN lockdown, zero host credentials, masked `.git`, isolated Git Worktree |
| **macOS (Docker Desktop / OrbStack)** | `linux-container` (**Tier-2 VM**) | Containerized Linux VM `--internal` network & credential isolation |
| **Windows Native (non-WSL2)** | Unsupported for strong sandbox | Explicit warning; untrusted CLI workers disabled unless running inside WSL2 + Docker |

---

## Quickstart (Node.js $\ge 22.5$ + Docker)

```bash
# 1. Install dependencies & build the non-chatbot Boss Workbench UI
pnpm install --allow-build=esbuild
pnpm --filter @agentorg/web build

# 2. Run the scripted Docker-isolated Bugfix Engineer CLI showcase
pnpm demo

# 3. Launch the local Boss Governance Workbench UI
#    NOTE: `pnpm up` is pnpm's built-in dependency-update command, so the script
#    must be invoked as `pnpm run up`.
pnpm run up
#    -> prints a URL like http://localhost:4310/?token=<boss-token>; open it as-is.
#    Every /api/* route requires that token (or AGENTORG_BOSS_TOKEN).

# 4. Run governance, gateway-hardening, workbench-auth & audit tests
#    (the container isolation tests are skipped automatically when Docker is absent)
NODE_OPTIONS="--experimental-sqlite" pnpm test

# 5. Type-check every package (the root tsconfig.json covers all non-web packages)
pnpm typecheck
```

---

## Built-in Hero Templates

> **These two templates are scripted replays, not measured model benchmarks.** Both candidates run
> pre-written container scripts (`ContainerScriptWorkerAdapter`) and self-report their token usage
> through `simulatedUsage`; the 7 "historical" probation tasks are seeded fixtures. The `$0.03` /
> `$0.18`, `0` / `3` wasted actions and `8/8` figures below exist to exercise the governance flow
> end to end — they are **not** evidence about any model's real cost or quality. A real comparison
> needs `LlmApiWorkerAdapter` (or a CLI adapter) with live credentials, and self-reported metrics
> stay disabled unless you explicitly opt in.

1. **`templates/bugfix-engineer` (`研发修复工程师`)**: Runs two scripted candidates against the same invoice tax bug inside isolated Docker containers & Git Worktrees (scripted `$0.03` / `0` wasted actions vs `$0.18` / `3` wasted actions), runs `node --test` inside the container, stages Slack notifications in Outbox, and walks through **Scoped Formal Offer signing**.
2. **`templates/content-editor` (`内容主笔编辑`)**: Demonstrates `EffectiveCost` TCO governance with a fixed scenario (`$1.00` API bill + 2 failed tasks requiring Boss rework = `$0.375/task` vs `$2.00` API bill with `10/10` zero-rework delivery = `$0.200/task`) and Outbox external publishing protection.

---

## Metrics Integrity & Configuration

What the gateway now enforces, and what it refuses to take on trust:

| Concern | Behaviour |
| :--- | :--- |
| Token / cost metering | Proxy-observed by default. `simulatedUsage` (self-reported usage) is **rejected with HTTP 403** unless the gateway is built with `allowSimulatedUsage: true`; the demo CLI opts in and prints a warning. Sessions that used it are flagged `simulated_usage`, and their submissions carry `+ simulated-metrics` in `sandbox_mode`. |
| Wasted actions | Raised only by proxy-observed events. The self-reported `POST /telemetry/wasted` endpoint has been **removed**, and `recordWastedAction()` clamps negative / non-finite counts to `0`. |
| External writes | A gateway without `readToolHandler` / `writeToolExecutor` now **fails loudly (HTTP 501 + `TOOL_EXECUTION_FAILED` audit event)** instead of recording an action that never happened. `createConfiguredEngine()` installs explicitly *simulated* executors (marked `simulated: true` in the audit trail) so the demo still runs; pass `demoToolExecutors: false` to get the loud failure instead. |
| Boss Workbench API | Every `/api/*` route requires the boss token (`Authorization: Bearer …` or `x-agentorg-boss-token`), the server binds `127.0.0.1` by default, wildcard CORS is gone, and cross-origin or non-loopback-`Host` requests are rejected (DNS-rebinding defence). |
| Container timeout | The container itself is killed by name (`docker kill`), not just the `docker run` client. |

Environment variables:

| Variable | Purpose |
| :--- | :--- |
| `AGENTORG_BOSS_TOKEN` | Fixed boss token for the workbench API. Otherwise a random one is generated per start and printed in the URL. |
| `AGENTORG_HOST` | Workbench bind address (default `127.0.0.1`). |
| `AGENTORG_ALLOW_SIMULATED_USAGE` | Set to `1` only when you intentionally run scripted / self-reporting workers. |
| `OPENAI_API_KEY` / `DEEPSEEK_API_KEY` | Real upstream metering through the LLM proxy. |

---

## License

MIT
