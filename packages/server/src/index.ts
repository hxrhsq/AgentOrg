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
import { AgentOrgDualGateway } from '@agentorg/gateway';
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
  host?: string;
  webDistDir?: string;
  seedShowcase?: boolean;
  runInitialBugfixRace?: boolean;
}

export interface RunningGovernanceServer {
  port: number;
  url: string;
  store: AgentOrgStore;
  gateway: AgentOrgDualGateway;
  engine: AgentOrgGovernanceEngine;
  close: () => Promise<void>;
}

export function createConfiguredEngine(workspaceDir: string): {
  store: AgentOrgStore;
  gateway: AgentOrgDualGateway;
  engine: AgentOrgGovernanceEngine;
} {
  const store = new AgentOrgStore(workspaceDir);
  const gateway = new AgentOrgDualGateway({ store, bindHost: '0.0.0.0', port: 0 });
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
  const { store, gateway, engine } = createConfiguredEngine(options.workspaceDir);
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

  const host = options.host ?? '0.0.0.0';
  const requestedPort = options.port ?? 4310;

  const server: Server = createServer((req, res) => {
    handleRequest(req, res, {
      store,
      gateway,
      engine,
      webDistDir: options.webDistDir,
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
    url: `http://localhost:${actualPort}`,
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
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    'access-control-allow-headers': 'Content-Type,Authorization',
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

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: {
    store: AgentOrgStore;
    gateway: AgentOrgDualGateway;
    engine: AgentOrgGovernanceEngine;
    webDistDir?: string;
  },
): Promise<void> {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET,POST,OPTIONS',
      'access-control-allow-headers': 'Content-Type,Authorization',
    });
    res.end();
    return;
  }

  const parsedUrl = new URL(req.url ?? '/', 'http://localhost');
  const pathname = parsedUrl.pathname;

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
