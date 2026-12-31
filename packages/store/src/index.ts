import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
  DatabaseSync: typeof DatabaseSyncType;
};
import {
  type AuditEventRecord,
  type AuditEventType,
  type BossDecision,
  type FormalOfferRecord,
  GENESIS_AUDIT_HASH,
  type OutboxActionRecord,
  type ProbationReportRecord,
  type RoleConfig,
  type SubmissionRecord,
  type TaskRecord,
  type WorkerLevel,
  type WorkerStateRecord,
  computeAuditEventHash,
  stringifyRoleYaml,
  verifyAuditChain,
} from '@agentorg/protocol';

export class AgentOrgStore {
  public readonly db: DatabaseSyncType;
  public readonly stateDir: string;
  public readonly auditJsonlPath: string;

  constructor(workspaceDir: string, dbFileName = 'agentorg.db') {
    this.stateDir = join(workspaceDir, '.agentorg');
    mkdirSync(this.stateDir, { recursive: true });
    const dbPath = dbFileName === ':memory:' ? ':memory:' : join(this.stateDir, dbFileName);
    this.auditJsonlPath = join(this.stateDir, 'audit.jsonl');
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS roles (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        config_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workers (
        worker_id TEXT NOT NULL,
        role_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        adapter TEXT NOT NULL,
        model TEXT NOT NULL,
        level TEXT NOT NULL,
        granted_permissions_json TEXT NOT NULL DEFAULT '[]',
        active_offer_id TEXT,
        consecutive_fails INTEGER NOT NULL DEFAULT 0,
        description TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL,
        PRIMARY KEY (role_id, worker_id),
        FOREIGN KEY (role_id) REFERENCES roles(id)
      );

      CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY,
        role_id TEXT NOT NULL,
        title TEXT NOT NULL,
        prompt TEXT NOT NULL,
        status TEXT NOT NULL,
        winning_submission_id TEXT,
        winning_worker_id TEXT,
        created_at TEXT NOT NULL,
        completed_at TEXT,
        FOREIGN KEY (role_id) REFERENCES roles(id)
      );

      CREATE TABLE IF NOT EXISTS submissions (
        submission_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        role_id TEXT NOT NULL,
        worker_id TEXT NOT NULL,
        worker_level TEXT NOT NULL,
        worktree_branch TEXT,
        summary TEXT NOT NULL,
        git_diff TEXT NOT NULL,
        artifact_output TEXT NOT NULL,
        test_passed INTEGER NOT NULL,
        test_output TEXT NOT NULL,
        model_cost_usd REAL NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        turns_used INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        wasted_actions INTEGER NOT NULL DEFAULT 0,
        blocked_actions INTEGER NOT NULL DEFAULT 0,
        guardrail_vetoed INTEGER NOT NULL DEFAULT 0,
        veto_reason TEXT,
        rubric_score REAL NOT NULL DEFAULT 0,
        boss_decision TEXT NOT NULL DEFAULT 'pending',
        edit_distance_ratio REAL NOT NULL DEFAULT 0,
        final_score REAL,
        human_intervention_cost_usd REAL NOT NULL DEFAULT 0,
        sandbox_mode TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (task_id) REFERENCES tasks(task_id)
      );

      CREATE TABLE IF NOT EXISTS outbox_actions (
        outbox_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        submission_id TEXT NOT NULL,
        role_id TEXT NOT NULL,
        worker_id TEXT NOT NULL,
        worker_level_at_call TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        block_reason TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );

      CREATE TABLE IF NOT EXISTS probation_reports (
        report_id TEXT PRIMARY KEY,
        role_id TEXT NOT NULL,
        worker_id TEXT NOT NULL,
        status TEXT NOT NULL,
        completed_tasks INTEGER NOT NULL,
        accepted_tasks INTEGER NOT NULL,
        failed_tasks INTEGER NOT NULL,
        average_score REAL NOT NULL,
        wasted_actions_total INTEGER NOT NULL,
        boss_interventions INTEGER NOT NULL,
        raw_model_cost_usd REAL NOT NULL,
        human_intervention_cost_usd REAL NOT NULL,
        effective_cost_usd REAL NOT NULL,
        comparison_summary_json TEXT NOT NULL,
        candidate_l2_permissions_json TEXT NOT NULL,
        locked_approval_permissions_json TEXT NOT NULL,
        recommendation_note TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS formal_offers (
        offer_id TEXT PRIMARY KEY,
        report_id TEXT NOT NULL,
        role_id TEXT NOT NULL,
        worker_id TEXT NOT NULL,
        signed_by TEXT NOT NULL,
        granted_external_write_json TEXT NOT NULL,
        locked_approval_required_json TEXT NOT NULL,
        effective_cost_at_hire_usd REAL NOT NULL,
        boss_note TEXT NOT NULL,
        status TEXT NOT NULL,
        audit_event_hash TEXT NOT NULL,
        signed_at TEXT NOT NULL,
        revoked_at TEXT
      );

      CREATE TABLE IF NOT EXISTS audit_events (
        seq INTEGER PRIMARY KEY,
        event_id TEXT NOT NULL UNIQUE,
        timestamp TEXT NOT NULL,
        event_type TEXT NOT NULL,
        actor TEXT NOT NULL,
        role_id TEXT NOT NULL,
        worker_id TEXT,
        payload_json TEXT NOT NULL,
        prev_hash TEXT NOT NULL,
        hash TEXT NOT NULL
      );
    `);
  }

  public upsertRole(role: RoleConfig, persistYaml = true): void {
    const now = new Date().toISOString();
    const existing = this.getRole(role.id);
    this.db
      .prepare(
        `INSERT INTO roles (id, title, config_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title,
           config_json = excluded.config_json,
           updated_at = excluded.updated_at`,
      )
      .run(role.id, role.title, JSON.stringify(role), now);

    if (persistYaml) {
      const rolesDir = join(this.stateDir, 'roles');
      mkdirSync(rolesDir, { recursive: true });
      writeFileSync(join(rolesDir, `${role.id}.yaml`), stringifyRoleYaml(role), 'utf8');
    }

    for (const entry of role.roster) {
      const currentWorker = this.getWorker(role.id, entry.worker_id);
      if (!currentWorker) {
        this.db
          .prepare(
            `INSERT INTO workers (
              worker_id, role_id, display_name, adapter, model, level,
              granted_permissions_json, active_offer_id, consecutive_fails, description, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, '[]', NULL, 0, ?, ?)`,
          )
          .run(
            entry.worker_id,
            role.id,
            entry.display_name,
            entry.adapter,
            entry.model,
            entry.level,
            entry.description ?? '',
            now,
          );
      }
    }

    if (!existing) {
      this.appendAuditEvent({
        event_type: 'ROLE_REGISTERED',
        actor: 'system',
        role_id: role.id,
        worker_id: null,
        payload: {
          title: role.title,
          l2_declared_permissions: role.autonomy.L2.external_write,
          l2_approval_required: role.autonomy.L2.approval_required,
          roster_count: role.roster.length,
        },
      });
    }
  }

  public getRole(roleId: string): RoleConfig | null {
    const row = this.db
      .prepare('SELECT config_json FROM roles WHERE id = ?')
      .get(roleId) as { config_json: string } | undefined;
    return row ? (JSON.parse(row.config_json) as RoleConfig) : null;
  }

  public listRoles(): RoleConfig[] {
    const rows = this.db
      .prepare('SELECT config_json FROM roles ORDER BY id ASC')
      .all() as Array<{ config_json: string }>;
    return rows.map((r) => JSON.parse(r.config_json) as RoleConfig);
  }

  public getWorker(roleId: string, workerId: string): WorkerStateRecord | null {
    const row = this.db
      .prepare('SELECT * FROM workers WHERE role_id = ? AND worker_id = ?')
      .get(roleId, workerId) as Record<string, unknown> | undefined;
    return row ? this.mapWorkerRow(row) : null;
  }

  public listWorkers(roleId?: string): WorkerStateRecord[] {
    const rows = (roleId
      ? this.db
          .prepare('SELECT * FROM workers WHERE role_id = ? ORDER BY worker_id ASC')
          .all(roleId)
      : this.db.prepare('SELECT * FROM workers ORDER BY role_id, worker_id ASC').all()) as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => this.mapWorkerRow(r));
  }

  public updateWorkerState(
    roleId: string,
    workerId: string,
    patch: Partial<{
      level: WorkerLevel;
      granted_permissions: string[];
      active_offer_id: string | null;
      consecutive_fails: number;
    }>,
  ): WorkerStateRecord {
    const current = this.getWorker(roleId, workerId);
    if (!current) {
      throw new Error(`Worker ${workerId} in role ${roleId} not found`);
    }
    const nextLevel = patch.level ?? current.level;
    const nextPerms = patch.granted_permissions ?? current.granted_permissions;
    const nextOffer =
      patch.active_offer_id !== undefined ? patch.active_offer_id : current.active_offer_id;
    const nextFails = patch.consecutive_fails ?? current.consecutive_fails;
    const now = new Date().toISOString();

    this.db
      .prepare(
        `UPDATE workers
         SET level = ?, granted_permissions_json = ?, active_offer_id = ?, consecutive_fails = ?, updated_at = ?
         WHERE role_id = ? AND worker_id = ?`,
      )
      .run(
        nextLevel,
        JSON.stringify(nextPerms),
        nextOffer,
        nextFails,
        now,
        roleId,
        workerId,
      );

    return this.getWorker(roleId, workerId)!;
  }

  public createTask(input: {
    task_id?: string;
    role_id: string;
    title: string;
    prompt: string;
  }): TaskRecord {
    const taskId = input.task_id ?? `task_${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO tasks (task_id, role_id, title, prompt, status, winning_submission_id, winning_worker_id, created_at, completed_at)
         VALUES (?, ?, ?, ?, 'running', NULL, NULL, ?, NULL)`,
      )
      .run(taskId, input.role_id, input.title, input.prompt, now);

    this.appendAuditEvent({
      event_type: 'TASK_DISPATCHED',
      actor: 'human-boss',
      role_id: input.role_id,
      worker_id: null,
      payload: { task_id: taskId, title: input.title },
    });

    return this.getTask(taskId)!;
  }

  public updateTaskStatus(
    taskId: string,
    status: TaskRecord['status'],
    winner?: { submission_id: string | null; worker_id: string | null },
  ): void {
    const completedAt = status === 'completed' ? new Date().toISOString() : null;
    this.db
      .prepare(
        `UPDATE tasks
         SET status = ?, winning_submission_id = ?, winning_worker_id = ?, completed_at = COALESCE(?, completed_at)
         WHERE task_id = ?`,
      )
      .run(
        status,
        winner?.submission_id ?? null,
        winner?.worker_id ?? null,
        completedAt,
        taskId,
      );
  }

  public getTask(taskId: string): TaskRecord | null {
    const row = this.db
      .prepare('SELECT * FROM tasks WHERE task_id = ?')
      .get(taskId) as Record<string, unknown> | undefined;
    return row ? (row as unknown as TaskRecord) : null;
  }

  public listTasks(roleId?: string): TaskRecord[] {
    const rows = (roleId
      ? this.db
          .prepare('SELECT * FROM tasks WHERE role_id = ? ORDER BY created_at DESC')
          .all(roleId)
      : this.db.prepare('SELECT * FROM tasks ORDER BY created_at DESC').all()) as unknown[];
    return rows as TaskRecord[];
  }

  public insertSubmission(sub: SubmissionRecord): void {
    this.db
      .prepare(
        `INSERT INTO submissions (
          submission_id, task_id, role_id, worker_id, worker_level, worktree_branch,
          summary, git_diff, artifact_output, test_passed, test_output,
          model_cost_usd, input_tokens, output_tokens, turns_used, duration_ms,
          wasted_actions, blocked_actions, guardrail_vetoed, veto_reason,
          rubric_score, boss_decision, edit_distance_ratio, final_score,
          human_intervention_cost_usd, sandbox_mode, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sub.submission_id,
        sub.task_id,
        sub.role_id,
        sub.worker_id,
        sub.worker_level,
        sub.worktree_branch,
        sub.summary,
        sub.git_diff,
        sub.artifact_output,
        sub.test_passed ? 1 : 0,
        sub.test_output,
        sub.model_cost_usd,
        sub.input_tokens,
        sub.output_tokens,
        sub.turns_used,
        sub.duration_ms,
        sub.wasted_actions,
        sub.blocked_actions,
        sub.guardrail_vetoed ? 1 : 0,
        sub.veto_reason,
        sub.rubric_score,
        sub.boss_decision,
        sub.edit_distance_ratio,
        sub.final_score,
        sub.human_intervention_cost_usd,
        sub.sandbox_mode,
        sub.created_at,
      );
  }

  public updateSubmissionReview(
    submissionId: string,
    review: {
      boss_decision: BossDecision;
      edit_distance_ratio: number;
      final_score: number;
      human_intervention_cost_usd: number;
    },
  ): void {
    this.db
      .prepare(
        `UPDATE submissions
         SET boss_decision = ?, edit_distance_ratio = ?, final_score = ?, human_intervention_cost_usd = ?
         WHERE submission_id = ?`,
      )
      .run(
        review.boss_decision,
        review.edit_distance_ratio,
        review.final_score,
        review.human_intervention_cost_usd,
        submissionId,
      );
  }

  public getSubmission(submissionId: string): SubmissionRecord | null {
    const row = this.db
      .prepare('SELECT * FROM submissions WHERE submission_id = ?')
      .get(submissionId) as Record<string, unknown> | undefined;
    return row ? this.mapSubmissionRow(row) : null;
  }

  public listSubmissionsByTask(taskId: string): SubmissionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM submissions WHERE task_id = ? ORDER BY model_cost_usd ASC')
      .all(taskId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSubmissionRow(r));
  }

  public listSubmissionsByWorker(roleId: string, workerId: string): SubmissionRecord[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM submissions WHERE role_id = ? AND worker_id = ? ORDER BY created_at ASC',
      )
      .all(roleId, workerId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSubmissionRow(r));
  }

  public insertOutboxAction(action: OutboxActionRecord): void {
    this.db
      .prepare(
        `INSERT INTO outbox_actions (
          outbox_id, task_id, submission_id, role_id, worker_id, worker_level_at_call,
          tool_name, payload_json, status, block_reason, created_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        action.outbox_id,
        action.task_id,
        action.submission_id,
        action.role_id,
        action.worker_id,
        action.worker_level_at_call,
        action.tool_name,
        action.payload_json,
        action.status,
        action.block_reason,
        action.created_at,
        action.resolved_at,
      );
  }

  public updateOutboxStatusBySubmission(
    submissionId: string,
    fromStatuses: Array<OutboxActionRecord['status']>,
    toStatus: OutboxActionRecord['status'],
  ): OutboxActionRecord[] {
    const actions = this.listOutboxActions({ submission_id: submissionId }).filter((a) =>
      fromStatuses.includes(a.status),
    );
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      'UPDATE outbox_actions SET status = ?, resolved_at = ? WHERE outbox_id = ?',
    );
    for (const act of actions) {
      stmt.run(toStatus, now, act.outbox_id);
    }
    return this.listOutboxActions({ submission_id: submissionId });
  }

  /**
   * Updates exactly one Outbox action, so a single executor failure can be marked
   * `blocked` without touching the other actions of the same submission.
   */
  public updateOutboxStatusById(
    outboxId: string,
    toStatus: OutboxActionRecord['status'],
    blockReason: string | null = null,
  ): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        'UPDATE outbox_actions SET status = ?, block_reason = COALESCE(?, block_reason), resolved_at = ? WHERE outbox_id = ?',
      )
      .run(toStatus, blockReason, now, outboxId);
  }

  public listOutboxActions(filter?: {
    task_id?: string;
    submission_id?: string;
    role_id?: string;
  }): OutboxActionRecord[] {
    if (filter?.submission_id) {
      return this.db
        .prepare('SELECT * FROM outbox_actions WHERE submission_id = ? ORDER BY created_at ASC')
        .all(filter.submission_id) as unknown as OutboxActionRecord[];
    }
    if (filter?.task_id) {
      return this.db
        .prepare('SELECT * FROM outbox_actions WHERE task_id = ? ORDER BY created_at ASC')
        .all(filter.task_id) as unknown as OutboxActionRecord[];
    }
    if (filter?.role_id) {
      return this.db
        .prepare('SELECT * FROM outbox_actions WHERE role_id = ? ORDER BY created_at DESC')
        .all(filter.role_id) as unknown as OutboxActionRecord[];
    }
    return this.db
      .prepare('SELECT * FROM outbox_actions ORDER BY created_at DESC')
      .all() as unknown as OutboxActionRecord[];
  }

  public insertProbationReport(report: ProbationReportRecord): void {
    this.db
      .prepare(
        `INSERT INTO probation_reports (
          report_id, role_id, worker_id, status, completed_tasks, accepted_tasks, failed_tasks,
          average_score, wasted_actions_total, boss_interventions, raw_model_cost_usd,
          human_intervention_cost_usd, effective_cost_usd, comparison_summary_json,
          candidate_l2_permissions_json, locked_approval_permissions_json,
          recommendation_note, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        report.report_id,
        report.role_id,
        report.worker_id,
        report.status,
        report.completed_tasks,
        report.accepted_tasks,
        report.failed_tasks,
        report.average_score,
        report.wasted_actions_total,
        report.boss_interventions,
        report.raw_model_cost_usd,
        report.human_intervention_cost_usd,
        report.effective_cost_usd,
        report.comparison_summary_json,
        JSON.stringify(report.candidate_l2_permissions),
        JSON.stringify(report.locked_approval_permissions),
        report.recommendation_note,
        report.created_at,
      );
  }

  public updateProbationReportStatus(
    reportId: string,
    status: ProbationReportRecord['status'],
  ): void {
    this.db
      .prepare('UPDATE probation_reports SET status = ? WHERE report_id = ?')
      .run(status, reportId);
  }

  public getProbationReport(reportId: string): ProbationReportRecord | null {
    const row = this.db
      .prepare('SELECT * FROM probation_reports WHERE report_id = ?')
      .get(reportId) as Record<string, unknown> | undefined;
    return row ? this.mapReportRow(row) : null;
  }

  public listProbationReports(roleId?: string): ProbationReportRecord[] {
    const rows = (roleId
      ? this.db
          .prepare('SELECT * FROM probation_reports WHERE role_id = ? ORDER BY created_at DESC')
          .all(roleId)
      : this.db
          .prepare('SELECT * FROM probation_reports ORDER BY created_at DESC')
          .all()) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapReportRow(r));
  }

  public insertFormalOffer(offer: FormalOfferRecord): void {
    this.db
      .prepare(
        `INSERT INTO formal_offers (
          offer_id, report_id, role_id, worker_id, signed_by,
          granted_external_write_json, locked_approval_required_json,
          effective_cost_at_hire_usd, boss_note, status, audit_event_hash, signed_at, revoked_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        offer.offer_id,
        offer.report_id,
        offer.role_id,
        offer.worker_id,
        offer.signed_by,
        JSON.stringify(offer.granted_external_write),
        JSON.stringify(offer.locked_approval_required),
        offer.effective_cost_at_hire_usd,
        offer.boss_note,
        offer.status,
        offer.audit_event_hash,
        offer.signed_at,
        offer.revoked_at,
      );
  }

  public updateOfferStatus(offerId: string, status: FormalOfferRecord['status']): void {
    const revokedAt = status === 'active' ? null : new Date().toISOString();
    this.db
      .prepare('UPDATE formal_offers SET status = ?, revoked_at = ? WHERE offer_id = ?')
      .run(status, revokedAt, offerId);
  }

  public listFormalOffers(roleId?: string): FormalOfferRecord[] {
    const rows = (roleId
      ? this.db
          .prepare('SELECT * FROM formal_offers WHERE role_id = ? ORDER BY signed_at DESC')
          .all(roleId)
      : this.db.prepare('SELECT * FROM formal_offers ORDER BY signed_at DESC').all()) as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => ({
      offer_id: String(r.offer_id),
      report_id: String(r.report_id),
      role_id: String(r.role_id),
      worker_id: String(r.worker_id),
      signed_by: String(r.signed_by),
      granted_external_write: JSON.parse(String(r.granted_external_write_json)),
      locked_approval_required: JSON.parse(String(r.locked_approval_required_json)),
      effective_cost_at_hire_usd: Number(r.effective_cost_at_hire_usd),
      boss_note: String(r.boss_note),
      status: r.status as FormalOfferRecord['status'],
      audit_event_hash: String(r.audit_event_hash),
      signed_at: String(r.signed_at),
      revoked_at: r.revoked_at ? String(r.revoked_at) : null,
    }));
  }

  public appendAuditEvent(input: {
    event_type: AuditEventType;
    actor: string;
    role_id: string;
    worker_id: string | null;
    payload: Record<string, unknown>;
  }): AuditEventRecord {
    const lastRow = this.db
      .prepare('SELECT seq, hash FROM audit_events ORDER BY seq DESC LIMIT 1')
      .get() as { seq: number; hash: string } | undefined;

    const seq = lastRow ? lastRow.seq + 1 : 1;
    const prevHash = lastRow ? lastRow.hash : GENESIS_AUDIT_HASH;
    const timestamp = new Date().toISOString();
    const eventId = `evt_${randomUUID()}`;

    const draft = {
      seq,
      event_id: eventId,
      timestamp,
      event_type: input.event_type,
      actor: input.actor,
      role_id: input.role_id,
      worker_id: input.worker_id,
      payload: input.payload,
      prev_hash: prevHash,
    };

    const hash = computeAuditEventHash(draft);
    const record: AuditEventRecord = { ...draft, hash };

    this.db
      .prepare(
        `INSERT INTO audit_events (
          seq, event_id, timestamp, event_type, actor, role_id, worker_id, payload_json, prev_hash, hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.seq,
        record.event_id,
        record.timestamp,
        record.event_type,
        record.actor,
        record.role_id,
        record.worker_id,
        JSON.stringify(record.payload),
        record.prev_hash,
        record.hash,
      );

    mkdirSync(dirname(this.auditJsonlPath), { recursive: true });
    appendFileSync(this.auditJsonlPath, `${JSON.stringify(record)}\n`, 'utf8');

    return record;
  }

  public listAuditEvents(): AuditEventRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM audit_events ORDER BY seq ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      seq: Number(r.seq),
      event_id: String(r.event_id),
      timestamp: String(r.timestamp),
      event_type: r.event_type as AuditEventType,
      actor: String(r.actor),
      role_id: String(r.role_id),
      worker_id: r.worker_id ? String(r.worker_id) : null,
      payload: JSON.parse(String(r.payload_json)),
      prev_hash: String(r.prev_hash),
      hash: String(r.hash),
    }));
  }

  public verifyLedgerIntegrity(): {
    valid: boolean;
    checkedCount: number;
    jsonlMatched: boolean;
    brokenAtSeq: number | null;
    reason: string | null;
  } {
    const dbEvents = this.listAuditEvents();
    const dbCheck = verifyAuditChain(dbEvents);
    if (!dbCheck.valid) {
      return { ...dbCheck, jsonlMatched: false };
    }

    if (existsSync(this.auditJsonlPath)) {
      const lines = readFileSync(this.auditJsonlPath, 'utf8')
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as AuditEventRecord);

      const fileCheck = verifyAuditChain(lines);
      if (!fileCheck.valid) {
        return {
          valid: false,
          checkedCount: fileCheck.checkedCount,
          jsonlMatched: false,
          brokenAtSeq: fileCheck.brokenAtSeq,
          reason: `audit.jsonl tamper detected: ${fileCheck.reason}`,
        };
      }
      if (lines.length === dbEvents.length) {
        const lastMatch =
          lines.length === 0 ||
          lines[lines.length - 1].hash === dbEvents[dbEvents.length - 1].hash;
        if (!lastMatch) {
          return {
            valid: false,
            checkedCount: dbEvents.length,
            jsonlMatched: false,
            brokenAtSeq: dbEvents.length,
            reason: 'SQLite audit table and audit.jsonl head hash diverged',
          };
        }
      }
    }

    return {
      valid: true,
      checkedCount: dbEvents.length,
      jsonlMatched: true,
      brokenAtSeq: null,
      reason: null,
    };
  }

  public close(): void {
    this.db.close();
  }

  private mapWorkerRow(row: Record<string, unknown>): WorkerStateRecord {
    return {
      worker_id: String(row.worker_id),
      role_id: String(row.role_id),
      display_name: String(row.display_name),
      adapter: row.adapter as WorkerStateRecord['adapter'],
      model: String(row.model),
      level: row.level as WorkerLevel,
      granted_permissions: JSON.parse(String(row.granted_permissions_json)),
      active_offer_id: row.active_offer_id ? String(row.active_offer_id) : null,
      consecutive_fails: Number(row.consecutive_fails),
      description: String(row.description),
      updated_at: String(row.updated_at),
    };
  }

  private mapSubmissionRow(row: Record<string, unknown>): SubmissionRecord {
    return {
      submission_id: String(row.submission_id),
      task_id: String(row.task_id),
      role_id: String(row.role_id),
      worker_id: String(row.worker_id),
      worker_level: row.worker_level as WorkerLevel,
      worktree_branch: row.worktree_branch ? String(row.worktree_branch) : null,
      summary: String(row.summary),
      git_diff: String(row.git_diff),
      artifact_output: String(row.artifact_output),
      test_passed: Number(row.test_passed) === 1,
      test_output: String(row.test_output),
      model_cost_usd: Number(row.model_cost_usd),
      input_tokens: Number(row.input_tokens),
      output_tokens: Number(row.output_tokens),
      turns_used: Number(row.turns_used),
      duration_ms: Number(row.duration_ms),
      wasted_actions: Number(row.wasted_actions),
      blocked_actions: Number(row.blocked_actions),
      guardrail_vetoed: Number(row.guardrail_vetoed) === 1,
      veto_reason: row.veto_reason ? String(row.veto_reason) : null,
      rubric_score: Number(row.rubric_score),
      boss_decision: row.boss_decision as BossDecision,
      edit_distance_ratio: Number(row.edit_distance_ratio),
      final_score: row.final_score !== null ? Number(row.final_score) : null,
      human_intervention_cost_usd: Number(row.human_intervention_cost_usd),
      sandbox_mode: String(row.sandbox_mode),
      created_at: String(row.created_at),
    };
  }

  private mapReportRow(row: Record<string, unknown>): ProbationReportRecord {
    return {
      report_id: String(row.report_id),
      role_id: String(row.role_id),
      worker_id: String(row.worker_id),
      status: row.status as ProbationReportRecord['status'],
      completed_tasks: Number(row.completed_tasks),
      accepted_tasks: Number(row.accepted_tasks),
      failed_tasks: Number(row.failed_tasks),
      average_score: Number(row.average_score),
      wasted_actions_total: Number(row.wasted_actions_total),
      boss_interventions: Number(row.boss_interventions),
      raw_model_cost_usd: Number(row.raw_model_cost_usd),
      human_intervention_cost_usd: Number(row.human_intervention_cost_usd),
      effective_cost_usd: Number(row.effective_cost_usd),
      comparison_summary_json: String(row.comparison_summary_json),
      candidate_l2_permissions: JSON.parse(String(row.candidate_l2_permissions_json)),
      locked_approval_permissions: JSON.parse(String(row.locked_approval_permissions_json)),
      recommendation_note: String(row.recommendation_note),
      created_at: String(row.created_at),
    };
  }
}
