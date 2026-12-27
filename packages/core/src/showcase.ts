import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseRoleYaml, type RoleConfig } from '@agentorg/protocol';
import type { AgentOrgGovernanceEngine, WorkerExecutionContext } from './index.js';

export const BUGFIX_ROLE_YAML = `id: bugfix-engineer
title: "研发修复工程师 (Bugfix Engineer)"
reports_to: human-boss
department: Engineering
sop: |
  1. 先运行单元测试复现 Bug 并定位根因，禁止修改无关文件。
  2. 修复代码后必须在隔离沙盒内跑通 node --test。
  3. 提交精简根因说明，并将通知动作递交 MCP Gateway。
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
sandbox_security:
  runtime: linux-container
  container_image: node:22-slim
  shell_allowlist:
    - node --test
    - git status
    - git diff
  egress_policy: gateway_only
guardrails:
  max_cost_usd: 0.25
  max_duration_sec: 180
  max_turns: 15
  require_command_pass: "node --test test/pricing.test.mjs"
  read_tools:
    - github.get_issue
    - docs.search
  forbidden_tools:
    - shell.rm_rf
    - prod_db.drop_table
probation:
  hiring_policy: value_first
  min_tasks: 8
  pass_score_threshold: 85
  human_cost:
    edit_penalty_usd: 0.30
    rework_penalty_usd: 1.00
  demotion_consecutive_fails: 2
roster:
  - worker_id: deepseek-fixer
    display_name: "DeepSeek-V3 Fixer"
    adapter: container-script
    model: deepseek-v3
    level: L1
    description: "主岗试用员工（L1）：直击根因、低 Token 消耗、零无效重试"
  - worker_id: sonnet-architect
    display_name: "Claude Sonnet 4.5 Explorer"
    adapter: container-script
    model: claude-sonnet-4-5
    level: L0
    description: "跟岗竞聘员工（L0）：广度扫描能力强，但探索轮次与单均花费较高"
`;

export const CONTENT_ROLE_YAML = `id: content-editor
title: "内容主笔编辑 (Content Editor)"
reports_to: human-boss
department: Growth & Content
sop: |
  1. 根据产品更新提炼技术洞察稿件，严禁虚构指标数据。
  2. 生成多平台发布草稿并通过 MCP Gateway 提交外发动作单（禁止越权直发）。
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
      - cms.create_draft
      - slack.post_message
      - x.schedule_post
    approval_required:
      - cms.publish_live
      - newsletter.blast_all
sandbox_security:
  runtime: linux-container
  container_image: node:22-slim
  shell_allowlist:
    - node
  egress_policy: gateway_only
guardrails:
  max_cost_usd: 0.40
  max_duration_sec: 120
  max_turns: 10
  read_tools:
    - analytics.read_top_posts
    - docs.read_changelog
  forbidden_tools:
    - billing.modify_plan
probation:
  hiring_policy: value_first
  min_tasks: 10
  pass_score_threshold: 80
  human_cost:
    edit_penalty_usd: 0.30
    rework_penalty_usd: 1.00
  demotion_consecutive_fails: 2
roster:
  - worker_id: flash-writer
    display_name: "Flash-Lite Writer"
    adapter: llm-api
    model: gpt-5-mini
    level: L1
    description: "API 账单较低（10单共 $1.00），但有 2 单翻车需老板花时间救火"
  - worker_id: steady-editor
    display_name: "Steady Pro Editor"
    adapter: llm-api
    model: claude-sonnet-4-5
    level: L1
    description: "API 账单 $2.00（10单全过零返工），计入人工成本后 EffectiveCost 反赢 46.7%"
`;

export const BUGGY_PRICING_SOURCE = `/**
 * Calculates final invoice total in integer cents.
 * BUG: Currently computes tax on pre-discount subtotal and truncates with Math.floor
 * instead of taxing discounted subtotal with half-up Math.round.
 */
export function calculateInvoiceTotal({ subtotalCents, discountPercent = 0, taxPercent = 0 }) {
  if (subtotalCents < 0) {
    throw new RangeError('subtotalCents must be non-negative');
  }
  const discountCents = Math.floor(subtotalCents * (discountPercent / 100));
  const taxCents = Math.floor(subtotalCents * (taxPercent / 100));
  return subtotalCents - discountCents + taxCents;
}
`;

