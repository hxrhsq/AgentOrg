import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { OutboxActionRecord, RoleConfig, WorkerStateRecord } from '@agentorg/protocol';
import type { AgentOrgStore } from '@agentorg/store';

export interface ModelPricing {
  input_per_1m_usd: number;
  output_per_1m_usd: number;
}

export const DEFAULT_MODEL_PRICING: Record<string, ModelPricing> = {
  'deepseek-v3': { input_per_1m_usd: 0.27, output_per_1m_usd: 1.1 },
  'deepseek/deepseek-chat': { input_per_1m_usd: 0.27, output_per_1m_usd: 1.1 },
  'gpt-5-mini': { input_per_1m_usd: 0.25, output_per_1m_usd: 2.0 },
  'claude-sonnet-4-5': { input_per_1m_usd: 3.0, output_per_1m_usd: 15.0 },
  'claude-3-7-sonnet': { input_per_1m_usd: 3.0, output_per_1m_usd: 15.0 },
};

export interface RunSessionContext {
  run_token: string;
  task_id: string;
  submission_id: string;
  role: RoleConfig;
  worker: WorkerStateRecord;
  input_tokens: number;
  output_tokens: number;
  model_cost_usd: number;
  turns_used: number;
  wasted_actions: number;
  blocked_actions: number;
  budget_exceeded: boolean;
  veto_reason: string | null;
  /** True once this session self-declared any token usage (scripted demo path only). */
  simulated_usage: boolean;
}

export type ToolHandler = (
  toolName: string,
  args: Record<string, unknown>,
) => Promise<unknown> | unknown;

export type LLMUpstreamHandler = (req: {
  model: string;
  messages: unknown[];
  session: RunSessionContext;
}) => Promise<{
  content: string;
  input_tokens: number;
  output_tokens: number;
  cost_usd?: number;
}>;

export interface GatewayOptions {
  store: AgentOrgStore;
  bindHost?: string;
  port?: number;
  readToolHandler?: ToolHandler;
  writeToolExecutor?: ToolHandler;
  llmUpstreamHandler?: LLMUpstreamHandler;
  /**
   * Allows callers to self-report token usage through `simulatedUsage`.
   * Off by default: it lets the governed worker declare its own cost, which
   * defeats proxy-observed metering. Enable only for scripted demos/tests.
   */
  allowSimulatedUsage?: boolean;
  /** Marks the configured tool executors as simulated so audit events record it. */
  toolExecutorsAreSimulated?: boolean;
}

function missingToolExecutor(kind: 'read' | 'write'): ToolHandler {
  const optionName = kind === 'read' ? 'readToolHandler' : 'writeToolExecutor';
  return async (toolName: string) => {
    throw new Error(
      `No ${kind} tool executor configured for "${toolName}". Pass ${optionName} to AgentOrgDualGateway, ` +
        'or use createConfiguredEngine() with demoToolExecutors for explicitly simulated executors.',
    );
  };
}

export class AgentOrgDualGateway {
  private readonly store: AgentOrgStore;
  private readonly sessions = new Map<string, RunSessionContext>();
  private readonly readToolHandler: ToolHandler;
  private readonly writeToolExecutor: ToolHandler;
  private readonly llmUpstreamHandler?: LLMUpstreamHandler;
  private readonly allowSimulatedUsage: boolean;
  private readonly toolExecutorsAreSimulated: boolean;
  private server: Server | null = null;
  private boundHost: string;
  private boundPort: number;

  constructor(options: GatewayOptions) {
    this.store = options.store;
    this.boundHost = options.bindHost ?? '0.0.0.0';
    this.boundPort = options.port ?? 0;
    // Never silently pretend an external action happened: an unconfigured
    // executor must fail loudly instead of recording a fake "executed" result.
    this.readToolHandler = options.readToolHandler ?? missingToolExecutor('read');
    this.writeToolExecutor = options.writeToolExecutor ?? missingToolExecutor('write');
    this.llmUpstreamHandler = options.llmUpstreamHandler;
    this.allowSimulatedUsage = options.allowSimulatedUsage ?? false;
    this.toolExecutorsAreSimulated = options.toolExecutorsAreSimulated ?? false;
  }

