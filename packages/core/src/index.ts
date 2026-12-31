import { randomUUID } from 'node:crypto';
import type { AgentOrgDualGateway, RunSessionContext } from '@agentorg/gateway';
import {
  type BossDecision,
  type FormalOfferRecord,
  type HumanCostPolicy,
  type ProbationMetricsSummary,
  type ProbationReportRecord,
  type RoleConfig,
  type SubmissionRecord,
  type TaskRecord,
  type WorkerAdapterType,
  type WorkerStateRecord,
  validateScopedOfferPermissions,
} from '@agentorg/protocol';
import { GitWorktreeManager, LinuxContainerSandbox, type WorktreeHandle } from '@agentorg/sandbox';
import type { AgentOrgStore } from '@agentorg/store';
export * from './showcase.js';

export interface EffectiveCostInput {
  modelCostUsd: number;
  editedTasks: number;
  failedOrRejectedTasks: number;
  acceptedTasks: number;
  humanCostPolicy: HumanCostPolicy;
}

export interface EffectiveCostResult {
  rawModelCostUsd: number;
  humanInterventionCostUsd: number;
  totalCombinedCostUsd: number;
  effectiveCostPerAcceptedTaskUsd: number | null;
}

/**
 * Computes true TCO per accepted task factoring in the Boss's intervention time:
 * EffectiveCost = (ModelCost + HumanInterventionCost) / AcceptedTasks
 */
export function calculateEffectiveCost(input: EffectiveCostInput): EffectiveCostResult {
  const humanInterventionCostUsd = Number(
    (
      input.editedTasks * input.humanCostPolicy.edit_penalty_usd +
      input.failedOrRejectedTasks * input.humanCostPolicy.rework_penalty_usd
    ).toFixed(4),
  );
  const rawModelCostUsd = Number(input.modelCostUsd.toFixed(4));
  const totalCombinedCostUsd = Number((rawModelCostUsd + humanInterventionCostUsd).toFixed(4));

  if (input.acceptedTasks <= 0) {
    return {
      rawModelCostUsd,
      humanInterventionCostUsd,
      totalCombinedCostUsd,
      effectiveCostPerAcceptedTaskUsd: null,
    };
  }

  return {
    rawModelCostUsd,
    humanInterventionCostUsd,
    totalCombinedCostUsd,
    effectiveCostPerAcceptedTaskUsd: Number(
      (totalCombinedCostUsd / input.acceptedTasks).toFixed(4),
    ),
  };
}