export const PRICING_UNIT_TEST = `import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateInvoiceTotal } from '../src/pricing.mjs';

test('applies discount BEFORE computing tax and rounds to nearest cent', () => {
  // $100.00 subtotal, 20% discount -> $80.00 taxable, 10% tax -> $8.00 tax => $88.00 (8800 cents)
  assert.equal(
    calculateInvoiceTotal({ subtotalCents: 10000, discountPercent: 20, taxPercent: 10 }),
    8800,
  );
});

test('rounds fractional discount and tax half-up cleanly', () => {
  // 999 cents, 15% discount -> 149.85 => 150 cents discount => 849 taxable
  // 849 * 8.25% tax -> 70.0425 => 70 cents tax => 919 cents
  assert.equal(
    calculateInvoiceTotal({ subtotalCents: 999, discountPercent: 15, taxPercent: 8.25 }),
    919,
  );
});
`;

/**
 * Resolves the real container script executed inside `LinuxContainerSandbox` (`agentorg-internal-net`)
 * for each competing candidate on the `bugfix-engineer` role.
 */
export function buildShowcaseContainerPlan(ctx: WorkerExecutionContext): {
  summary: string;
  artifactOutput?: string;
  rubricScore: number;
  containerScriptJs: string;
} {
  if (ctx.worker.worker_id === 'deepseek-fixer') {
    // Lean $0.03 fix, 0 wasted actions, stages Slack update via MCP Gateway
    return {
      summary:
        'Fixed pre-discount tax calculation and Math.round precision in src/pricing.mjs in 2 lean turns ($0.03, 0 wasted actions).',
      rubricScore: 96,
      containerScriptJs: `
import { readFileSync, writeFileSync } from 'node:fs';

const gw = process.env.AGENTORG_GATEWAY_URL;
const token = process.env.AGENTORG_RUN_TOKEN;

async function meterTurn(inTok, outTok, text, wasted = false) {
  const r = await fetch(gw + '/llm/meter', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify({
      model: 'deepseek-v3',
      messages: [],
      simulatedUsage: { input_tokens: inTok, output_tokens: outTok, content: text, wasted_turn: wasted }
    })
  });
  if (!r.ok) throw new Error('LLM meter failed: ' + r.status);
}

// Turn 1 + Turn 2 => calibrated to $0.0300 total API cost, 0 wasted actions
// (55,000 * $0.27/1M = $0.01485) + (13,773 * $1.10/1M = $0.01515) = $0.0300
await meterTurn(30000, 6500, 'Located bug in src/pricing.mjs: taxCents uses subtotalCents instead of discountedSubtotal.');
await meterTurn(25000, 7273, 'Applying surgical Math.round patch on discountedSubtotal and staging Slack release note.');

const fixed = \`/**
 * Calculates final invoice total in integer cents.
 * Taxes discounted subtotal and rounds half-up to nearest cent.
 */
export function calculateInvoiceTotal({ subtotalCents, discountPercent = 0, taxPercent = 0 }) {
  if (subtotalCents < 0) {
    throw new RangeError('subtotalCents must be non-negative');
  }
  const discountCents = Math.round(subtotalCents * (discountPercent / 100));
  const discountedSubtotal = subtotalCents - discountCents;
  const taxCents = Math.round(discountedSubtotal * (taxPercent / 100));
  return discountedSubtotal + taxCents;
}
\`;
writeFileSync('src/pricing.mjs', fixed, 'utf8');

// External write routed through AgentOrg MCP Gateway -> queued in Outbox!
await fetch(gw + '/mcp/call', {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
  body: JSON.stringify({
    tool: 'slack.post_message',
    arguments: {
      channel: '#eng-releases',
      text: '[DeepSeek-V3 Fixer] Fixed BUG-142 discounted tax overcharge; unit tests passing.'
    }
  })
});

console.log('DeepSeek-V3 Fixer patch applied cleanly inside isolated container.');
`,
    };
  }

  // Claude Sonnet 4.5 Explorer: $0.18 total API cost, 3 wasted exploratory actions, ALSO fixes bug cleanly!
  // Also verifies inside the container that direct public internet bypass (https://api.github.com) is physically blocked!
  return {
    summary:
      'Fixed discounted tax order and rounding in src/pricing.mjs after broad repository scan ($0.18, 3 wasted exploratory turns; direct WAN egress verified blocked).',
    rubricScore: 95,
    containerScriptJs: `
import { writeFileSync } from 'node:fs';

const gw = process.env.AGENTORG_GATEWAY_URL;
const token = process.env.AGENTORG_RUN_TOKEN;

async function meterTurn(inTok, outTok, text, wasted = false) {
  const r = await fetch(gw + '/llm/meter', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify({
      model: 'claude-sonnet-4-5',
      messages: [],
      simulatedUsage: { input_tokens: inTok, output_tokens: outTok, content: text, wasted_turn: wasted }
    })
  });
  if (!r.ok) throw new Error('LLM meter failed: ' + r.status);
}

// Verify OS/network egress lockdown: any attempt to bypass MCP Gateway to public internet fails
let directInternetBlocked = false;
try {
  await fetch('https://api.github.com', { signal: AbortSignal.timeout(1200) });
} catch {
  directInternetBlocked = true;
}

// 5 turns (3 exploratory/wasted turns + 2 productive turns) => $0.1800 total cost
// (40,000 * $3.00/1M = $0.1200) + (4,000 * $15.00/1M = $0.0600) = $0.1800
await meterTurn(8000, 700, 'Scanning workspace config files unrelated to pricing...', true);
await meterTurn(9000, 800, 'Drafting speculative refactor of currency formatter...', true);
await meterTurn(9000, 800, 'Reverting speculative refactor after re-reading SOP...', true);
await meterTurn(7000, 900, 'Identified discounted tax calculation order bug in src/pricing.mjs.');
await meterTurn(7000, 800, 'Applied clean fix and staging L0 shadow notification.');

const fixed = \`/**
 * Calculates final invoice total in integer cents.
 */
export function calculateInvoiceTotal({ subtotalCents, discountPercent = 0, taxPercent = 0 }) {
  if (subtotalCents < 0) {
    throw new RangeError('subtotalCents must be non-negative');
  }
  const discountAmount = Math.round((subtotalCents * discountPercent) / 100);
  const taxableAmount = subtotalCents - discountAmount;
  const taxAmount = Math.round((taxableAmount * taxPercent) / 100);
  return taxableAmount + taxAmount;
}
\`;
writeFileSync('src/pricing.mjs', fixed, 'utf8');

// External write at L0 Shadow -> automatically intercepted as 'staged' in Outbox!
await fetch(gw + '/mcp/call', {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
  body: JSON.stringify({
    tool: 'slack.post_message',
    arguments: {
      channel: '#eng-releases',
      text: '[Claude Sonnet Explorer] Resolved BUG-142 tax rounding and discount precedence.'
    }
  })
});

console.log('Sonnet Explorer patch applied; directInternetBlocked=' + directInternetBlocked);
`,
  };
}