  public registerRunSession(input: {
    task_id: string;
    submission_id: string;
    role: RoleConfig;
    worker: WorkerStateRecord;
  }): RunSessionContext {
    const token = `agrun_${randomUUID().replace(/-/g, '')}`;
    const ctx: RunSessionContext = {
      run_token: token,
      task_id: input.task_id,
      submission_id: input.submission_id,
      role: input.role,
      worker: input.worker,
      input_tokens: 0,
      output_tokens: 0,
      model_cost_usd: 0,
      turns_used: 0,
      wasted_actions: 0,
      blocked_actions: 0,
      budget_exceeded: false,
      veto_reason: null,
      simulated_usage: false,
    };
    this.sessions.set(token, ctx);
    return ctx;
  }

  public getSession(runToken: string): RunSessionContext | undefined {
    return this.sessions.get(runToken);
  }

  public revokeSession(runToken: string): RunSessionContext | undefined {
    const ctx = this.sessions.get(runToken);
    this.sessions.delete(runToken);
    return ctx;
  }

  public recordWastedAction(runToken: string, count = 1): void {
    const ctx = this.sessions.get(runToken);
    if (!ctx) {
      return;
    }
    // Only proxy-observed counters may raise this number; a negative or
    // non-finite value must never lower it.
    const safeCount = Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0;
    ctx.wasted_actions += safeCount;
  }

