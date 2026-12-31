import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeShowcaseWorkspace } from '@agentorg/core';
import { inspectPlatformSandboxSupport } from '@agentorg/sandbox';
import { createConfiguredEngine, startGovernanceServer } from '@agentorg/server';
import { AgentOrgStore } from '@agentorg/store';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_WEB_DIST = resolve(__dirname, '../../web/dist');

function parseFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx !== -1 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return undefined;
}

async function runDemo(targetDir?: string): Promise<void> {
  const workspaceDir = targetDir
    ? resolve(targetDir)
    : mkdtempSync(join(tmpdir(), 'agentorg-bugfix-demo-'));

  const cap = inspectPlatformSandboxSupport();
  console.log('======================================================================');
  console.log('  AgentOrg v0.1 — AI Employee Role Design & Governance Demo');
  console.log('======================================================================');
  console.log(`Workspace : ${workspaceDir}`);
  console.log(`Sandbox   : ${cap.tier} — ${cap.summary}`);
  console.log(
    'Metrics   : SCRIPTED REPLAY — both candidates run pre-written container scripts and\n' +
      '            self-report their token usage; external writes use simulated executors.\n' +
      '            These numbers demonstrate the governance flow, not measured model quality.\n',
  );

  const { store, gateway, engine } = createConfiguredEngine(workspaceDir, {
    allowSimulatedUsage: true,
  });
  await gateway.start();

  try {
    initializeShowcaseWorkspace(workspaceDir, engine);

    console.log('[1/4] Dispatching real Bugfix task to competing employees in isolated Docker containers...');
    const race = await engine.dispatchTaskRace({
      roleId: 'bugfix-engineer',
      title: 'BUG-142: Discounted Invoice Tax Overcharge & Half-Up Rounding',
      prompt:
        'Fix calculateInvoiceTotal in src/pricing.mjs so discountPercent is applied BEFORE taxPercent and half-up Math.round passes node --test.',
    });

    console.log('\n--- Candidate Comparison (Same Real Bug, Isolated Docker + Git Worktree) ---');
    for (const sub of race.submissions) {
      const outbox = store.listOutboxActions({ submission_id: sub.submission_id });
      console.log(
        `  • ${sub.worker_id.padEnd(18)} | Level: ${sub.worker_level.padEnd(4)} | Cost: $${sub.model_cost_usd.toFixed(2)} | Tests: ${sub.test_passed ? 'PASS' : 'FAIL'} | Turns: ${sub.turns_used} | Wasted Actions: ${sub.wasted_actions} | Outbox Staged: ${outbox.length}`,
      );
    }
    console.log(`\n  Verdict: ${race.comparison.headline}\n`);

    const winnerId = race.comparison.recommendedSubmissionId!;
    console.log('[2/4] Boss adopts winning $0.03 candidate (merging Git Worktree & releasing Outbox)...');
    const review = await engine.reviewTask({
      taskId: race.task.task_id,
      winningSubmissionId: winnerId,
      decision: 'accepted',
      mergeGitBranch: true,
    });

    const winnerWorker = store.getWorker('bugfix-engineer', 'deepseek-fixer')!;
    console.log(
      `  • Worker status after 8/8 qualified probation tasks: "${winnerWorker.level}" (NEVER auto-promoted to L2!)`,
    );
    console.log(
      `  • Generated《试用期转正评估报告》: ${review.generatedReports[0]?.report_id}`,
    );

    const report = review.generatedReports[0];
    if (report) {
      console.log('\n[3/4] Boss signs Scoped Formal Offer (cropping L2 permissions to github.create_issue only)...');
      const offer = engine.signFormalOffer({
        reportId: report.report_id,
        grantedExternalWrite: ['github.create_issue'], // Cropping out slack.post_message!
        bossNote:
          'Approved formal onboarding after 8/8 clean bugfixes at $0.030 EffectiveCost. Granted github.create_issue; slack.post_message kept under approval.',
      });

      const promotedWorker = store.getWorker('bugfix-engineer', 'deepseek-fixer')!;
      console.log(`  • Formal Offer Signed : ${offer.offer_id}`);
      console.log(`  • New Employee Level  : ${promotedWorker.level}`);
      console.log(
        `  • Granted L2 Writes   : [${promotedWorker.granted_permissions.join(', ')}] (slack.post_message cropped out)`,
      );
      console.log(
        `  • Locked Approvals    : [${offer.locked_approval_required.join(', ')}]`,
      );
      console.log(`  • Audit SHA-256 Anchor: ${offer.audit_event_hash}`);
    }

    console.log('\n[4/4] Verifying Immutable SHA-256 Audit Ledger (SQLite + .agentorg/audit.jsonl)...');
    const integrity = store.verifyLedgerIntegrity();
    console.log(
      `  • Valid: ${integrity.valid} | Checked Events: ${integrity.checkedCount} | audit.jsonl Matched: ${integrity.jsonlMatched}`,
    );
    console.log('======================================================================\n');
  } finally {
    await gateway.stop();
    store.close();
  }
}

