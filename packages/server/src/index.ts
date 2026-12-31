import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize } from 'node:path';
import {
  ContainerCliWorkerAdapter,
  ContainerScriptWorkerAdapter,
  LlmApiWorkerAdapter,
} from '@agentorg/adapters';
import {
  AgentOrgGovernanceEngine,
  buildShowcaseContainerPlan,
  initializeShowcaseWorkspace,
} from '@agentorg/core';
import { AgentOrgDualGateway, type ToolHandler } from '@agentorg/gateway';
import type { BossDecision } from '@agentorg/protocol';
import { inspectPlatformSandboxSupport } from '@agentorg/sandbox';
import { AgentOrgStore } from '@agentorg/store';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

export interface GovernanceServerOptions {
  workspaceDir: string;
  port?: number;
  /** Defaults to 127.0.0.1. Binding to a LAN address requires a boss token. */
  host?: string;
  /** Defaults to AGENTORG_BOSS_TOKEN, otherwise a random per-process token. */
  bossToken?: string;
  webDistDir?: string;
  seedShowcase?: boolean;
  runInitialBugfixRace?: boolean;
  /** Allows self-reported token usage; only for scripted demos and tests. */
  allowSimulatedUsage?: boolean;
}

export interface RunningGovernanceServer {
  port: number;
  url: string;
  bossToken: string;
  store: AgentOrgStore;
  gateway: AgentOrgDualGateway;
  engine: AgentOrgGovernanceEngine;
  close: () => Promise<void>;
}

export interface ConfiguredEngineOptions {
  /**
   * Installs explicitly simulated tool executors (default: true) so the built-in
   * demo can run. Set to false to make every tool call fail loudly until real
   * executors are wired in.
   */
  demoToolExecutors?: boolean;
  /** Allows self-reported token usage; only for scripted demos and tests. */
  allowSimulatedUsage?: boolean;
}

export function createConfiguredEngine(
  workspaceDir: string,
  options: ConfiguredEngineOptions = {},
): {
  store: AgentOrgStore;
  gateway: AgentOrgDualGateway;
  engine: AgentOrgGovernanceEngine;
} {
  const store = new AgentOrgStore(workspaceDir);
  const useDemoExecutors = options.demoToolExecutors ?? true;

  const simulatedReadTool: ToolHandler = async (toolName, args) => ({
    simulated: true,
    tool: toolName,
    data: args,
  });
  const simulatedWriteTool: ToolHandler = async (toolName, args) => {
    console.warn(
      `[AgentOrg][SIMULATED] external write "${toolName}" was NOT executed (demo executor).`,
    );
    return { simulated: true, executed: false, tool: toolName, payload: args };
  };

  const gateway = new AgentOrgDualGateway({
    store,
    // Must stay reachable from the internal Docker bridge; every route except
    // /health requires a per-run token.
    bindHost: '0.0.0.0',
    port: 0,
    readToolHandler: useDemoExecutors ? simulatedReadTool : undefined,
    writeToolExecutor: useDemoExecutors ? simulatedWriteTool : undefined,
    toolExecutorsAreSimulated: useDemoExecutors,
    allowSimulatedUsage:
      options.allowSimulatedUsage ?? process.env.AGENTORG_ALLOW_SIMULATED_USAGE === '1',
  });
  const engine = new AgentOrgGovernanceEngine(workspaceDir, store, gateway);

  engine.registerAdapter(new ContainerScriptWorkerAdapter(buildShowcaseContainerPlan));
  engine.registerAdapter(new LlmApiWorkerAdapter());
  engine.registerAdapter(new ContainerCliWorkerAdapter('cli-claude-code'));
  engine.registerAdapter(new ContainerCliWorkerAdapter('cli-codex'));

  return { store, gateway, engine };
}

