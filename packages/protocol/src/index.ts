import { createHash } from 'node:crypto';
import YAML from 'yaml';
import { z } from 'zod';

/**
 * Employment autonomy level & HR state.
 * Note: 'offer_pending' still enforces L1 permissions until Human Boss signs a FormalOffer.
 */
export const WorkerLevelSchema = z.enum([
  'L0',
  'L1',
  'offer_pending',
  'L2',
  'dismissed',
]);
export type WorkerLevel = z.infer<typeof WorkerLevelSchema>;

export const WorkerAdapterTypeSchema = z.enum([
  'llm-api',
  'cli-claude-code',
  'cli-codex',
  'container-script',
]);
export type WorkerAdapterType = z.infer<typeof WorkerAdapterTypeSchema>;

/**
 * Per-level explicit autonomy manifest.
 * L2 never inherits unlimited permissions — only pre-declared external_write items,
 * which can be further cropped by the Boss when signing the Formal Offer.
 */
export const AutonomyManifestSchema = z.object({
  L0: z
    .object({
      filesystem: z.literal('isolated').default('isolated'),
      external_write: z.literal('staged').default('staged'),
    })
    .default({ filesystem: 'isolated', external_write: 'staged' }),
  L1: z
    .object({
      filesystem: z.literal('isolated').default('isolated'),
      external_write: z.literal('approval_required').default('approval_required'),
    })
    .default({ filesystem: 'isolated', external_write: 'approval_required' }),
  L2: z.object({
    filesystem: z.enum(['worktree', 'isolated']).default('worktree'),
    external_write: z.array(z.string()).default([]),
    approval_required: z.array(z.string()).default([]),
  }),
});
export type AutonomyManifest = z.infer<typeof AutonomyManifestSchema>;

export const SandboxSecuritySchema = z.object({
  runtime: z.enum(['linux-container', 'unsandboxed-dev']).default('linux-container'),
  container_image: z.string().default('node:22-slim'),
  shell_allowlist: z.array(z.string()).default([
    'node',
    'npm test',
    'pnpm test',
    'git status',
    'git diff',
  ]),
  egress_policy: z.literal('gateway_only').default('gateway_only'),
});
export type SandboxSecurity = z.infer<typeof SandboxSecuritySchema>;

export const GuardrailsSchema = z.object({
  max_cost_usd: z.number().positive(),
  max_duration_sec: z.number().int().positive().default(180),
  max_turns: z.number().int().positive().default(15),
  require_command_pass: z.string().optional(),
  read_tools: z.array(z.string()).default([]),
  forbidden_tools: z.array(z.string()).default([]),
});
export type Guardrails = z.infer<typeof GuardrailsSchema>;

export const HumanCostPolicySchema = z.object({
  edit_penalty_usd: z.number().nonnegative().default(0.3),
  rework_penalty_usd: z.number().nonnegative().default(1.0),
});
export type HumanCostPolicy = z.infer<typeof HumanCostPolicySchema>;

export const ProbationPolicySchema = z.object({
  hiring_policy: z.enum(['value_first', 'quality_first']).default('value_first'),
  min_tasks: z.number().int().positive().default(8),
  pass_score_threshold: z.number().min(0).max(100).default(85),
  human_cost: HumanCostPolicySchema.default({
    edit_penalty_usd: 0.3,
    rework_penalty_usd: 1.0,
  }),
  demotion_consecutive_fails: z.number().int().positive().default(2),
});
export type ProbationPolicy = z.infer<typeof ProbationPolicySchema>;

export const RosterEntrySchema = z.object({
  worker_id: z.string().min(1),
  display_name: z.string().min(1),
  adapter: WorkerAdapterTypeSchema,
  model: z.string().min(1),
  level: WorkerLevelSchema.default('L0'),
  description: z.string().optional(),
});
export type RosterEntry = z.infer<typeof RosterEntrySchema>;

export const RoleConfigSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  reports_to: z.string().default('human-boss'),
  department: z.string().default('Engineering'),
  sop: z.string().min(1),
  autonomy: AutonomyManifestSchema,
  sandbox_security: SandboxSecuritySchema.default({}),
  guardrails: GuardrailsSchema,
  probation: ProbationPolicySchema.default({}),
  roster: z.array(RosterEntrySchema).default([]),
});
export type RoleConfig = z.infer<typeof RoleConfigSchema>;

