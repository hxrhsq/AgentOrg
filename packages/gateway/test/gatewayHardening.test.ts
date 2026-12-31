import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BUGFIX_ROLE_YAML } from '@agentorg/core';
import { AgentOrgDualGateway } from '@agentorg/gateway';
import { parseRoleYaml, type RoleConfig, type WorkerStateRecord } from '@agentorg/protocol';
import { AgentOrgStore } from '@agentorg/store';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function setup(options: { allowSimulatedUsage?: boolean; withSimulatedExecutors?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agentorg-gw-'));
  tempDirs.push(dir);

  const store = new AgentOrgStore(dir);
  const role: RoleConfig = parseRoleYaml(BUGFIX_ROLE_YAML);
  store.upsertRole(role);

  const gateway = new AgentOrgDualGateway({
    store,
    bindHost: '127.0.0.1',
    port: 0,
    allowSimulatedUsage: options.allowSimulatedUsage ?? false,
    ...(options.withSimulatedExecutors
      ? {
          readToolHandler: async (toolName: string, args: Record<string, unknown>) => ({
            simulated: true,
            tool: toolName,
            data: args,
          }),
          writeToolExecutor: async (toolName: string, args: Record<string, unknown>) => ({
            simulated: true,
            executed: false,
            tool: toolName,
            payload: args,
          }),
          toolExecutorsAreSimulated: true,
        }
      : {}),
  });

  return { store, role, gateway };
}

function makeL2Worker(store: AgentOrgStore, role: RoleConfig): WorkerStateRecord {
  return store.updateWorkerState(role.id, 'sonnet-architect', {
    level: 'L2',
    granted_permissions: ['github.create_issue'],
    active_offer_id: 'offer_test',
  });
}

async function postJson(baseUrl: string, path: string, token: string, body: unknown) {
  const resp = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  const json = (await resp.json().catch(() => ({}))) as Record<string, any>;
  return { status: resp.status, json };
}

describe('gateway hardening: metrics can no longer be self-reported', () => {
  it('rejects simulatedUsage over HTTP unless the gateway explicitly allows it', async () => {
    const { store, role, gateway } = setup();
    const worker = store.getWorker(role.id, 'sonnet-architect')!;
    const session = gateway.registerRunSession({
      task_id: 't1',
      submission_id: 's1',
      role,
      worker,
    });
    const { baseUrl } = await gateway.start();

    try {
      const denied = await postJson(baseUrl, '/llm/meter', session.run_token, {
        messages: [],
        simulatedUsage: {
          input_tokens: 10,
          output_tokens: 10,
          content: 'cheap',
          wasted_turn: false,
        },
      });

      expect(denied.status).toBe(403);
      expect(String(denied.json.error?.message ?? '')).toContain('simulatedUsage');
      expect(session.simulated_usage).toBe(false);
      expect(session.model_cost_usd).toBe(0);
    } finally {
      await gateway.stop();
      store.close();
    }
  });

  it('accepts simulatedUsage only when opted in, and marks the session as simulated', async () => {
    const { store, role, gateway } = setup({ allowSimulatedUsage: true });
    const worker = store.getWorker(role.id, 'sonnet-architect')!;
    const session = gateway.registerRunSession({
      task_id: 't1b',
      submission_id: 's1b',
      role,
      worker,
    });
    const { baseUrl } = await gateway.start();

    try {
      const ok = await postJson(baseUrl, '/llm/meter', session.run_token, {
        messages: [],
        simulatedUsage: { input_tokens: 1000, output_tokens: 1000, content: 'x' },
      });

      expect(ok.status).toBe(200);
      expect(ok.json.agentorg_simulated).toBe(true);
      expect(session.simulated_usage).toBe(true);
      expect(session.model_cost_usd).toBeGreaterThan(0);
    } finally {
      await gateway.stop();
      store.close();
    }
  });

  it('no longer exposes the self-reported /telemetry/wasted endpoint', async () => {
    const { store, role, gateway } = setup();
    const worker = store.getWorker(role.id, 'sonnet-architect')!;
    const session = gateway.registerRunSession({
      task_id: 't2',
      submission_id: 's2',
      role,
      worker,
    });
    const { baseUrl } = await gateway.start();

    try {
      const res = await postJson(baseUrl, '/telemetry/wasted', session.run_token, {
        count: 5,
      });
      expect(res.status).toBe(404);
      expect(session.wasted_actions).toBe(0);
    } finally {
      await gateway.stop();
      store.close();
    }
  });

  it('never lets a negative or non-finite count lower the wasted-action counter', () => {
    const { store, role, gateway } = setup();
    const worker = store.getWorker(role.id, 'sonnet-architect')!;
    const session = gateway.registerRunSession({
      task_id: 't3',
      submission_id: 's3',
      role,
      worker,
    });

    gateway.recordWastedAction(session.run_token, 3);
    gateway.recordWastedAction(session.run_token, -10);
    gateway.recordWastedAction(session.run_token, Number.NaN);

    expect(session.wasted_actions).toBe(3);
    store.close();
  });
});

describe('gateway hardening: an unconfigured executor can no longer fake an external write', () => {
  it('fails loudly instead of recording a released action', async () => {
    const { store, role, gateway } = setup();
    const worker = makeL2Worker(store, role);
    const session = gateway.registerRunSession({
      task_id: 't4',
      submission_id: 's4',
      role,
      worker,
    });

    const outcome = await gateway.invokeToolWithGovernance(
      session.run_token,
      'github.create_issue',
      { title: 'should not be faked' },
    );

    expect(outcome.allowed).toBe(false);
    expect(outcome.status_code).toBe(501);
    expect(outcome.mode).toBe('blocked');
    expect(outcome.error ?? '').toContain('No write tool executor configured');

    const actions = store.listOutboxActions({ submission_id: 's4' });
    expect(actions).toHaveLength(1);
    expect(actions[0].status).toBe('blocked');

    const events = store.listAuditEvents();
    expect(events.some((e) => e.event_type === 'TOOL_EXECUTION_FAILED')).toBe(true);
    expect(events.some((e) => e.event_type === 'OUTBOX_ACTION_RELEASED')).toBe(false);
    store.close();
  });

  it('records explicitly simulated executors as simulated in the audit trail', async () => {
    const { store, role, gateway } = setup({ withSimulatedExecutors: true });
    const worker = makeL2Worker(store, role);
    const session = gateway.registerRunSession({
      task_id: 't5',
      submission_id: 's5',
      role,
      worker,
    });

    const outcome = await gateway.invokeToolWithGovernance(
      session.run_token,
      'github.create_issue',
      { title: 'simulated write' },
    );

    expect(outcome.mode).toBe('l2_autonomous_released');
    const released = store
      .listAuditEvents()
      .find((e) => e.event_type === 'OUTBOX_ACTION_RELEASED');
    expect(released).toBeDefined();
    expect((released!.payload as Record<string, unknown>).simulated).toBe(true);
    store.close();
  });

  it('marks a staged action as blocked when its release fails', async () => {
    const { store, role, gateway } = setup();
    const worker = store.getWorker(role.id, 'sonnet-architect')!; // L0 -> staged
    const session = gateway.registerRunSession({
      task_id: 't6',
      submission_id: 's6',
      role,
      worker,
    });

    const staged = await gateway.invokeToolWithGovernance(
      session.run_token,
      'slack.post_message',
      { channel: '#eng', text: 'hello' },
    );
    expect(staged.mode).toBe('staged_outbox');

    const result = await gateway.resolveTaskOutbox('t6', 's6');
    expect(result.released).toHaveLength(0);
    expect(result.failed).toHaveLength(1);
    expect(store.listOutboxActions({ submission_id: 's6' })[0].status).toBe('blocked');
    store.close();
  });
});
