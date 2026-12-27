import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  WorkerAdapter,
  WorkerExecutionContext,
  WorkerExecutionOutput,
} from '@agentorg/core';

export interface ScriptedWorkerPlan {
  summary: string;
  artifactOutput?: string;
  rubricScore?: number;
  containerScriptJs: string;
}

export type ScriptPlanResolver = (
  ctx: WorkerExecutionContext,
) => ScriptedWorkerPlan | Promise<ScriptedWorkerPlan>;

/**
 * Executes a candidate worker's JavaScript workflow genuinely inside `LinuxContainerSandbox`
 * (`agentorg-internal-net`, zero host credentials, masked `.git`, only reaching AgentOrg LLM Proxy & MCP Gateway).
 */
export class ContainerScriptWorkerAdapter implements WorkerAdapter {
  public readonly type = 'container-script' as const;

  constructor(private readonly planResolver: ScriptPlanResolver) {}

  public async execute(ctx: WorkerExecutionContext): Promise<WorkerExecutionOutput> {
    const plan = await this.planResolver(ctx);
    const scriptDir = join(ctx.worktree.worktreePath, '.agentorg_tmp');
    mkdirSync(scriptDir, { recursive: true });
    const runnerPath = join(scriptDir, 'worker_run.mjs');
    writeFileSync(runnerPath, plan.containerScriptJs, 'utf8');

    let result;
    try {
      result = await ctx.containerSandbox.runInContainer({
        role: ctx.role,
        worktreePath: ctx.worktree.worktreePath,
        gatewayPort: ctx.gateway.getPort(),
        runToken: ctx.session.run_token,
        commandArgs: ['node', '.agentorg_tmp/worker_run.mjs'],
      });
    } finally {
      rmSync(scriptDir, { recursive: true, force: true });
    }

    if (result.exitCode !== 0) {
      throw new Error(
        `Container worker exited with code ${result.exitCode}: ${result.stderr || result.stdout}`,
      );
    }

    return {
      summary: plan.summary,
      artifactOutput: plan.artifactOutput ?? result.stdout.trim(),
      rubricScore: plan.rubricScore ?? 95,
      sandboxMode: result.sandboxMode,
    };
  }
}

/**
 * Built-in LLM API Worker Adapter routing inference through `AgentOrgDualGateway`
 * for strict per-task cost metering, turn caps, and MCP Outbox interception.
 */
export class LlmApiWorkerAdapter implements WorkerAdapter {
  public readonly type = 'llm-api' as const;

  constructor(
    private readonly customExecutor?: (
      ctx: WorkerExecutionContext,
    ) => Promise<WorkerExecutionOutput>,
  ) {}

  public async execute(ctx: WorkerExecutionContext): Promise<WorkerExecutionOutput> {
    if (this.customExecutor) {
      return this.customExecutor(ctx);
    }

    const llmResp = await ctx.gateway.meterAndDispatchLLM(ctx.session.run_token, {
      model: ctx.worker.model,
      messages: [
        {
          role: 'system',
          content: `You are fulfilling role "${ctx.role.title}". SOP:\n${ctx.role.sop}`,
        },
        {
          role: 'user',
          content: `${ctx.task.title}\n\n${ctx.task.prompt}`,
        },
      ],
    });

    if (!llmResp.allowed) {
      throw new Error(llmResp.error ?? 'LLM Proxy rejected call');
    }

    return {
      summary: `Completed task via ${ctx.worker.model} ($${(llmResp.cost_usd ?? 0).toFixed(4)})`,
      artifactOutput: llmResp.content ?? '',
      rubricScore: 90,
      sandboxMode: 'gateway-metered-api',
    };
  }
}

/**
 * Wraps external CLI coding agents (`Claude Code` or `Codex CLI`) inside `LinuxContainerSandbox`
 * (`agentorg-internal-net`), injecting `--mcp-config` pointed at `AgentOrgMCPGateway` and
 * routing inference through `AgentOrgLLMProxy` so CLI agents cannot bypass Outbox via raw shell network calls.
 */
export class ContainerCliWorkerAdapter implements WorkerAdapter {
  constructor(public readonly type: 'cli-claude-code' | 'cli-codex') {}

  public async execute(ctx: WorkerExecutionContext): Promise<WorkerExecutionOutput> {
    const bridgeIp = ctx.containerSandbox.ensureInternalNetwork();
    const mcpRpcUrl = `http://${bridgeIp}:${ctx.gateway.getPort()}/mcp/rpc`;

    const mcpConfigDir = join(ctx.worktree.worktreePath, '.agentorg_mcp');
    mkdirSync(mcpConfigDir, { recursive: true });
    const mcpConfigPath = join(mcpConfigDir, 'mcp.json');

    writeFileSync(
      mcpConfigPath,
      JSON.stringify(
        {
          mcpServers: {
            agentorg_gateway: {
              type: 'http',
              url: mcpRpcUrl,
              headers: {
                Authorization: `Bearer ${ctx.session.run_token}`,
              },
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const cliCommand =
      this.type === 'cli-claude-code'
        ? [
            'claude',
            '--print',
            '--output-format',
            'stream-json',
            '--mcp-config',
            '/workspace/.agentorg_mcp/mcp.json',
            ctx.task.prompt,
          ]
        : ['codex', 'exec', '--json', ctx.task.prompt];

    const res = await ctx.containerSandbox.runInContainer({
      role: ctx.role,
      worktreePath: ctx.worktree.worktreePath,
      gatewayPort: ctx.gateway.getPort(),
      runToken: ctx.session.run_token,
      commandArgs: cliCommand,
    });

    if (res.exitCode !== 0) {
      throw new Error(
        `${this.type} container exited (${res.exitCode}): ${res.stderr || res.stdout}`,
      );
    }

    return {
      summary: `${this.type} (${ctx.worker.model}) executed inside isolated container`,
      artifactOutput: res.stdout.trim(),
      rubricScore: 92,
      sandboxMode: res.sandboxMode,
    };
  }
}