export function parseRoleYaml(yamlContent: string): RoleConfig {
  const raw = YAML.parse(yamlContent);
  return RoleConfigSchema.parse(raw);
}

export function stringifyRoleYaml(config: RoleConfig): string {
  return YAML.stringify(RoleConfigSchema.parse(config));
}

/**
 * Validates that permissions granted in a Formal Offer are strictly pre-declared
 * in `role.autonomy.L2.external_write` and NEVER overlap `approval_required` or `forbidden_tools`.
 */
export function validateScopedOfferPermissions(
  role: RoleConfig,
  grantedExternalWrite: string[],
): { valid: boolean; errors: string[]; normalized: string[] } {
  const allowedSet = new Set(role.autonomy.L2.external_write);
  const approvalLockedSet = new Set(role.autonomy.L2.approval_required);
  const forbiddenSet = new Set(role.guardrails.forbidden_tools);

  const errors: string[] = [];
  const normalized = Array.from(new Set(grantedExternalWrite));

  for (const perm of normalized) {
    if (forbiddenSet.has(perm)) {
      errors.push(`Permission "${perm}" is explicitly forbidden by role guardrails.`);
    } else if (approvalLockedSet.has(perm)) {
      errors.push(
        `Permission "${perm}" is locked under L2 approval_required and cannot be granted for autonomous execution.`,
      );
    } else if (!allowedSet.has(perm)) {
      errors.push(
        `Permission "${perm}" is not pre-declared in role JD autonomy.L2.external_write.`,
      );
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    normalized,
  };
}

export type BossDecision = 'pending' | 'accepted' | 'edited_accepted' | 'rejected';

export interface OutboxActionRecord {
  outbox_id: string;
  task_id: string;
  submission_id: string;
  role_id: string;
  worker_id: string;
  worker_level_at_call: WorkerLevel;
  tool_name: string;
  payload_json: string;
  status: 'staged' | 'pending_approval' | 'released' | 'discarded' | 'blocked';
  block_reason: string | null;
  created_at: string;
  resolved_at: string | null;
}

export interface SubmissionRecord {
  submission_id: string;
  task_id: string;
  role_id: string;
  worker_id: string;
  worker_level: WorkerLevel;
  worktree_branch: string | null;
  summary: string;
  git_diff: string;
  artifact_output: string;
  test_passed: boolean;
  test_output: string;
  model_cost_usd: number;
  input_tokens: number;
  output_tokens: number;
  turns_used: number;
  duration_ms: number;
  wasted_actions: number;
  blocked_actions: number;
  guardrail_vetoed: boolean;
  veto_reason: string | null;
  rubric_score: number;
  boss_decision: BossDecision;
  edit_distance_ratio: number;
  final_score: number | null;
  human_intervention_cost_usd: number;
  sandbox_mode: string;
  created_at: string;
}

export interface TaskRecord {
  task_id: string;
  role_id: string;
  title: string;
  prompt: string;
  status: 'running' | 'awaiting_review' | 'completed';
  winning_submission_id: string | null;
  winning_worker_id: string | null;
  created_at: string;
  completed_at: string | null;
}

export interface WorkerStateRecord {
  worker_id: string;
  role_id: string;
  display_name: string;
  adapter: WorkerAdapterType;
  model: string;
  level: WorkerLevel;
  granted_permissions: string[];
  active_offer_id: string | null;
  consecutive_fails: number;
  description: string;
  updated_at: string;
}

export interface ProbationMetricsSummary {
  worker_id: string;
  display_name: string;
  model: string;
  level: WorkerLevel;
  completed_tasks: number;
  accepted_tasks: number;
  edited_tasks: number;
  failed_or_rejected_tasks: number;
  pass_rate: number;
  average_score: number;
  wasted_actions_total: number;
  blocked_actions_total: number;
  boss_interventions: number;
  raw_model_cost_usd: number;
  human_intervention_cost_usd: number;
  effective_cost_usd: number | null;
  qualified_for_offer: boolean;
}

export interface ProbationReportRecord {
  report_id: string;
  role_id: string;
  worker_id: string;
  status: 'pending_boss_offer' | 'offer_signed' | 'superseded' | 'rejected';
  completed_tasks: number;
  accepted_tasks: number;
  failed_tasks: number;
  average_score: number;
  wasted_actions_total: number;
  boss_interventions: number;
  raw_model_cost_usd: number;
  human_intervention_cost_usd: number;
  effective_cost_usd: number;
  comparison_summary_json: string;
  candidate_l2_permissions: string[];
  locked_approval_permissions: string[];
  recommendation_note: string;
  created_at: string;
}

export interface FormalOfferRecord {
  offer_id: string;
  report_id: string;
  role_id: string;
  worker_id: string;
  signed_by: string;
  granted_external_write: string[];
  locked_approval_required: string[];
  effective_cost_at_hire_usd: number;
  boss_note: string;
  status: 'active' | 'revoked_demoted' | 'revoked_dismissed';
  audit_event_hash: string;
  signed_at: string;
  revoked_at: string | null;
}

export type AuditEventType =
  | 'ROLE_REGISTERED'
  | 'TASK_DISPATCHED'
  | 'SANDBOX_VIOLATION_BLOCKED'
  | 'OUTBOX_ACTION_STAGED'
  | 'OUTBOX_ACTION_RELEASED'
  | 'OUTBOX_ACTION_DISCARDED'
  | 'TOOL_EXECUTION_FAILED'
  | 'SUBMISSION_REVIEWED'
  | 'PROBATION_REPORT_GENERATED'
  | 'FORMAL_OFFER_SIGNED'
  | 'WORKER_PROMOTED_TO_L1'
  | 'WORKER_DEMOTED'
  | 'WORKER_DISMISSED';

export interface AuditEventInput {
  seq: number;
  event_id: string;
  timestamp: string;
  event_type: AuditEventType;
  actor: string;
  role_id: string;
  worker_id: string | null;
  payload: Record<string, unknown>;
  prev_hash: string;
}

export interface AuditEventRecord extends AuditEventInput {
  hash: string;
}

export const GENESIS_AUDIT_HASH = '0'.repeat(64);

/**
 * Deterministic canonical JSON stringifier for cryptographic audit hashing.
 */
export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const sortedKeys = Object.keys(obj).sort();
  return `{${sortedKeys
    .map((key) => `${JSON.stringify(key)}:${canonicalizeJson(obj[key])}`)
    .join(',')}}`;
}