export async function startGovernanceServer(
  options: GovernanceServerOptions,
): Promise<RunningGovernanceServer> {
  const { store, gateway, engine } = createConfiguredEngine(options.workspaceDir, {
    allowSimulatedUsage: options.allowSimulatedUsage,
  });
  await gateway.start();

  if (options.seedShowcase !== false) {
    initializeShowcaseWorkspace(options.workspaceDir, engine);
  }

  if (options.runInitialBugfixRace) {
    const existingPending = store
      .listTasks('bugfix-engineer')
      .some((t) => t.status === 'awaiting_review');
    if (!existingPending) {
      await engine.dispatchTaskRace({
        roleId: 'bugfix-engineer',
        title: 'BUG-142: Discounted Invoice Tax Overcharge & Half-Up Rounding',
        prompt:
          'Fix calculateInvoiceTotal in src/pricing.mjs so discountPercent is subtracted BEFORE taxPercent is applied, and use half-up Math.round so test/pricing.test.mjs passes.',
      });
    }
  }

  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.port ?? 4310;
  const bossToken =
    options.bossToken ??
    process.env.AGENTORG_BOSS_TOKEN ??
    randomBytes(24).toString('hex');

  const server: Server = createServer((req, res) => {
    handleRequest(req, res, {
      store,
      gateway,
      engine,
      webDistDir: options.webDistDir,
      bossToken,
      bindHost: host,
    }).catch((err) => {
      sendJson(res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  });

  const actualPort = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, host, () => {
      const addr = server.address() as AddressInfo;
      resolve(addr.port);
    });
  });

  return {
    port: actualPort,
    url: `http://localhost:${actualPort}/?token=${bossToken}`,
    bossToken,
    store,
    gateway,
    engine,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      await gateway.stop();
      store.close();
    },
  };
}

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  // No CORS headers on purpose: the workbench UI is served from the same origin,
  // and a wildcard policy would let any web page drive the Boss API.
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

