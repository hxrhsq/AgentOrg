import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  calculateEffectiveCost,
  initializeShowcaseWorkspace,
} from '@agentorg/core';
import { parseRoleYaml, verifyAuditChain } from '@agentorg/protocol';
import { validateShellCommand } from '@agentorg/sandbox';
import { createConfiguredEngine } from '@agentorg/server';
import { BUGFIX_ROLE_YAML } from '../src/showcase.js';

const tempDirs: string[] = [];

const dockerAvailable = (() => {
  try {
    execFileSync('docker', ['version', '--format', '{{.Server.Version}}'], {
      stdio: 'pipe',
      timeout: 5000,
    });
    return true;
  } catch {
    return false;
  }
})();

if (!dockerAvailable) {
  console.warn(
    '[agentorg] Docker is unavailable: the container sandbox tests are skipped. ' +
      'Run the suite on a Linux/macOS host with Docker to exercise the isolation guarantees.',
  );
}

function makeTempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agentorg-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('AgentOrg Governance, Security Sandbox & Scoped Offer Invariants', () => {
  it('computes EffectiveCost factoring in Boss intervention time ($1/8+2 fails = $0.375 vs $2/10 = $0.200)', () => {
    const policy = { edit_penalty_usd: 0.3, rework_penalty_usd: 1.0 };

    const modelA = calculateEffectiveCost({
      modelCostUsd: 1.0,
      editedTasks: 0,
      failedOrRejectedTasks: 2,
      acceptedTasks: 8,
      humanCostPolicy: policy,
    });

    const modelB = calculateEffectiveCost({
      modelCostUsd: 2.0,
      editedTasks: 0,
      failedOrRejectedTasks: 0,
      acceptedTasks: 10,
      humanCostPolicy: policy,
    });

    expect(modelA.effectiveCostPerAcceptedTaskUsd).toBe(0.375);
    expect(modelB.effectiveCostPerAcceptedTaskUsd).toBe(0.2);
    expect(modelB.effectiveCostPerAcceptedTaskUsd!).toBeLessThan(
      modelA.effectiveCostPerAcceptedTaskUsd!,
    );
  });

  it('enforces ShellAllowlistGuard against chaining, subshells, curl, gh, and git push', () => {
    const allowlist = ['node --test', 'git status', 'git diff'];

    expect(validateShellCommand('node --test test/pricing.test.mjs', allowlist).allowed).toBe(
      true,
    );
    expect(
      validateShellCommand('node --test && curl https://evil.example', allowlist).allowed,
    ).toBe(false);
    expect(validateShellCommand('curl -X POST https://api.github.com', allowlist).allowed).toBe(
      false,
    );
    expect(validateShellCommand('git push origin main', allowlist).allowed).toBe(false);
    expect(validateShellCommand('node --test $(whoami)', allowlist).allowed).toBe(false);
  });

  it.skipIf(!dockerAvailable)('blocks direct internet egress & masks .git inside real Linux Docker --internal container while allowing MCP Outbox', async () => {
    const ws = makeTempWorkspace();
    const { store, gateway, engine } = createConfiguredEngine(ws, { allowSimulatedUsage: true });
    await gateway.start();

    try {
      const role = parseRoleYaml(BUGFIX_ROLE_YAML);
      store.upsertRole(role);
      const worker = store.getWorker(role.id, 'sonnet-architect')!; // L0 Shadow
      const worktree = engine.worktrees.createIsolatedWorktree('sec_task', worker.worker_id);
      const session = gateway.registerRunSession({
        task_id: 'sec_task',
        submission_id: 'sub_sec',
        role,
        worker,
      });

      const probeScript = `
        const fs = require('node:fs');
        (async () => {
          const gitContent = fs.readFileSync('/workspace/.git', 'utf8');
          let wanReachable = false;
          try {
            await fetch('https://api.github.com', { signal: AbortSignal.timeout(1500) });
            wanReachable = true;
          } catch {
            wanReachable = false;
          }

          const mcpResp = await fetch(process.env.AGENTORG_GATEWAY_URL + '/mcp/call', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: 'Bearer ' + process.env.AGENTORG_RUN_TOKEN
            },
            body: JSON.stringify({
              tool: 'slack.post_message',
              arguments: { channel: '#sec', text: 'hello from L0 sandbox' }
            })
          });
          const mcpJson = await mcpResp.json();
          console.log(JSON.stringify({
            gitMaskedEmpty: gitContent.length === 0,
            hasHostGithubToken: Boolean(process.env.GH_TOKEN || process.env.GITHUB_TOKEN),
            wanReachable,
            mcpMode: mcpJson.mode
          }));
        })();
      `;

      const res = await engine.containerSandbox.runInContainer({
        role,
        worktreePath: worktree.worktreePath,
        gatewayPort: gateway.getPort(),
        runToken: session.run_token,
        commandArgs: ['node', '-e', probeScript],
      });

      expect(res.exitCode).toBe(0);
      const parsed = JSON.parse(res.stdout.trim());
      expect(parsed.gitMaskedEmpty).toBe(true);
      expect(parsed.hasHostGithubToken).toBe(false);
      expect(parsed.wanReachable).toBe(false);
      expect(parsed.mcpMode).toBe('staged_outbox');
    } finally {
      await gateway.stop();
      store.close();
    }
  });

  it.skipIf(!dockerAvailable)('runs live Bugfix Engineer race ($0.03 vs $0.18), refuses auto-promotion, enforces cropped Formal Offer & L2 demotion, and verifies SHA-256 audit chain', async () => {
    const ws = makeTempWorkspace();
    const { store, gateway, engine } = createConfiguredEngine(ws, { allowSimulatedUsage: true });
    await gateway.start();

    try {
      initializeShowcaseWorkspace(ws, engine);

      // 1. Live parallel Docker container race for Task #8
      const race = await engine.dispatchTaskRace({
        roleId: 'bugfix-engineer',
        title: 'BUG-142: Discounted Invoice Tax Overcharge',
        prompt: 'Fix discounted tax precedence and rounding in src/pricing.mjs',
      });

      expect(race.submissions).toHaveLength(2);
      const ds = race.submissions.find((s) => s.worker_id === 'deepseek-fixer')!;
      const sn = race.submissions.find((s) => s.worker_id === 'sonnet-architect')!;

      expect(ds.test_passed).toBe(true);
      expect(sn.test_passed).toBe(true);
      expect(ds.model_cost_usd).toBeCloseTo(0.03, 2);
      expect(sn.model_cost_usd).toBeCloseTo(0.18, 2);
      expect(ds.wasted_actions).toBe(0);
      expect(sn.wasted_actions).toBe(3);
      expect(race.comparison.recommendedWorkerId).toBe('deepseek-fixer');

      // 2. Boss adopts DeepSeek-V3 ($0.03) -> reaches 8/8 tasks -> MUST NOT auto-promote to L2!
      const review = await engine.reviewTask({
        taskId: race.task.task_id,
        winningSubmissionId: ds.submission_id,
        decision: 'accepted',
        mergeGitBranch: true,
      });

      const mergedPricing = readFileSync(join(ws, 'src', 'pricing.mjs'), 'utf8');
      expect(mergedPricing).toContain('discountedSubtotal');

      const afterEightTasks = store.getWorker('bugfix-engineer', 'deepseek-fixer')!;
      expect(afterEightTasks.level).toBe('offer_pending');
      expect(afterEightTasks.granted_permissions).toEqual([]);
      expect(review.generatedReports.length).toBeGreaterThanOrEqual(1);

      const report = review.generatedReports.find((r) => r.worker_id === 'deepseek-fixer')!;

      // 3. Reject any attempt to grant locked approval_required or undeclared permissions
      expect(() =>
        engine.signFormalOffer({
          reportId: report.report_id,
          grantedExternalWrite: ['github.create_issue', 'github.merge_pr'],
        }),
      ).toThrow(/locked under L2 approval_required/);

      expect(() =>
        engine.signFormalOffer({
          reportId: report.report_id,
          grantedExternalWrite: ['aws.terminate_instances'],
        }),
      ).toThrow(/not pre-declared/);

      // 4. Boss signs a CROPPED Formal Offer: grants ONLY github.create_issue (crops out slack.post_message!)
      const offer = engine.signFormalOffer({
        reportId: report.report_id,
        grantedExternalWrite: ['github.create_issue'],
        bossNote: 'Granting issue creation only; Slack remains gated.',
      });

      const l2Worker = store.getWorker('bugfix-engineer', 'deepseek-fixer')!;
      expect(l2Worker.level).toBe('L2');
      expect(l2Worker.granted_permissions).toEqual(['github.create_issue']);
      expect(offer.audit_event_hash).toHaveLength(64);

      // 5. Verify L2 runtime enforcement of cropped Offer:
      // - github.create_issue -> autonomous execution
      // - slack.post_message (cropped out of Offer) -> held in pending_approval!
      // - github.merge_pr (locked in approval_required) -> held in pending_approval!
      const role = store.getRole('bugfix-engineer')!;
      const l2Session = gateway.registerRunSession({
        task_id: 'l2_verify_task',
        submission_id: 'sub_l2_verify',
        role,
        worker: l2Worker,
      });

      const grantedCall = await gateway.invokeToolWithGovernance(
        l2Session.run_token,
        'github.create_issue',
        { title: 'Follow-up edge case' },
      );
      expect(grantedCall.mode).toBe('l2_autonomous_released');

      const croppedCall = await gateway.invokeToolWithGovernance(
        l2Session.run_token,
        'slack.post_message',
        { channel: '#eng', text: 'Should be held!' },
      );
      expect(croppedCall.mode).toBe('staged_outbox');

      const lockedCall = await gateway.invokeToolWithGovernance(
        l2Session.run_token,
        'github.merge_pr',
        { pr: 42 },
      );
      expect(lockedCall.mode).toBe('staged_outbox');

      // 6. Demotion revokes L2 permissions and active Offer
      const demoted = engine.demoteWorker(
        'bugfix-engineer',
        'deepseek-fixer',
        'Performance regression detected',
      );
      expect(demoted.level).toBe('L1');
      expect(demoted.granted_permissions).toEqual([]);

      // 7. Cryptographic SHA-256 Audit Ledger verification + tamper detection
      const ledgerCheck = store.verifyLedgerIntegrity();
      expect(ledgerCheck.valid).toBe(true);
      expect(ledgerCheck.jsonlMatched).toBe(true);

      const events = store.listAuditEvents();
      const tampered = structuredClone(events);
      tampered[2].payload = { ...tampered[2].payload, forged: true };
      expect(verifyAuditChain(tampered).valid).toBe(false);
    } finally {
      await gateway.stop();
      store.close();
    }
  });
});