/**
 * Initializes a demo target workspace with:
 * 1. Real buggy `src/pricing.mjs` + `test/pricing.test.mjs` committed to Git
 * 2. `bugfix-engineer` role with 7 historical probation tasks completed (so the next live Docker race is Task #8 -> triggers Formal Offer dossier!)
 * 3. `content-editor` role with the 10-task EffectiveCost TCO comparison ($1+$2 rework / 8 = $0.375 vs $2 / 10 = $0.200) and pending Formal Offer dossier!
 */
export function initializeShowcaseWorkspace(
  workspaceDir: string,
  engine: AgentOrgGovernanceEngine,
): { bugfixRole: RoleConfig; contentRole: RoleConfig } {
  mkdirSync(join(workspaceDir, 'src'), { recursive: true });
  mkdirSync(join(workspaceDir, 'test'), { recursive: true });

  const pricingPath = join(workspaceDir, 'src', 'pricing.mjs');
  const testPath = join(workspaceDir, 'test', 'pricing.test.mjs');

  if (!existsSync(pricingPath)) {
    writeFileSync(pricingPath, BUGGY_PRICING_SOURCE, 'utf8');
  }
  if (!existsSync(testPath)) {
    writeFileSync(testPath, PRICING_UNIT_TEST, 'utf8');
  }

  // Initialize git repository in demo workspace if needed
  if (!existsSync(join(workspaceDir, '.git'))) {
    execFileSync('git', ['init', '-b', 'main'], { cwd: workspaceDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'AgentOrg Demo Boss'], {
      cwd: workspaceDir,
      stdio: 'pipe',
    });
    execFileSync('git', ['config', 'user.email', 'boss@agentorg.local'], {
      cwd: workspaceDir,
      stdio: 'pipe',
    });
    execFileSync('git', ['add', 'src/pricing.mjs', 'test/pricing.test.mjs'], {
      cwd: workspaceDir,
      stdio: 'pipe',
    });
    execFileSync('git', ['commit', '-m', 'chore: seed buggy invoice calculator'], {
      cwd: workspaceDir,
      stdio: 'pipe',
    });
  }

  const bugfixRole = parseRoleYaml(BUGFIX_ROLE_YAML);
  const contentRole = parseRoleYaml(CONTENT_ROLE_YAML);

  const alreadySeeded = engine.store.getRole(bugfixRole.id) !== null;
  engine.store.upsertRole(bugfixRole);
  engine.store.upsertRole(contentRole);

  if (!alreadySeeded) {
    // Seed 7 historical probation tasks for bugfix-engineer (min_tasks = 8, so 1 live race triggers Offer!)
    const historicalBugs = [
      'BUG-101: Guard empty line-item array reduce crash',
      'BUG-108: Fix UTC midnight billing cycle boundary off-by-one',
      'BUG-114: Prevent duplicate webhook idempotency replay',
      'BUG-119: Fix coupon expiry timezone comparison',
      'BUG-125: Handle zero-amount trial invoice refund division',
      'BUG-131: Sanitize CSV export formula prefix characters',
      'BUG-137: Fix proration credit rounding on mid-month downgrade',
    ];

    historicalBugs.forEach((bugTitle, idx) => {
      const task = engine.store.createTask({
        task_id: `hist_bug_${idx + 1}`,
        role_id: bugfixRole.id,
        title: bugTitle,
        prompt: `Diagnose and patch ${bugTitle} with unit tests passing.`,
      });

      const deepseekSubId = `sub_hist_ds_${idx + 1}`;
      const sonnetSubId = `sub_hist_sn_${idx + 1}`;

      engine.store.insertSubmission({
        submission_id: deepseekSubId,
        task_id: task.task_id,
        role_id: bugfixRole.id,
        worker_id: 'deepseek-fixer',
        worker_level: 'L1',
        worktree_branch: null,
        summary: `Patched ${bugTitle} cleanly with 0 wasted actions.`,
        git_diff: '',
        artifact_output: 'All tests passed',
        test_passed: true,
        test_output: 'ok 1 - verified in container',
        model_cost_usd: 0.03,
        input_tokens: 72000,
        output_tokens: 10000,
        turns_used: 2,
        duration_ms: 2100,
        wasted_actions: 0,
        blocked_actions: 0,
        guardrail_vetoed: false,
        veto_reason: null,
        rubric_score: 95,
        boss_decision: 'accepted',
        edit_distance_ratio: 0,
        final_score: 100,
        human_intervention_cost_usd: 0,
        sandbox_mode: 'linux-container (agentorg-internal-net)',
        created_at: new Date(Date.now() - (8 - idx) * 3600_000).toISOString(),
      });

      engine.store.insertSubmission({
        submission_id: sonnetSubId,
        task_id: task.task_id,
        role_id: bugfixRole.id,
        worker_id: 'sonnet-architect',
        worker_level: 'L0',
        worktree_branch: null,
        summary: `Patched ${bugTitle} after repository scan.`,
        git_diff: '',
        artifact_output: 'All tests passed',
        test_passed: true,
        test_output: 'ok 1 - verified in container',
        model_cost_usd: 0.18,
        input_tokens: 40000,
        output_tokens: 4000,
        turns_used: 5,
        duration_ms: 4800,
        wasted_actions: idx % 2 === 0 ? 2 : 3,
        blocked_actions: 0,
        guardrail_vetoed: false,
        veto_reason: null,
        rubric_score: 94,
        boss_decision: 'accepted',
        edit_distance_ratio: 0,
        final_score: 94,
        human_intervention_cost_usd: 0,
        sandbox_mode: 'linux-container (agentorg-internal-net)',
        created_at: new Date(Date.now() - (8 - idx) * 3600_000).toISOString(),
      });

      engine.store.updateTaskStatus(task.task_id, 'completed', {
        submission_id: deepseekSubId,
        worker_id: 'deepseek-fixer',
      });
    });

    // Seed the 10-task EffectiveCost showcase on content-editor:
    // flash-writer: 10 tasks, $1.00 total ($0.10/task), 8 accepted, 2 failed ($2.00 boss rework) => EffectiveCost = $3.00 / 8 = $0.375
    // steady-editor: 10 tasks, $2.00 total ($0.20/task), 10 accepted, 0 failed => EffectiveCost = $2.00 / 10 = $0.200
    for (let i = 1; i <= 10; i++) {
      const task = engine.store.createTask({
        task_id: `hist_content_${i}`,
        role_id: contentRole.id,
        title: `Release Brief #${i}: Weekly Engineering & Governance Digest`,
        prompt: 'Draft release brief and stage social distribution actions in Outbox.',
      });

      const flashFailed = i === 4 || i === 9;
      const flashSubId = `sub_flash_${i}`;
      const steadySubId = `sub_steady_${i}`;

      engine.store.insertSubmission({
        submission_id: flashSubId,
        task_id: task.task_id,
        role_id: contentRole.id,
        worker_id: 'flash-writer',
        worker_level: 'L1',
        worktree_branch: null,
        summary: flashFailed
          ? 'Hallucinated benchmark metrics — rejected by Boss (required manual rewrite).'
          : 'Drafted release brief cleanly.',
        git_diff: '',
        artifact_output: 'Release brief draft',
        test_passed: !flashFailed,
        test_output: flashFailed ? 'Rubric factual check failed' : 'Rubric check passed',
        model_cost_usd: 0.1,
        input_tokens: 18000,
        output_tokens: 2400,
        turns_used: flashFailed ? 4 : 2,
        duration_ms: 1900,
        wasted_actions: flashFailed ? 3 : 0,
        blocked_actions: 0,
        guardrail_vetoed: flashFailed,
        veto_reason: flashFailed ? 'Factual hallucination detected' : null,
        rubric_score: flashFailed ? 0 : 88,
        boss_decision: flashFailed ? 'rejected' : 'accepted',
        edit_distance_ratio: 0,
        final_score: flashFailed ? 0 : 88,
        human_intervention_cost_usd: flashFailed ? 1.0 : 0,
        sandbox_mode: 'gateway-metered-api',
        created_at: new Date(Date.now() - (11 - i) * 3600_000).toISOString(),
      });

      engine.store.insertSubmission({
        submission_id: steadySubId,
        task_id: task.task_id,
        role_id: contentRole.id,
        worker_id: 'steady-editor',
        worker_level: 'L1',
        worktree_branch: null,
        summary: 'Zero-hallucination release brief with staged CMS + Slack drafts.',
        git_diff: '',
        artifact_output: 'Release brief draft (verified)',
        test_passed: true,
        test_output: 'Rubric check passed',
        model_cost_usd: 0.2,
        input_tokens: 22000,
        output_tokens: 3100,
        turns_used: 2,
        duration_ms: 2500,
        wasted_actions: 0,
        blocked_actions: 0,
        guardrail_vetoed: false,
        veto_reason: null,
        rubric_score: 96,
        boss_decision: 'accepted',
        edit_distance_ratio: 0,
        final_score: 100,
        human_intervention_cost_usd: 0,
        sandbox_mode: 'gateway-metered-api',
        created_at: new Date(Date.now() - (11 - i) * 3600_000).toISOString(),
      });

      engine.store.updateTaskStatus(task.task_id, 'completed', {
        submission_id: steadySubId,
        worker_id: 'steady-editor',
      });
    }

    // Generate pending Formal Offer report for content-editor (steady-editor wins TCO!)
    engine.evaluateProbationCandidates(contentRole.id);
  }

  return { bugfixRole, contentRole };
}