async function readBody(req: IncomingMessage): Promise<Record<string, any>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? (JSON.parse(raw) as Record<string, any>) : {};
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function hostNameOf(headerValue: string | undefined): string {
  if (!headerValue) {
    return '';
  }
  try {
    return new URL(`http://${headerValue}`).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function tokensMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: {
    store: AgentOrgStore;
    gateway: AgentOrgDualGateway;
    engine: AgentOrgGovernanceEngine;
    webDistDir?: string;
    bossToken: string;
    bindHost: string;
  },
): Promise<void> {
  const requestHost = hostNameOf(req.headers.host);

  // DNS-rebinding / LAN-drive-by defence: when we only listen on loopback, a
  // request arriving with a non-loopback Host header is not from this machine's
  // own browser.
  if (LOOPBACK_HOSTS.has(ctx.bindHost.toLowerCase()) && !LOOPBACK_HOSTS.has(requestHost)) {
    sendJson(res, 403, { ok: false, error: 'Refusing non-loopback Host header' });
    return;
  }

  // Same-origin only: the workbench never needs cross-origin access.
  const originHeader = req.headers.origin;
  if (typeof originHeader === 'string' && originHeader.length > 0) {
    let originHost = '';
    try {
      originHost = new URL(originHeader).hostname.toLowerCase();
    } catch {
      originHost = '';
    }
    if (originHost !== requestHost) {
      sendJson(res, 403, { ok: false, error: 'Cross-origin requests are not allowed' });
      return;
    }
  }

  const parsedUrl = new URL(req.url ?? '/', 'http://localhost');
  const pathname = parsedUrl.pathname;

  if (pathname.startsWith('/api/')) {
    const auth = req.headers.authorization;
    const headerToken =
      typeof auth === 'string' && auth.startsWith('Bearer ')
        ? auth.slice('Bearer '.length).trim()
        : typeof req.headers['x-agentorg-boss-token'] === 'string'
          ? req.headers['x-agentorg-boss-token'].trim()
          : '';
    if (!tokensMatch(headerToken, ctx.bossToken)) {
      sendJson(res, 401, {
        ok: false,
        error: 'Missing or invalid boss token. Open the URL printed by `agentorg up`.',
      });
      return;
    }
  }

  if (req.method === 'GET' && pathname === '/api/overview') {
    const roles = ctx.store.listRoles().map((role) => ({
      role,
      workers: ctx.store.listWorkers(role.id),
      metrics: ctx.engine.getRoleMetrics(role.id),
    }));

    const tasks = ctx.store.listTasks().map((task) => {
      const role = ctx.store.getRole(task.role_id)!;
      const submissions = ctx.store.listSubmissionsByTask(task.task_id);
      const outboxActions = ctx.store.listOutboxActions({ task_id: task.task_id });
      const comparison = ctx.engine.buildRaceComparison(task, role, submissions);
      return {
        task,
        submissions,
        outboxActions,
        comparison,
      };
    });

    const probationReports = ctx.store.listProbationReports();
    const formalOffers = ctx.store.listFormalOffers();
    const auditIntegrity = ctx.store.verifyLedgerIntegrity();
    const auditEvents = ctx.store.listAuditEvents().slice(-60).reverse();

    sendJson(res, 200, {
      ok: true,
      platformSandbox: inspectPlatformSandboxSupport(),
      gatewayPort: ctx.gateway.getPort(),
      roles,
      tasks,
      probationReports,
      formalOffers,
      auditIntegrity,
      auditEvents,
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/tasks/race') {
    const body = await readBody(req);
    const roleId = String(body.roleId ?? 'bugfix-engineer');
    const title = String(
      body.title ?? 'BUG-142: Discounted Invoice Tax Overcharge & Half-Up Rounding',
    );
    const prompt = String(
      body.prompt ??
        'Fix calculateInvoiceTotal in src/pricing.mjs so discountPercent is applied before taxPercent and rounded half-up.',
    );

    const outcome = await ctx.engine.dispatchTaskRace({
      roleId,
      title,
      prompt,
    });
    sendJson(res, 200, { ok: true, ...outcome });
    return;
  }

  const reviewMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/review$/);
  if (req.method === 'POST' && reviewMatch) {
    const taskId = decodeURIComponent(reviewMatch[1]);
    const body = await readBody(req);
    const decision = String(body.decision ?? 'accepted') as Exclude<BossDecision, 'pending'>;
    const winningSubmissionId = body.winningSubmissionId
      ? String(body.winningSubmissionId)
      : null;
    const editDistanceRatio = Number(body.editDistanceRatio ?? 0);

    const outcome = await ctx.engine.reviewTask({
      taskId,
      winningSubmissionId,
      decision,
      editDistanceRatio,
      mergeGitBranch: body.mergeGitBranch !== false,
    });
    sendJson(res, 200, { ok: true, ...outcome });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/offers/sign') {
    const body = await readBody(req);
    const offer = ctx.engine.signFormalOffer({
      reportId: String(body.reportId),
      grantedExternalWrite: Array.isArray(body.grantedExternalWrite)
        ? body.grantedExternalWrite.map(String)
        : [],
      bossNote: body.bossNote ? String(body.bossNote) : undefined,
      signedBy: 'human-boss',
    });
    sendJson(res, 200, { ok: true, offer });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/workers/demote') {
    const body = await readBody(req);
    const worker = ctx.engine.demoteWorker(
      String(body.roleId),
      String(body.workerId),
      String(body.reason ?? 'Boss manual demotion back to L1 probation supervision'),
    );
    sendJson(res, 200, { ok: true, worker });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/workers/dismiss') {
    const body = await readBody(req);
    const worker = ctx.engine.dismissWorker(
      String(body.roleId),
      String(body.workerId),
      String(body.reason ?? 'Dismissed by Human Boss'),
    );
    sendJson(res, 200, { ok: true, worker });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/workers/promote-l1') {
    const body = await readBody(req);
    const worker = ctx.engine.promoteShadowToIntern(
      String(body.roleId),
      String(body.workerId),
    );
    sendJson(res, 200, { ok: true, worker });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/audit/verify') {
    const integrity = ctx.store.verifyLedgerIntegrity();
    const events = ctx.store.listAuditEvents().reverse();
    sendJson(res, 200, { ok: true, integrity, events });
    return;
  }

  // Static Boss Workbench UI serving
  if (ctx.webDistDir && existsSync(ctx.webDistDir)) {
    const cleanRel = normalize(pathname === '/' ? 'index.html' : pathname.slice(1));
    const candidatePath = join(ctx.webDistDir, cleanRel);
    const fallbackIndex = join(ctx.webDistDir, 'index.html');
    const targetFile =
      candidatePath.startsWith(ctx.webDistDir) &&
      existsSync(candidatePath) &&
      !pathname.endsWith('/')
        ? candidatePath
        : fallbackIndex;

    if (existsSync(targetFile)) {
      const ext = extname(targetFile);
      res.writeHead(200, {
        'content-type': MIME_TYPES[ext] ?? 'application/octet-stream',
      });
      res.end(readFileSync(targetFile));
      return;
    }
  }

  sendJson(res, 404, { ok: false, error: `Route ${pathname} not found` });
}