export function computeWorkerProbationMetrics(
  role: RoleConfig,
  worker: WorkerStateRecord,
  submissions: SubmissionRecord[],
): ProbationMetricsSummary {
  const reviewed = submissions.filter((s) => s.boss_decision !== 'pending');
  const completedTasks = reviewed.length;
  const pureAccepted = reviewed.filter((s) => s.boss_decision === 'accepted').length;
  const editedTasks = reviewed.filter((s) => s.boss_decision === 'edited_accepted').length;
  const acceptedTasks = pureAccepted + editedTasks;
  const failedOrRejectedTasks = reviewed.filter(
    (s) => s.boss_decision === 'rejected' || s.guardrail_vetoed,
  ).length;

  const rawModelCost = reviewed.reduce((acc, s) => acc + s.model_cost_usd, 0);
  const wastedActionsTotal = reviewed.reduce((acc, s) => acc + s.wasted_actions, 0);
  const blockedActionsTotal = reviewed.reduce((acc, s) => acc + s.blocked_actions, 0);
  const scores = reviewed.map((s) => s.final_score ?? 0);
  const avgScore =
    scores.length > 0
      ? Number((scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(2))
      : 0;

  const costCalc = calculateEffectiveCost({
    modelCostUsd: rawModelCost,
    editedTasks,
    failedOrRejectedTasks,
    acceptedTasks,
    humanCostPolicy: role.probation.human_cost,
  });

  const passRate =
    completedTasks > 0 ? Number(((acceptedTasks / completedTasks) * 100).toFixed(1)) : 0;

  const qualifiedForOffer =
    completedTasks >= role.probation.min_tasks &&
    avgScore >= role.probation.pass_score_threshold &&
    acceptedTasks > 0 &&
    blockedActionsTotal === 0;

  return {
    worker_id: worker.worker_id,
    display_name: worker.display_name,
    model: worker.model,
    level: worker.level,
    completed_tasks: completedTasks,
    accepted_tasks: acceptedTasks,
    edited_tasks: editedTasks,
    failed_or_rejected_tasks: failedOrRejectedTasks,
    pass_rate: passRate,
    average_score: avgScore,
    wasted_actions_total: wastedActionsTotal,
    blocked_actions_total: blockedActionsTotal,
    boss_interventions: editedTasks + failedOrRejectedTasks,
    raw_model_cost_usd: costCalc.rawModelCostUsd,
    human_intervention_cost_usd: costCalc.humanInterventionCostUsd,
    effective_cost_usd: costCalc.effectiveCostPerAcceptedTaskUsd,
    qualified_for_offer: qualifiedForOffer,
  };
}

export interface WorkerExecutionContext {
  task: TaskRecord;
  submissionId: string;
  role: RoleConfig;
  worker: WorkerStateRecord;
  worktree: WorktreeHandle;
  session: RunSessionContext;
  gateway: AgentOrgDualGateway;
  containerSandbox: LinuxContainerSandbox;
  taskContext?: Record<string, unknown>;
}

export interface WorkerExecutionOutput {
  summary: string;
  artifactOutput: string;
  rubricScore?: number;
  sandboxMode: string;
  extraWastedActions?: number;
}

export interface WorkerAdapter {
  readonly type: WorkerAdapterType;
  execute(ctx: WorkerExecutionContext): Promise<WorkerExecutionOutput>;
}

export interface RaceComparisonSummary {
  taskId: string;
  roleId: string;
  recommendedSubmissionId: string | null;
  recommendedWorkerId: string | null;
  headline: string;
  savingsPercent: number | null;
}

export class AgentOrgGovernanceEngine {
  private readonly adapters = new Map<WorkerAdapterType, WorkerAdapter>();
  public readonly worktrees: GitWorktreeManager;
  public readonly containerSandbox: LinuxContainerSandbox;

  constructor(
    public readonly workspaceDir: string,
    public readonly store: AgentOrgStore,
    public readonly gateway: AgentOrgDualGateway,
  ) {
    this.worktrees = new GitWorktreeManager(workspaceDir);
    this.containerSandbox = new LinuxContainerSandbox();
  }

  public registerAdapter(adapter: WorkerAdapter): void {
    this.adapters.set(adapter.type, adapter);
  }

  /**
   * Dispatches a real task simultaneously across all active & shadow workers on the Role roster,
   * isolating each candidate inside its own Git Worktree + Linux Container Sandbox + Outbox session.
   */
  public async dispatchTaskRace(input: {
    roleId: string;
    title: string;
    prompt: string;
    taskContext?: Record<string, unknown>;
  }): Promise<{
    task: TaskRecord;
    submissions: SubmissionRecord[];
    comparison: RaceComparisonSummary;
  }> {
    const role = this.store.getRole(input.roleId);
    if (!role) {
      throw new Error(`Role "${input.roleId}" is not registered`);
    }

    await this.gateway.start();

    const activeWorkers = this.store
      .listWorkers(role.id)
      .filter((w) => w.level !== 'dismissed');
    if (activeWorkers.length === 0) {
      throw new Error(`Role "${role.id}" has no active or shadow workers on its roster`);
    }

    const task = this.store.createTask({
      role_id: role.id,
      title: input.title,
      prompt: input.prompt,
    });

    const submissions = await Promise.all(
      activeWorkers.map((worker) =>
        this.runSingleCandidate({
          task,
          role,
          worker,
          taskContext: input.taskContext,
        }),
      ),
    );

    this.store.updateTaskStatus(task.task_id, 'awaiting_review');
    const updatedTask = this.store.getTask(task.task_id)!;
    const comparison = this.buildRaceComparison(updatedTask, role, submissions);

    return {
      task: updatedTask,
      submissions,
      comparison,
    };
  }

  private async runSingleCandidate(input: {
    task: TaskRecord;
    role: RoleConfig;
    worker: WorkerStateRecord;
    taskContext?: Record<string, unknown>;
  }): Promise<SubmissionRecord> {
    const { task, role, worker } = input;
    const adapter = this.adapters.get(worker.adapter);
    if (!adapter) {
      throw new Error(`No WorkerAdapter registered for "${worker.adapter}"`);
    }

    const submissionId = `sub_${randomUUID().slice(0, 10)}`;
    const worktree = this.worktrees.createIsolatedWorktree(task.task_id, worker.worker_id);
    const session = this.gateway.registerRunSession({
      task_id: task.task_id,
      submission_id: submissionId,
      role,
      worker,
    });

    const startedAt = Date.now();
    let execOut: WorkerExecutionOutput;
    let adapterError: string | null = null;

    try {
      execOut = await adapter.execute({
        task,
        submissionId,
        role,
        worker,
        worktree,
        session,
        gateway: this.gateway,
        containerSandbox: this.containerSandbox,
        taskContext: input.taskContext,
      });
    } catch (err) {
      adapterError = err instanceof Error ? err.message : String(err);
      execOut = {
        summary: `Execution failed: ${adapterError}`,
        artifactOutput: '',
        rubricScore: 0,
        sandboxMode: role.sandbox_security.runtime,
      };
    }

    if (execOut.extraWastedActions) {
      session.wasted_actions += execOut.extraWastedActions;
    }

    // Run mandatory automated test verification command inside sandbox if configured
    let testPassed = adapterError === null;
    let testOutput = 'No mandatory command configured';

    if (role.guardrails.require_command_pass) {
      if (role.sandbox_security.runtime === 'linux-container') {
        const checkRun = await this.containerSandbox.runAllowlistedCommandInContainer({
          role,
          worktreePath: worktree.worktreePath,
          gatewayPort: this.gateway.getPort(),
          runToken: session.run_token,
          command: role.guardrails.require_command_pass,
        });
        testPassed = checkRun.exitCode === 0 && !checkRun.timedOut;
        testOutput = (checkRun.stdout + '\n' + checkRun.stderr).trim();
      } else {
        testPassed = adapterError === null;
        testOutput = 'unsandboxed-dev check skipped container runner';
      }
    }

    const { diff } = this.worktrees.captureDiffAndCommit(
      worktree,
      `agentorg(${role.id}): candidate ${worker.worker_id} submission for ${task.task_id}`,
    );

    const durationMs = Date.now() - startedAt;

    // Layer 1: Deterministic Hard Guardrail Veto
    const vetoReasons: string[] = [];
    if (adapterError) vetoReasons.push(`Execution error: ${adapterError}`);
    if (session.budget_exceeded || session.model_cost_usd > role.guardrails.max_cost_usd) {
      vetoReasons.push(
        `Cost $${session.model_cost_usd.toFixed(4)} exceeded budget $${role.guardrails.max_cost_usd.toFixed(2)}`,
      );
    }
    if (session.blocked_actions > 0) {
      vetoReasons.push(
        session.veto_reason ??
          `Blocked ${session.blocked_actions} unauthorized/forbidden tool calls`,
      );
    }
    if (!testPassed) {
      vetoReasons.push(`Failed mandatory verification: ${role.guardrails.require_command_pass}`);
    }
    if (durationMs > role.guardrails.max_duration_sec * 1000) {
      vetoReasons.push(`Exceeded max_duration_sec (${role.guardrails.max_duration_sec}s)`);
    }

    const guardrailVetoed = vetoReasons.length > 0;
    const rubricScore = guardrailVetoed ? 0 : (execOut.rubricScore ?? 92);

    this.gateway.revokeSession(session.run_token);

    const submission: SubmissionRecord = {
      submission_id: submissionId,
      task_id: task.task_id,
      role_id: role.id,
      worker_id: worker.worker_id,
      worker_level: worker.level,
      worktree_branch: worktree.branchName,
      summary: execOut.summary,
      git_diff: diff,
      artifact_output: execOut.artifactOutput,
      test_passed: testPassed,
      test_output: testOutput,
      model_cost_usd: session.model_cost_usd,
      input_tokens: session.input_tokens,
      output_tokens: session.output_tokens,
      turns_used: session.turns_used,
      duration_ms: durationMs,
      wasted_actions: session.wasted_actions,
      blocked_actions: session.blocked_actions,
      guardrail_vetoed: guardrailVetoed,
      veto_reason: guardrailVetoed ? vetoReasons.join('; ') : null,
      rubric_score: rubricScore,
      boss_decision: 'pending',
      edit_distance_ratio: 0,
      final_score: null,
      human_intervention_cost_usd: 0,
      // Self-reported (simulated) metrics must be visibly distinguishable from
      // proxy-observed ones wherever this submission is shown or audited.
      sandbox_mode: session.simulated_usage
        ? `${execOut.sandboxMode} + simulated-metrics`
        : execOut.sandboxMode,
      created_at: new Date().toISOString(),
    };

    this.store.insertSubmission(submission);
    return submission;
  }

  public buildRaceComparison(
    task: TaskRecord,
    role: RoleConfig,
    submissions: SubmissionRecord[],
  ): RaceComparisonSummary {
    const eligible = submissions.filter((s) => !s.guardrail_vetoed && s.test_passed);
    if (eligible.length === 0) {
      return {
        taskId: task.task_id,
        roleId: role.id,
        recommendedSubmissionId: null,
        recommendedWorkerId: null,
        headline: 'All candidates failed hard guardrails or verification tests — Boss rework required.',
        savingsPercent: null,
      };
    }

    const sorted = [...eligible].sort((a, b) => {
      if (role.probation.hiring_policy === 'quality_first') {
        if (b.rubric_score !== a.rubric_score) return b.rubric_score - a.rubric_score;
      }
      if (a.model_cost_usd !== b.model_cost_usd) return a.model_cost_usd - b.model_cost_usd;
      return a.wasted_actions - b.wasted_actions;
    });

    const best = sorted[0];
    const mostExpensive = [...eligible].sort((a, b) => b.model_cost_usd - a.model_cost_usd)[0];
    const savingsPercent =
      mostExpensive && mostExpensive.model_cost_usd > best.model_cost_usd
        ? Number(
            (
              ((mostExpensive.model_cost_usd - best.model_cost_usd) /
                mostExpensive.model_cost_usd) *
              100
            ).toFixed(1),
          )
        : null;

    const headline =
      eligible.length >= 2 && savingsPercent !== null
        ? `${eligible.length} employees passed verification. ${best.worker_id} ($${best.model_cost_usd.toFixed(2)}, ${best.wasted_actions} wasted actions) saves ${savingsPercent}% vs ${mostExpensive.worker_id} ($${mostExpensive.model_cost_usd.toFixed(2)}, ${mostExpensive.wasted_actions} wasted actions).`
        : `${best.worker_id} passed verification at $${best.model_cost_usd.toFixed(2)} (${best.wasted_actions} wasted actions).`;

    return {
      taskId: task.task_id,
      roleId: role.id,
      recommendedSubmissionId: best.submission_id,
      recommendedWorkerId: best.worker_id,
      headline,
      savingsPercent,
    };
  }

  /**
   * Boss reviews & adopts (or rejects all) submissions for a task.
   * - Merges winning Git Worktree branch (if applicable) & flushes only winner's staged Outbox actions.
   * - Evaluates demotion rules for L2 employees.
   * - Evaluates probation qualification and generates《试用期转正评估报告》WITHOUT auto-promoting to L2!
   */
  public async reviewTask(input: {
    taskId: string;
    winningSubmissionId: string | null;
    decision: Exclude<BossDecision, 'pending'>;
    editDistanceRatio?: number;
    mergeGitBranch?: boolean;
  }): Promise<{
    task: TaskRecord;
    generatedReports: ProbationReportRecord[];
    demotedWorkers: string[];
  }> {
    const task = this.store.getTask(input.taskId);
    if (!task) {
      throw new Error(`Task ${input.taskId} not found`);
    }
    const role = this.store.getRole(task.role_id)!;
    const submissions = this.store.listSubmissionsByTask(task.task_id);
    const editRatio = Math.min(1, Math.max(0, input.editDistanceRatio ?? 0));

    let winningWorkerId: string | null = null;
    let winningBranch: string | null = null;

    for (const sub of submissions) {
      const isWinner =
        input.decision !== 'rejected' && sub.submission_id === input.winningSubmissionId;

      if (isWinner) {
        winningWorkerId = sub.worker_id;
        winningBranch = sub.worktree_branch;
        const score = sub.guardrail_vetoed
          ? 0
          : input.decision === 'accepted'
            ? 100
            : Math.max(50, Math.round(100 * (1 - editRatio)));
        const humanPenalty =
          input.decision === 'edited_accepted' ? role.probation.human_cost.edit_penalty_usd : 0;

        this.store.updateSubmissionReview(sub.submission_id, {
          boss_decision: input.decision,
          edit_distance_ratio: input.decision === 'edited_accepted' ? editRatio : 0,
          final_score: score,
          human_intervention_cost_usd: humanPenalty,
        });
      } else {
        // Non-selected candidate: if it passed tests & guardrails cleanly in shadow race, score by rubric; if vetoed or task rejected, score 0 + rework penalty
        const failedOrRejected = input.decision === 'rejected' || sub.guardrail_vetoed;
        const shadowScore = failedOrRejected ? 0 : Math.min(92, Math.round(sub.rubric_score));
        const shadowDecision: BossDecision = failedOrRejected
          ? 'rejected'
          : 'accepted';
        const penalty = failedOrRejected ? role.probation.human_cost.rework_penalty_usd : 0;

        this.store.updateSubmissionReview(sub.submission_id, {
          boss_decision: shadowDecision,
          edit_distance_ratio: 0,
          final_score: shadowScore,
          human_intervention_cost_usd: penalty,
        });
      }
    }

    // Merge winning worktree branch & clean up worktrees
    if (winningBranch && input.mergeGitBranch !== false) {
      const winnerSub = submissions.find((s) => s.submission_id === input.winningSubmissionId);
      if (winnerSub && winnerSub.git_diff.trim().length > 0) {
        this.worktrees.mergeWinningBranch(winningBranch);
      }
    }

    await this.gateway.resolveTaskOutbox(
      task.task_id,
      input.decision === 'rejected' ? null : input.winningSubmissionId,
    );

    this.store.updateTaskStatus(task.task_id, 'completed', {
      submission_id: input.decision === 'rejected' ? null : input.winningSubmissionId,
      worker_id: winningWorkerId,
    });

    this.store.appendAuditEvent({
      event_type: 'SUBMISSION_REVIEWED',
      actor: 'human-boss',
      role_id: role.id,
      worker_id: winningWorkerId,
      payload: {
        task_id: task.task_id,
        decision: input.decision,
        winning_submission_id: input.winningSubmissionId,
        edit_distance_ratio: editRatio,
      },
    });

    // Update consecutive_fails & enforce L2 demotion rules
    const demotedWorkers: string[] = [];
    for (const sub of submissions) {
      const worker = this.store.getWorker(role.id, sub.worker_id);
      if (!worker || worker.level === 'dismissed') continue;

      const subFailed =
        input.decision === 'rejected' ||
        sub.guardrail_vetoed ||
        sub.blocked_actions > 0;

      const nextFails = subFailed ? worker.consecutive_fails + 1 : 0;
      this.store.updateWorkerState(role.id, worker.worker_id, {
        consecutive_fails: nextFails,
      });

      if (
        worker.level === 'L2' &&
        (sub.blocked_actions > 0 || nextFails >= role.probation.demotion_consecutive_fails)
      ) {
        const reason =
          sub.blocked_actions > 0
            ? `Triggered sandbox/permission violation (${sub.veto_reason})`
            : `Reached ${nextFails} consecutive failed tasks`;
        this.demoteWorker(role.id, worker.worker_id, reason);
        demotedWorkers.push(worker.worker_id);
      }
    }

    // Check probation qualification -> generate ProbationReport (NEVER auto-promote to L2!)
    const generatedReports = this.evaluateProbationCandidates(role.id);

    return {
      task: this.store.getTask(task.task_id)!,
      generatedReports,
      demotedWorkers,
    };
  }

  /**
   * Evaluates all L0/L1 workers on a role. When metrics qualify, generates a《试用期转正评估报告》
   * and transitions L1 -> offer_pending (permissions remain locked at L1 until Boss signs Formal Offer!).
   */
  public evaluateProbationCandidates(roleId: string): ProbationReportRecord[] {
    const role = this.store.getRole(roleId);
    if (!role) return [];

    const workers = this.store.listWorkers(roleId).filter((w) => w.level !== 'dismissed');
    const allMetrics = workers.map((w) =>
      computeWorkerProbationMetrics(
        role,
        w,
        this.store.listSubmissionsByWorker(roleId, w.worker_id),
      ),
    );

    const existingPending = new Set(
      this.store
        .listProbationReports(roleId)
        .filter((r) => r.status === 'pending_boss_offer')
        .map((r) => r.worker_id),
    );

    const created: ProbationReportRecord[] = [];

    for (const worker of workers) {
      if (worker.level !== 'L0' && worker.level !== 'L1') continue;
      if (existingPending.has(worker.worker_id)) continue;

      const m = allMetrics.find((x) => x.worker_id === worker.worker_id)!;
      if (!m.qualified_for_offer || m.effective_cost_usd === null) continue;

      // Transition L1 -> offer_pending (permissions stay L1; never silently promoted to L2!)
      if (worker.level === 'L1') {
        this.store.updateWorkerState(roleId, worker.worker_id, {
          level: 'offer_pending',
        });
      }

      const peers = allMetrics.filter(
        (p) => p.worker_id !== worker.worker_id && p.effective_cost_usd !== null,
      );
      const pricierPeer = peers.sort(
        (a, b) => (b.effective_cost_usd ?? 0) - (a.effective_cost_usd ?? 0),
      )[0];

      const savingsText =
        pricierPeer &&
        pricierPeer.effective_cost_usd &&
        pricierPeer.effective_cost_usd > m.effective_cost_usd
          ? `Saves ${(
              ((pricierPeer.effective_cost_usd - m.effective_cost_usd) /
                pricierPeer.effective_cost_usd) *
              100
            ).toFixed(1)}% true EffectiveCost per task vs ${pricierPeer.display_name} ($${m.effective_cost_usd.toFixed(3)} vs $${pricierPeer.effective_cost_usd.toFixed(3)}).`
          : `Achieved $${m.effective_cost_usd.toFixed(3)} EffectiveCost/task across ${m.completed_tasks} probation tasks.`;

      const report: ProbationReportRecord = {
        report_id: `rep_${randomUUID().slice(0, 10)}`,
        role_id: roleId,
        worker_id: worker.worker_id,
        status: 'pending_boss_offer',
        completed_tasks: m.completed_tasks,
        accepted_tasks: m.accepted_tasks,
        failed_tasks: m.failed_or_rejected_tasks,
        average_score: m.average_score,
        wasted_actions_total: m.wasted_actions_total,
        boss_interventions: m.boss_interventions,
        raw_model_cost_usd: m.raw_model_cost_usd,
        human_intervention_cost_usd: m.human_intervention_cost_usd,
        effective_cost_usd: m.effective_cost_usd,
        comparison_summary_json: JSON.stringify(allMetrics),
        candidate_l2_permissions: [...role.autonomy.L2.external_write],
        locked_approval_permissions: [...role.autonomy.L2.approval_required],
        recommendation_note: `Probation qualified (${m.completed_tasks}/${role.probation.min_tasks} tasks, avg score ${m.average_score}). ${savingsText} Awaiting Boss Formal Offer signature to unlock selected L2 permissions.`,
        created_at: new Date().toISOString(),
      };

      this.store.insertProbationReport(report);
      this.store.appendAuditEvent({
        event_type: 'PROBATION_REPORT_GENERATED',
        actor: 'system',
        role_id: roleId,
        worker_id: worker.worker_id,
        payload: {
          report_id: report.report_id,
          effective_cost_usd: report.effective_cost_usd,
          average_score: report.average_score,
          auto_promoted: false,
          note: 'Permissions remain locked until Human Boss signs Formal Offer',
        },
      });

      created.push(report);
    }

    return created;
  }

  /**
   * Human Boss signs a Formal Offer, optionally cropping the pre-declared L2 permissions.
   * Writes an immutable SHA-256 hash-chained audit event and unlocks ONLY the granted permission subset.
   */
  public signFormalOffer(input: {
    reportId: string;
    grantedExternalWrite: string[];
    bossNote?: string;
    signedBy?: string;
  }): FormalOfferRecord {
    const report = this.store.getProbationReport(input.reportId);
    if (!report) {
      throw new Error(`Probation report "${input.reportId}" not found`);
    }
    if (report.status !== 'pending_boss_offer') {
      throw new Error(`Probation report "${input.reportId}" is already ${report.status}`);
    }

    const role = this.store.getRole(report.role_id);
    if (!role) {
      throw new Error(`Role "${report.role_id}" not found`);
    }

    const validation = validateScopedOfferPermissions(role, input.grantedExternalWrite);
    if (!validation.valid) {
      throw new Error(
        `Invalid Formal Offer permission grant: ${validation.errors.join(' ')}`,
      );
    }

    const offerId = `off_${randomUUID().slice(0, 10)}`;
    const signedBy = input.signedBy ?? 'human-boss';
    const bossNote =
      input.bossNote?.trim() ||
      'Probation passed; Formal Offer signed with scoped L2 permissions.';
    const signedAt = new Date().toISOString();

    const croppedOut = role.autonomy.L2.external_write.filter(
      (p) => !validation.normalized.includes(p),
    );

    const auditEvent = this.store.appendAuditEvent({
      event_type: 'FORMAL_OFFER_SIGNED',
      actor: signedBy,
      role_id: role.id,
      worker_id: report.worker_id,
      payload: {
        offer_id: offerId,
        report_id: report.report_id,
        granted_external_write: validation.normalized,
        cropped_permissions: croppedOut,
        locked_approval_required: role.autonomy.L2.approval_required,
        effective_cost_at_hire_usd: report.effective_cost_usd,
        boss_note: bossNote,
      },
    });

    const offer: FormalOfferRecord = {
      offer_id: offerId,
      report_id: report.report_id,
      role_id: role.id,
      worker_id: report.worker_id,
      signed_by: signedBy,
      granted_external_write: validation.normalized,
      locked_approval_required: [...role.autonomy.L2.approval_required],
      effective_cost_at_hire_usd: report.effective_cost_usd,
      boss_note: bossNote,
      status: 'active',
      audit_event_hash: auditEvent.hash,
      signed_at: signedAt,
      revoked_at: null,
    };

    this.store.insertFormalOffer(offer);
    this.store.updateProbationReportStatus(report.report_id, 'offer_signed');
    this.store.updateWorkerState(role.id, report.worker_id, {
      level: 'L2',
      granted_permissions: validation.normalized,
      active_offer_id: offerId,
      consecutive_fails: 0,
    });

    return offer;
  }

  public promoteShadowToIntern(roleId: string, workerId: string): WorkerStateRecord {
    const updated = this.store.updateWorkerState(roleId, workerId, {
      level: 'L1',
      granted_permissions: [],
    });
    this.store.appendAuditEvent({
      event_type: 'WORKER_PROMOTED_TO_L1',
      actor: 'human-boss',
      role_id: roleId,
      worker_id: workerId,
      payload: { new_level: 'L1' },
    });
    return updated;
  }

  public demoteWorker(roleId: string, workerId: string, reason: string): WorkerStateRecord {
    const worker = this.store.getWorker(roleId, workerId);
    if (!worker) {
      throw new Error(`Worker ${workerId} not found in role ${roleId}`);
    }
    if (worker.active_offer_id) {
      this.store.updateOfferStatus(worker.active_offer_id, 'revoked_demoted');
    }

    const updated = this.store.updateWorkerState(roleId, workerId, {
      level: 'L1',
      granted_permissions: [],
      active_offer_id: null,
    });

    this.store.appendAuditEvent({
      event_type: 'WORKER_DEMOTED',
      actor: 'system-governance',
      role_id: roleId,
      worker_id: workerId,
      payload: {
        previous_level: worker.level,
        new_level: 'L1',
        revoked_offer_id: worker.active_offer_id,
        reason,
      },
    });

    return updated;
  }

  public dismissWorker(roleId: string, workerId: string, reason: string): WorkerStateRecord {
    const worker = this.store.getWorker(roleId, workerId);
    if (!worker) {
      throw new Error(`Worker ${workerId} not found in role ${roleId}`);
    }
    if (worker.active_offer_id) {
      this.store.updateOfferStatus(worker.active_offer_id, 'revoked_dismissed');
    }

    const updated = this.store.updateWorkerState(roleId, workerId, {
      level: 'dismissed',
      granted_permissions: [],
      active_offer_id: null,
    });

    this.store.appendAuditEvent({
      event_type: 'WORKER_DISMISSED',
      actor: 'human-boss',
      role_id: roleId,
      worker_id: workerId,
      payload: {
        previous_level: worker.level,
        revoked_offer_id: worker.active_offer_id,
        reason,
      },
    });

    return updated;
  }

  public getRoleMetrics(roleId: string): ProbationMetricsSummary[] {
    const role = this.store.getRole(roleId);
    if (!role) return [];
    return this.store.listWorkers(roleId).map((w) =>
      computeWorkerProbationMetrics(
        role,
        w,
        this.store.listSubmissionsByWorker(roleId, w.worker_id),
      ),
    );
  }
}