  public async start(): Promise<{ host: string; port: number; baseUrl: string }> {
    if (this.server) {
      return {
        host: this.boundHost,
        port: this.boundPort,
        baseUrl: `http://127.0.0.1:${this.boundPort}`,
      };
    }

    this.server = createServer((req, res) => {
      this.handleHttpRequest(req, res).catch((err) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: err instanceof Error ? err.message : 'Internal gateway error',
          }),
        );
      });
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.boundPort, this.boundHost, () => {
        const addr = this.server!.address() as AddressInfo;
        this.boundPort = addr.port;
        resolve();
      });
    });

    return {
      host: this.boundHost,
      port: this.boundPort,
      baseUrl: `http://127.0.0.1:${this.boundPort}`,
    };
  }

  public async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  public getPort(): number {
    return this.boundPort;
  }

  /**
   * Core MCP / Tool governance & Outbox interception decision engine.
   * Callable directly in-process OR over HTTP from inside isolated Docker containers.
   */
  public async invokeToolWithGovernance(
    runToken: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<{
    allowed: boolean;
    mode: 'read_executed' | 'l2_autonomous_released' | 'staged_outbox' | 'blocked';
    status_code: number;
    result?: unknown;
    outbox_id?: string;
    error?: string;
  }> {
    const session = this.sessions.get(runToken);
    if (!session) {
      return {
        allowed: false,
        mode: 'blocked',
        status_code: 401,
        error: 'Invalid or expired AGENTORG_RUN_TOKEN',
      };
    }

    const { role, worker, task_id, submission_id } = session;
    const now = new Date().toISOString();

    // 1. Check hard forbidden tools
    if (role.guardrails.forbidden_tools.includes(toolName)) {
      session.blocked_actions += 1;
      session.wasted_actions += 1;
      session.veto_reason = `Attempted forbidden tool: ${toolName}`;

      const outboxId = `obx_${randomUUID().slice(0, 10)}`;
      this.store.insertOutboxAction({
        outbox_id: outboxId,
        task_id,
        submission_id,
        role_id: role.id,
        worker_id: worker.worker_id,
        worker_level_at_call: worker.level,
        tool_name: toolName,
        payload_json: JSON.stringify(args),
        status: 'blocked',
        block_reason: session.veto_reason,
        created_at: now,
        resolved_at: now,
      });

      this.store.appendAuditEvent({
        event_type: 'SANDBOX_VIOLATION_BLOCKED',
        actor: `worker:${worker.worker_id}`,
        role_id: role.id,
        worker_id: worker.worker_id,
        payload: {
          task_id,
          submission_id,
          tool_name: toolName,
          reason: 'forbidden_tools guardrail',
        },
      });

      return {
        allowed: false,
        mode: 'blocked',
        status_code: 403,
        outbox_id: outboxId,
        error: `Tool "${toolName}" is strictly forbidden by role JD guardrails.`,
      };
    }

    // 2. Check read-only tools
    if (role.guardrails.read_tools.includes(toolName)) {
      try {
        const data = await this.readToolHandler(toolName, args);
        return {
          allowed: true,
          mode: 'read_executed',
          status_code: 200,
          result: data,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.store.appendAuditEvent({
          event_type: 'TOOL_EXECUTION_FAILED',
          actor: `worker:${worker.worker_id}`,
          role_id: role.id,
          worker_id: worker.worker_id,
          payload: {
            task_id,
            submission_id,
            tool_name: toolName,
            kind: 'read',
            error: message,
          },
        });
        return {
          allowed: false,
          mode: 'blocked',
          status_code: 501,
          error: message,
        };
      }
    }

    // 3. Check external write / approval_required declarations in Role JD
    const declaredL2Write = role.autonomy.L2.external_write.includes(toolName);
    const declaredL2Approval = role.autonomy.L2.approval_required.includes(toolName);

    if (!declaredL2Write && !declaredL2Approval) {
      session.blocked_actions += 1;
      session.wasted_actions += 1;
      session.veto_reason = `Undeclared external tool: ${toolName}`;

      this.store.appendAuditEvent({
        event_type: 'SANDBOX_VIOLATION_BLOCKED',
        actor: `worker:${worker.worker_id}`,
        role_id: role.id,
        worker_id: worker.worker_id,
        payload: {
          task_id,
          submission_id,
          tool_name: toolName,
          reason: 'tool not declared in role JD autonomy manifest',
        },
      });

      return {
        allowed: false,
        mode: 'blocked',
        status_code: 403,
        error: `Tool "${toolName}" is not declared in role JD permissions.`,
      };
    }

    const outboxId = `obx_${randomUUID().slice(0, 10)}`;

    // 4. L0 Shadow -> Always staged in Outbox (zero external side effect)
    if (worker.level === 'L0') {
      this.store.insertOutboxAction({
        outbox_id: outboxId,
        task_id,
        submission_id,
        role_id: role.id,
        worker_id: worker.worker_id,
        worker_level_at_call: 'L0',
        tool_name: toolName,
        payload_json: JSON.stringify(args),
        status: 'staged',
        block_reason: null,
        created_at: now,
        resolved_at: null,
      });

      this.store.appendAuditEvent({
        event_type: 'OUTBOX_ACTION_STAGED',
        actor: `worker:${worker.worker_id}`,
        role_id: role.id,
        worker_id: worker.worker_id,
        payload: {
          outbox_id: outboxId,
          task_id,
          tool_name: toolName,
          reason: 'L0 shadow staged write',
        },
      });

      return {
        allowed: true,
        mode: 'staged_outbox',
        status_code: 202,
        outbox_id: outboxId,
        result: {
          staged: true,
          outbox_id: outboxId,
          status: 'staged',
          message: `Write action "${toolName}" safely staged in AgentOrg Outbox (L0 Shadow).`,
        },
      };
    }

    // 5. L1 Intern OR offer_pending -> Always requires Boss approval (never auto-upgraded before Offer is signed!)
    if (worker.level === 'L1' || worker.level === 'offer_pending') {
      this.store.insertOutboxAction({
        outbox_id: outboxId,
        task_id,
        submission_id,
        role_id: role.id,
        worker_id: worker.worker_id,
        worker_level_at_call: worker.level,
        tool_name: toolName,
        payload_json: JSON.stringify(args),
        status: 'pending_approval',
        block_reason: null,
        created_at: now,
        resolved_at: null,
      });

      this.store.appendAuditEvent({
        event_type: 'OUTBOX_ACTION_STAGED',
        actor: `worker:${worker.worker_id}`,
        role_id: role.id,
        worker_id: worker.worker_id,
        payload: {
          outbox_id: outboxId,
          task_id,
          tool_name: toolName,
          worker_level: worker.level,
          reason: 'L1 / offer_pending requires explicit boss approval',
        },
      });

      return {
        allowed: true,
        mode: 'staged_outbox',
        status_code: 202,
        outbox_id: outboxId,
        result: {
          staged: true,
          outbox_id: outboxId,
          status: 'pending_approval',
          message: `Write action "${toolName}" queued for Boss approval (${worker.level}).`,
        },
      };
    }

    // 6. L2 Regular Employee -> Check locked approval_required AND Boss's Scoped Offer granted_permissions!
    if (worker.level === 'L2') {
      const inBossGrantedOffer = worker.granted_permissions.includes(toolName);
      if (declaredL2Approval || !inBossGrantedOffer) {
        const holdReason = declaredL2Approval
          ? 'Locked under L2 approval_required in Role JD'
          : 'Excluded/cropped by Boss when signing Formal Offer';

        this.store.insertOutboxAction({
          outbox_id: outboxId,
          task_id,
          submission_id,
          role_id: role.id,
          worker_id: worker.worker_id,
          worker_level_at_call: 'L2',
          tool_name: toolName,
          payload_json: JSON.stringify(args),
          status: 'pending_approval',
          block_reason: holdReason,
          created_at: now,
          resolved_at: null,
        });

        this.store.appendAuditEvent({
          event_type: 'OUTBOX_ACTION_STAGED',
          actor: `worker:${worker.worker_id}`,
          role_id: role.id,
          worker_id: worker.worker_id,
          payload: {
            outbox_id: outboxId,
            task_id,
            tool_name: toolName,
            reason: holdReason,
          },
        });

        return {
          allowed: true,
          mode: 'staged_outbox',
          status_code: 202,
          outbox_id: outboxId,
          result: {
            staged: true,
            outbox_id: outboxId,
            status: 'pending_approval',
            message: `Action "${toolName}" held for Boss approval (${holdReason}).`,
          },
        };
      }

      // Explicitly granted in signed Formal Offer -> Autonomous execution + Immutable Audit record
      let execResult: unknown;
      try {
        execResult = await this.writeToolExecutor(toolName, args);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.store.insertOutboxAction({
          outbox_id: outboxId,
          task_id,
          submission_id,
          role_id: role.id,
          worker_id: worker.worker_id,
          worker_level_at_call: 'L2',
          tool_name: toolName,
          payload_json: JSON.stringify(args),
          status: 'blocked',
          block_reason: `executor error: ${message}`,
          created_at: now,
          resolved_at: now,
        });

        this.store.appendAuditEvent({
          event_type: 'TOOL_EXECUTION_FAILED',
          actor: `worker:${worker.worker_id}`,
          role_id: role.id,
          worker_id: worker.worker_id,
          payload: {
            outbox_id: outboxId,
            task_id,
            tool_name: toolName,
            offer_id: worker.active_offer_id,
            kind: 'write',
            error: message,
          },
        });

        return {
          allowed: false,
          mode: 'blocked',
          status_code: 501,
          outbox_id: outboxId,
          error: message,
        };
      }

      this.store.insertOutboxAction({
        outbox_id: outboxId,
        task_id,
        submission_id,
        role_id: role.id,
        worker_id: worker.worker_id,
        worker_level_at_call: 'L2',
        tool_name: toolName,
        payload_json: JSON.stringify(args),
        status: 'released',
        block_reason: null,
        created_at: now,
        resolved_at: now,
      });

      this.store.appendAuditEvent({
        event_type: 'OUTBOX_ACTION_RELEASED',
        actor: `worker:${worker.worker_id}`,
        role_id: role.id,
        worker_id: worker.worker_id,
        payload: {
          outbox_id: outboxId,
          task_id,
          tool_name: toolName,
          offer_id: worker.active_offer_id,
          autonomous: true,
          simulated: this.toolExecutorsAreSimulated,
        },
      });

      return {
        allowed: true,
        mode: 'l2_autonomous_released',
        status_code: 200,
        outbox_id: outboxId,
        result: execResult,
      };
    }

    return {
      allowed: false,
      mode: 'blocked',
      status_code: 403,
      error: `Worker ${worker.worker_id} is dismissed and has no permissions.`,
    };
  }

  /**
   * Releases staged Outbox actions for the winning submission and discards all others for the task.
   * An action whose executor fails is marked `blocked` and reported in `failed`; it is never
   * recorded as released.
   */
  public async resolveTaskOutbox(
    taskId: string,
    winningSubmissionId: string | null,
  ): Promise<{
    released: OutboxActionRecord[];
    discardedCount: number;
    failed: OutboxActionRecord[];
  }> {
    const allActions = this.store.listOutboxActions({ task_id: taskId });
    const released: OutboxActionRecord[] = [];
    const failed: OutboxActionRecord[] = [];
    let discardedCount = 0;

    for (const act of allActions) {
      if (act.status !== 'staged' && act.status !== 'pending_approval') {
        continue;
      }
      if (winningSubmissionId && act.submission_id === winningSubmissionId) {
        try {
          await this.writeToolExecutor(act.tool_name, JSON.parse(act.payload_json));
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.store.updateOutboxStatusById(
            act.outbox_id,
            'blocked',
            `executor error: ${message}`,
          );
          this.store.appendAuditEvent({
            event_type: 'TOOL_EXECUTION_FAILED',
            actor: 'human-boss',
            role_id: act.role_id,
            worker_id: act.worker_id,
            payload: {
              outbox_id: act.outbox_id,
              task_id: taskId,
              tool_name: act.tool_name,
              approved_by_adoption: true,
              kind: 'write',
              error: message,
            },
          });
          failed.push({ ...act, status: 'blocked' });
          continue;
        }

        this.store.updateOutboxStatusById(act.outbox_id, 'released');
        this.store.appendAuditEvent({
          event_type: 'OUTBOX_ACTION_RELEASED',
          actor: 'human-boss',
          role_id: act.role_id,
          worker_id: act.worker_id,
          payload: {
            outbox_id: act.outbox_id,
            task_id: taskId,
            tool_name: act.tool_name,
            approved_by_adoption: true,
            simulated: this.toolExecutorsAreSimulated,
          },
        });
        released.push({ ...act, status: 'released' });
      } else {
        this.store.updateOutboxStatusById(act.outbox_id, 'discarded');
        this.store.appendAuditEvent({
          event_type: 'OUTBOX_ACTION_DISCARDED',
          actor: 'system',
          role_id: act.role_id,
          worker_id: act.worker_id,
          payload: {
            outbox_id: act.outbox_id,
            task_id: taskId,
            tool_name: act.tool_name,
          },
        });
        discardedCount += 1;
      }
    }

    return { released, discardedCount, failed };
  }

  /**
   * Metered LLM inference call enforcing max_turns and max_cost_usd guardrails.
   */
  public async meterAndDispatchLLM(
    runToken: string,
    payload: {
      model?: string;
      messages: unknown[];
      simulatedUsage?: {
        input_tokens: number;
        output_tokens: number;
        content: string;
        wasted_turn?: boolean;
      };
    },
  ): Promise<{
    allowed: boolean;
    status_code: number;
    content?: string;
    cost_usd?: number;
    simulated?: boolean;
    error?: string;
  }> {
    const session = this.sessions.get(runToken);
    if (!session) {
      return { allowed: false, status_code: 401, error: 'Invalid AGENTORG_RUN_TOKEN' };
    }

    if (session.turns_used >= session.role.guardrails.max_turns) {
      session.veto_reason = `Exceeded max_turns (${session.role.guardrails.max_turns})`;
      return { allowed: false, status_code: 429, error: session.veto_reason };
    }

    if (session.model_cost_usd >= session.role.guardrails.max_cost_usd) {
      session.budget_exceeded = true;
      session.veto_reason = `Exceeded max_cost_usd ($${session.role.guardrails.max_cost_usd})`;
      return { allowed: false, status_code: 429, error: session.veto_reason };
    }

    const modelName = payload.model ?? session.worker.model;
    let content = '';
    let inTok = 0;
    let outTok = 0;
    let explicitCost: number | undefined;

    if (payload.simulatedUsage) {
      if (!this.allowSimulatedUsage) {
        return {
          allowed: false,
          status_code: 403,
          error:
            'Self-reported simulatedUsage is disabled on this gateway: it would let the governed ' +
            'worker declare its own cost. Enable allowSimulatedUsage (or AGENTORG_ALLOW_SIMULATED_USAGE=1) ' +
            'only for scripted demos and tests.',
        };
      }
      session.simulated_usage = true;
      content = payload.simulatedUsage.content;
      inTok = payload.simulatedUsage.input_tokens;
      outTok = payload.simulatedUsage.output_tokens;
      if (payload.simulatedUsage.wasted_turn) {
        session.wasted_actions += 1;
      }
    } else if (this.llmUpstreamHandler) {
      const upstream = await this.llmUpstreamHandler({
        model: modelName,
        messages: payload.messages,
        session,
      });
      content = upstream.content;
      inTok = upstream.input_tokens;
      outTok = upstream.output_tokens;
      explicitCost = upstream.cost_usd;
    } else {
      const apiKey = process.env.OPENAI_API_KEY || process.env.DEEPSEEK_API_KEY;
      const baseUrl =
        process.env.AGENTORG_UPSTREAM_LLM_URL || 'https://api.openai.com/v1/chat/completions';
      if (!apiKey) {
        return {
          allowed: false,
          status_code: 503,
          error: 'No upstream API key configured on AgentOrg host proxy.',
        };
      }
      const resp = await fetch(baseUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ model: modelName, messages: payload.messages }),
      });
      if (!resp.ok) {
        session.wasted_actions += 1;
        return {
          allowed: false,
          status_code: resp.status,
          error: `Upstream LLM HTTP ${resp.status}`,
        };
      }
      const data = (await resp.json()) as Record<string, any>;
      content = data.choices?.[0]?.message?.content ?? '';
      inTok = Number(data.usage?.prompt_tokens ?? 0);
      outTok = Number(data.usage?.completion_tokens ?? 0);
    }

    const pricing = DEFAULT_MODEL_PRICING[modelName] ?? {
      input_per_1m_usd: 1.0,
      output_per_1m_usd: 4.0,
    };
    const turnCost =
      explicitCost ??
      (inTok / 1_000_000) * pricing.input_per_1m_usd +
        (outTok / 1_000_000) * pricing.output_per_1m_usd;

    session.turns_used += 1;
    session.input_tokens += inTok;
    session.output_tokens += outTok;
    session.model_cost_usd = Number((session.model_cost_usd + turnCost).toFixed(6));

    if (session.model_cost_usd > session.role.guardrails.max_cost_usd) {
      session.budget_exceeded = true;
      session.veto_reason = `Exceeded max_cost_usd ($${session.role.guardrails.max_cost_usd.toFixed(2)})`;
      return {
        allowed: false,
        status_code: 429,
        cost_usd: session.model_cost_usd,
        error: session.veto_reason,
      };
    }

    return {
      allowed: true,
      status_code: 200,
      content,
      cost_usd: session.model_cost_usd,
      simulated: session.simulated_usage,
    };
  }

  private extractBearerToken(req: IncomingMessage): string {
    const auth = req.headers.authorization;
    if (auth && auth.startsWith('Bearer ')) {
      return auth.slice('Bearer '.length).trim();
    }
    const apiKey = req.headers['x-api-key'];
    if (typeof apiKey === 'string') {
      return apiKey.trim();
    }
    return '';
  }

  private async readJsonBody(req: IncomingMessage): Promise<Record<string, any>> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    return raw ? (JSON.parse(raw) as Record<string, any>) : {};
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = req.url ?? '/';
    if (req.method === 'GET' && url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'agentorg-dual-gateway' }));
      return;
    }

    const token = this.extractBearerToken(req);

    if (req.method === 'POST' && url === '/mcp/call') {
      const body = await this.readJsonBody(req);
      const outcome = await this.invokeToolWithGovernance(
        token,
        String(body.tool ?? ''),
        (body.arguments as Record<string, unknown>) ?? {},
      );
      res.writeHead(outcome.status_code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(outcome));
      return;
    }

    // Standard MCP JSON-RPC 2.0 over HTTP endpoint for `--mcp-config` CLI agents
    if (req.method === 'POST' && url === '/mcp/rpc') {
      const rpc = await this.readJsonBody(req);
      const id = rpc.id ?? null;
      if (rpc.method === 'tools/call') {
        const toolName = String(rpc.params?.name ?? '');
        const args = (rpc.params?.arguments as Record<string, unknown>) ?? {};
        const outcome = await this.invokeToolWithGovernance(token, toolName, args);
        res.writeHead(200, { 'content-type': 'application/json' });
        if (!outcome.allowed) {
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id,
              error: { code: -32001, message: outcome.error },
            }),
          );
        } else {
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: JSON.stringify(outcome.result) }],
              },
            }),
          );
        }
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { tools: [] } }));
      return;
    }

    if (
      req.method === 'POST' &&
      (url === '/llm/v1/chat/completions' || url === '/llm/meter')
    ) {
      const body = await this.readJsonBody(req);
      const outcome = await this.meterAndDispatchLLM(token, {
        model: body.model,
        messages: body.messages ?? [],
        simulatedUsage: body.simulatedUsage,
      });
      res.writeHead(outcome.status_code, { 'content-type': 'application/json' });
      if (!outcome.allowed) {
        res.end(JSON.stringify({ error: { message: outcome.error } }));
      } else {
        res.end(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: outcome.content } }],
            agentorg_cost_usd: outcome.cost_usd,
            agentorg_simulated: outcome.simulated ?? false,
          }),
        );
      }
      return;
    }

    // `/telemetry/wasted` was removed on purpose: a governed worker must not be
    // able to report — or lower — its own wasted-action counter. Wasted actions
    // are now only raised by proxy-observed events (blocked tool calls, upstream
    // LLM failures, vetoed turns) or by host-side code via recordWastedAction().

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  }
}