export function computeAuditEventHash(input: AuditEventInput): string {
  const canonical = canonicalizeJson({
    seq: input.seq,
    event_id: input.event_id,
    timestamp: input.timestamp,
    event_type: input.event_type,
    actor: input.actor,
    role_id: input.role_id,
    worker_id: input.worker_id,
    payload: input.payload,
    prev_hash: input.prev_hash,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function verifyAuditChain(events: AuditEventRecord[]): {
  valid: boolean;
  checkedCount: number;
  brokenAtSeq: number | null;
  reason: string | null;
} {
  let expectedPrevHash = GENESIS_AUDIT_HASH;
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    const expectedSeq = i + 1;
    if (ev.seq !== expectedSeq) {
      return {
        valid: false,
        checkedCount: i,
        brokenAtSeq: ev.seq,
        reason: `Expected seq ${expectedSeq}, found ${ev.seq}`,
      };
    }
    if (ev.prev_hash !== expectedPrevHash) {
      return {
        valid: false,
        checkedCount: i,
        brokenAtSeq: ev.seq,
        reason: `prev_hash mismatch at seq ${ev.seq}`,
      };
    }
    const recomputed = computeAuditEventHash(ev);
    if (recomputed !== ev.hash) {
      return {
        valid: false,
        checkedCount: i,
        brokenAtSeq: ev.seq,
        reason: `SHA-256 tamper detected at seq ${ev.seq}`,
      };
    }
    expectedPrevHash = ev.hash;
  }
  return {
    valid: true,
    checkedCount: events.length,
    brokenAtSeq: null,
    reason: null,
  };
}