async function runUp(args: string[]): Promise<void> {
  const port = Number(parseFlag(args, '--port') ?? process.env.PORT ?? 4310);
  const host = parseFlag(args, '--host') ?? process.env.AGENTORG_HOST ?? '127.0.0.1';
  const bossToken = parseFlag(args, '--token') ?? process.env.AGENTORG_BOSS_TOKEN;
  const workspaceDir = resolve(
    parseFlag(args, '--dir') ?? join(process.cwd(), '.demo-company'),
  );

  const running = await startGovernanceServer({
    workspaceDir,
    port,
    host,
    bossToken,
    webDistDir: DEFAULT_WEB_DIST,
    seedShowcase: true,
    runInitialBugfixRace: true,
    // The built-in demo runs scripted candidates that self-report token usage.
    allowSimulatedUsage: true,
  });

  console.log('======================================================================');
  console.log('  AgentOrg Boss Workbench & Dual Security Gateway Running');
  console.log('======================================================================');
  console.log(`  Workbench URL : ${running.url}`);
  console.log(`  Boss Token    : ${running.bossToken}`);
  console.log(`  Bind Host     : ${host}`);
  console.log(`  Workspace Dir : ${workspaceDir}`);
  console.log(`  Gateway Port  : ${running.gateway.getPort()} (Internal Docker Bridge Locked)`);
  console.log('  Metrics       : scripted replay (self-reported) — demo only');
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
    console.log(
      '  WARNING       : bound to a non-loopback address; anyone who can reach this port\n' +
        '                  still needs the boss token, but prefer 127.0.0.1.',
    );
  }
  console.log('======================================================================');
}

function runAuditVerify(args: string[]): void {
  const workspaceDir = resolve(
    parseFlag(args, '--dir') ?? join(process.cwd(), '.demo-company'),
  );
  const store = new AgentOrgStore(workspaceDir);
  try {
    const res = store.verifyLedgerIntegrity();
    console.log(JSON.stringify(res, null, 2));
    if (!res.valid) {
      process.exitCode = 1;
    }
  } finally {
    store.close();
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0] ?? 'help';

  if (cmd === 'demo') {
    await runDemo(parseFlag(args, '--dir'));
    return;
  }
  if (cmd === 'up') {
    await runUp(args);
    return;
  }
  if (cmd === 'audit') {
    runAuditVerify(args);
    return;
  }

  console.log(`AgentOrg CLI v0.1.0 — Treat AI Agents Like Employees

Usage:
  agentorg demo [--dir <workspace>]        Run the scripted Docker-isolated Bugfix Engineer race & Formal Offer flow
  agentorg up [--port 4310] [--dir <dir>] [--host 127.0.0.1] [--token <boss-token>]
                                           Launch Boss Governance Workbench UI & Dual Security Gateway
  agentorg audit [--dir <workspace>]       Verify SHA-256 immutable audit ledger integrity

Notes:
  • The built-in demo replays scripted candidates that self-report token usage and use
    simulated tool executors; its numbers are not measured model performance.
  • The workbench API requires the boss token printed by "agentorg up" (or AGENTORG_BOSS_TOKEN).
`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
