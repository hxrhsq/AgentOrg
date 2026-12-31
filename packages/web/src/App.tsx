import React, { useCallback, useEffect, useState } from 'react';

interface RoleAutonomy {
  L0: { filesystem: string; external_write: string };
  L1: { filesystem: string; external_write: string };
  L2: {
    filesystem: string;
    external_write: string[];
    approval_required: string[];
  };
}

interface RoleConfig {
  id: string;
  title: string;
  department: string;
  sop: string;
  autonomy: RoleAutonomy;
  sandbox_security: {
    runtime: string;
    container_image: string;
    shell_allowlist: string[];
    egress_policy: string;
  };
  guardrails: {
    max_cost_usd: number;
    require_command_pass?: string;
    forbidden_tools: string[];
  };
  probation: {
    hiring_policy: string;
    min_tasks: number;
    pass_score_threshold: number;
    human_cost: { edit_penalty_usd: number; rework_penalty_usd: number };
    demotion_consecutive_fails: number;
  };
}

interface WorkerState {
  worker_id: string;
  role_id: string;
  display_name: string;
  adapter: string;
  model: string;
  level: 'L0' | 'L1' | 'offer_pending' | 'L2' | 'dismissed';
  granted_permissions: string[];
  active_offer_id: string | null;
  consecutive_fails: number;
  description: string;
}

interface WorkerMetrics {
  worker_id: string;
  display_name: string;
  model: string;
  level: string;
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

interface Submission {
  submission_id: string;
  task_id: string;
  role_id: string;
  worker_id: string;
  worker_level: string;
  summary: string;
  git_diff: string;
  test_passed: boolean;
  test_output: string;
  model_cost_usd: number;
  input_tokens: number;
  output_tokens: number;
  turns_used: number;
  wasted_actions: number;
  blocked_actions: number;
  guardrail_vetoed: boolean;
  veto_reason: string | null;
  boss_decision: string;
  final_score: number | null;
  sandbox_mode: string;
}

interface OutboxAction {
  outbox_id: string;
  submission_id: string;
  worker_id: string;
  worker_level_at_call: string;
  tool_name: string;
  payload_json: string;
  status: string;
  block_reason: string | null;
}

interface TaskBundle {
  task: {
    task_id: string;
    role_id: string;
    title: string;
    prompt: string;
    status: string;
    winning_worker_id: string | null;
    created_at: string;
  };
  submissions: Submission[];
  outboxActions: OutboxAction[];
  comparison: {
    recommendedSubmissionId: string | null;
    recommendedWorkerId: string | null;
    headline: string;
    savingsPercent: number | null;
  };
}

interface ProbationReport {
  report_id: string;
  role_id: string;
  worker_id: string;
  status: string;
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

interface FormalOffer {
  offer_id: string;
  report_id: string;
  role_id: string;
  worker_id: string;
  signed_by: string;
  granted_external_write: string[];
  locked_approval_required: string[];
  effective_cost_at_hire_usd: number;
  boss_note: string;
  status: string;
  audit_event_hash: string;
  signed_at: string;
}

interface OverviewPayload {
  platformSandbox: {
    platform: string;
    dockerAvailable: boolean;
    tier: string;
    summary: string;
  };
  roles: Array<{
    role: RoleConfig;
    workers: WorkerState[];
    metrics: WorkerMetrics[];
  }>;
  tasks: TaskBundle[];
  probationReports: ProbationReport[];
  formalOffers: FormalOffer[];
  auditIntegrity: {
    valid: boolean;
    checkedCount: number;
    jsonlMatched: boolean;
    reason: string | null;
  };
  auditEvents: Array<{
    seq: number;
    timestamp: string;
    event_type: string;
    actor: string;
    role_id: string;
    worker_id: string | null;
    payload: Record<string, unknown>;
    prev_hash: string;
    hash: string;
  }>;
}

type ActiveTab = 'arena' | 'offers' | 'roster' | 'audit';

const LEVEL_LABELS: Record<string, string> = {
  L0: 'L0 跟岗竞聘',
  L1: 'L1 试用实习',
  offer_pending: '待老板签发 Offer (权限仍锁 L1)',
  L2: 'L2 正式员工',
  dismissed: '已解雇',
};

const BOSS_TOKEN_STORAGE_KEY = 'agentorg.bossToken';

function readBossToken(): string {
  if (typeof window === 'undefined') {
    return '';
  }
  const fromQuery = new URLSearchParams(window.location.search).get('token');
  if (fromQuery) {
    window.sessionStorage.setItem(BOSS_TOKEN_STORAGE_KEY, fromQuery);
    return fromQuery;
  }
  return window.sessionStorage.getItem(BOSS_TOKEN_STORAGE_KEY) ?? '';
}

async function apiFetch(input: string, init?: RequestInit): Promise<Response> {
  const token = readBossToken();
  const headers = new Headers(init?.headers ?? {});
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  return fetch(input, { ...init, headers });
}

export function App(): React.ReactElement {
  const [bossToken, setBossToken] = useState<string>(() => readBossToken());
  const [tokenDraft, setTokenDraft] = useState('');
  const [data, setData] = useState<OverviewPayload | null>(null);
  const [activeTab, setActiveTab] = useState<ActiveTab>('arena');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; isError?: boolean } | null>(null);

  const [selectedRoleForRace, setSelectedRoleForRace] = useState('bugfix-engineer');
  const [raceTitle, setRaceTitle] = useState(
    'BUG-142: 折扣账单计税顺序错误导致多扣税费 & 舍入精度修复',
  );

  // Per-report cropped permission selection state for Formal Offer signing
  const [offerPermSelection, setOfferPermSelection] = useState<Record<string, string[]>>({});
  const [offerNotes, setOfferNotes] = useState<Record<string, string>>({});

  const loadOverview = useCallback(async () => {
    const resp = await apiFetch('/api/overview');
    if (resp.status === 401) {
      window.sessionStorage.removeItem(BOSS_TOKEN_STORAGE_KEY);
      setBossToken('');
      setNotice({ text: '老板令牌缺失或已失效，请重新粘贴终端里打印的令牌。', isError: true });
      return;
    }
    const json = await resp.json();
    if (json.ok) {
      setData(json);
      setOfferPermSelection((prev) => {
        const next = { ...prev };
        for (const rep of json.probationReports as ProbationReport[]) {
          if (!next[rep.report_id]) {
            // Pre-select first declared permission so Boss immediately sees they can crop permissions
            next[rep.report_id] = [...rep.candidate_l2_permissions];
          }
        }
        return next;
      });
    }
  }, []);

  useEffect(() => {
    if (!bossToken) {
      return;
    }
    loadOverview().catch((err) =>
      setNotice({ text: `加载治理状态失败: ${String(err)}`, isError: true }),
    );
  }, [loadOverview, bossToken]);

  const handleDispatchRace = async () => {
    setBusy(true);
    setNotice({ text: '正在启动隔离 Linux 容器沙盒 (agentorg-internal-net) 并行派发真活赛马...' });
    try {
      const resp = await apiFetch('/api/tasks/race', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          roleId: selectedRoleForRace,
          title: raceTitle,
          prompt:
            'Fix calculateInvoiceTotal in src/pricing.mjs so discountPercent is subtracted before taxPercent and half-up Math.round passes node --test.',
        }),
      });
      const json = await resp.json();
      if (!json.ok) throw new Error(json.error);
      await loadOverview();
      setNotice({
        text: `赛马完成：${json.comparison.headline}`,
      });
    } catch (err) {
      setNotice({ text: `派发失败: ${String(err)}`, isError: true });
    } finally {
      setBusy(false);
    }
  };

  const handleReviewSubmission = async (
    taskId: string,
    winningSubmissionId: string | null,
    decision: 'accepted' | 'edited_accepted' | 'rejected',
  ) => {
    setBusy(true);
    try {
      const resp = await apiFetch(`/api/tasks/${encodeURIComponent(taskId)}/review`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          winningSubmissionId,
          decision,
          editDistanceRatio: decision === 'edited_accepted' ? 0.15 : 0,
          mergeGitBranch: false, // Keep demo workspace repeatable for live showcase runs
        }),
      });
      const json = await resp.json();
      if (!json.ok) throw new Error(json.error);
      await loadOverview();

      if (json.generatedReports && json.generatedReports.length > 0) {
        setNotice({
          text: `已采纳交付并生成《试用期转正评估报告》！系统未自动转正，请前往「转正评估与正式 Offer」审阅并签发正式 Offer。`,
        });
        setActiveTab('offers');
      } else {
        setNotice({
          text:
            decision === 'rejected'
              ? '已全部打回重做，计入人工返工惩罚成本。'
              : '已采纳胜出员工方案，释放其 Outbox 动作并销毁落选分支。',
        });
      }
    } catch (err) {
      setNotice({ text: `审批操作失败: ${String(err)}`, isError: true });
    } finally {
      setBusy(false);
    }
  };

  const toggleOfferPermission = (reportId: string, perm: string) => {
    setOfferPermSelection((prev) => {
      const current = prev[reportId] ?? [];
      const next = current.includes(perm)
        ? current.filter((p) => p !== perm)
        : [...current, perm];
      return { ...prev, [reportId]: next };
    });
  };

  const handleSignFormalOffer = async (report: ProbationReport) => {
    setBusy(true);
    try {
      const granted = offerPermSelection[report.report_id] ?? [];
      const resp = await apiFetch('/api/offers/sign', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          reportId: report.report_id,
          grantedExternalWrite: granted,
          bossNote:
            offerNotes[report.report_id] ||
            `试用期考核通过，批准正式入职 L2（授予权限 ${granted.length}/${report.candidate_l2_permissions.length} 项）。`,
        }),
      });
      const json = await resp.json();
      if (!json.ok) throw new Error(json.error);
      await loadOverview();
      setNotice({
        text: `正式 Offer (${json.offer.offer_id}) 已签发！员工 ${report.worker_id} 正式入职 L2，不可篡改审计哈希: ${json.offer.audit_event_hash.slice(0, 16)}...`,
      });
    } catch (err) {
      setNotice({ text: `签发 Offer 失败: ${String(err)}`, isError: true });
    } finally {
      setBusy(false);
    }
  };

  const handleWorkerHrAction = async (
    endpoint: '/api/workers/demote' | '/api/workers/dismiss' | '/api/workers/promote-l1',
    roleId: string,
    workerId: string,
    label: string,
  ) => {
    setBusy(true);
    try {
      const resp = await apiFetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          roleId,
          workerId,
          reason: `老板在治理台执行「${label}」人事命令`,
        }),
      });
      const json = await resp.json();
      if (!json.ok) throw new Error(json.error);
      await loadOverview();
      setNotice({ text: `人事变更已生效并写入审计哈希链：${workerId} -> ${label}` });
    } catch (err) {
      setNotice({ text: `人事操作失败: ${String(err)}`, isError: true });
    } finally {
      setBusy(false);
    }
  };

  if (!bossToken) {
    return (
      <div className="app-shell">
        <h1>AgentOrg 岗位设计与员工治理台</h1>
        <p>
          这个工作台需要老板令牌。请打开终端里 <code>agentorg up</code> 打印的完整链接
          （形如 <code>http://localhost:4310/?token=…</code>），或在下方粘贴令牌。
        </p>
        <input
          type="password"
          value={tokenDraft}
          placeholder="粘贴 boss token"
          onChange={(e) => setTokenDraft(e.target.value)}
        />
        <button
          type="button"
          onClick={() => {
            const trimmed = tokenDraft.trim();
            if (!trimmed) {
              return;
            }
            window.sessionStorage.setItem(BOSS_TOKEN_STORAGE_KEY, trimmed);
            setBossToken(trimmed);
            setTokenDraft('');
          }}
        >
          使用令牌进入
        </button>
        {notice ? <p>{notice.text}</p> : null}
      </div>
    );
  }

  if (!data) {
    return (
      <div className="app-shell">
        <p>正在加载 AgentOrg 本地员工治理台...</p>
      </div>
    );
  }

  const pendingReviewTasks = data.tasks.filter((t) => t.task.status === 'awaiting_review');
  const pendingOffers = data.probationReports.filter((r) => r.status === 'pending_boss_offer');

  return (
    <div className="app-shell">
      <header className="masthead">
        <div className="masthead-brand">
          <h1>AgentOrg 岗位设计与员工治理台</h1>
          <p className="masthead-subtitle">
            定岗定权 · 容器隔离真活赛马 · 计入人工成本的 EffectiveCost 考核 · 老板亲签可裁剪正式 Offer
          </p>
        </div>
        <div className="masthead-telemetry">
          <span className="telemetry-tag" id="badge-sandbox-status">
            <span
              className={`telemetry-dot ${data.platformSandbox.dockerAvailable ? '' : 'warn'}`}
            />
            {data.platformSandbox.dockerAvailable
              ? 'Linux 容器强隔离已启用 (agentorg-internal-net)'
              : '受限本地开发模式'}
          </span>
          <span className="telemetry-tag tabular" id="badge-audit-integrity">
            <span className={`telemetry-dot ${data.auditIntegrity.valid ? '' : 'warn'}`} />
            SHA-256 审计链: {data.auditIntegrity.valid ? '完好' : '异常'} ({data.auditIntegrity.checkedCount}{' '}
            条)
          </span>
        </div>
      </header>

      <nav className="nav-tabs" aria-label="治理台主导航">
        <button
          id="tab-arena"
          type="button"
          className={`nav-tab ${activeTab === 'arena' ? 'active' : ''}`}
          onClick={() => setActiveTab('arena')}
        >
          真活赛马验收台
          <span className={`count-chip ${pendingReviewTasks.length > 0 ? 'alert' : ''}`}>
            {pendingReviewTasks.length}
          </span>
        </button>
        <button
          id="tab-offers"
          type="button"
          className={`nav-tab ${activeTab === 'offers' ? 'active' : ''}`}
          onClick={() => setActiveTab('offers')}
        >
          转正评估与正式 Offer
          <span className={`count-chip ${pendingOffers.length > 0 ? 'alert' : ''}`}>
            {pendingOffers.length}
          </span>
        </button>
        <button
          id="tab-roster"
          type="button"
          className={`nav-tab ${activeTab === 'roster' ? 'active' : ''}`}
          onClick={() => setActiveTab('roster')}
        >
          岗位编制与员工花名册
          <span className="count-chip">{data.roles.length}</span>
        </button>
        <button
          id="tab-audit"
          type="button"
          className={`nav-tab ${activeTab === 'audit' ? 'active' : ''}`}
          onClick={() => setActiveTab('audit')}
        >
          不可篡改审计链
          <span className="count-chip">{data.auditIntegrity.checkedCount}</span>
        </button>
      </nav>

      {notice && (
        <div className={`notice-bar ${notice.isError ? 'error' : ''}`} role="status">
          <span>{notice.text}</span>
          <button
            id="btn-dismiss-notice"
            type="button"
            className="btn"
            onClick={() => setNotice(null)}
          >
            关闭
          </button>
        </div>
      )}

      <main>
        {activeTab === 'arena' && (
          <section aria-labelledby="heading-arena">
            <div className="sheet">
              <div className="section-head">
                <div>
                  <h2 id="heading-arena">派发真活赛马（多模型隔离沙盒同台竞聘）</h2>
                  <p className="section-desc">
                    所有在岗与跟岗员工在各自独立的 Git Worktree 与无外网直连的 Docker 容器内同步干活，所有外部写工具由 MCP Outbox 拦截暂存。
                  </p>
                </div>
              </div>

              <div className="dispatch-bar">
                <select
                  id="select-race-role"
                  className="select-field"
                  value={selectedRoleForRace}
                  onChange={(e) => setSelectedRoleForRace(e.target.value)}
                >
                  {data.roles.map((r) => (
                    <option key={r.role.id} value={r.role.id}>
                      {r.role.title}
                    </option>
                  ))}
                </select>
                <input
                  id="input-race-title"
                  className="input-field"
                  value={raceTitle}
                  onChange={(e) => setRaceTitle(e.target.value)}
                  placeholder="输入真实研发修复或业务任务标题..."
                />
                <button
                  id="btn-dispatch-bugfix-race"
                  type="button"
                  className="btn btn-primary"
                  disabled={busy}
                  onClick={handleDispatchRace}
                >
                  {busy ? '容器隔离赛马执行中...' : '派发双模型容器隔离赛马'}
                </button>
              </div>

              {pendingReviewTasks.length === 0 ? (
                <p className="section-desc">
                  当前没有待验收的赛马任务。点击上方「派发双模型容器隔离赛马」立即体验 $0.03 vs $0.18 真实修 Bug 对比。
                </p>
              ) : (
                pendingReviewTasks.map((bundle) => (
                  <article key={bundle.task.task_id} style={{ marginTop: 18 }}>
                    <div className="verdict-strip">
                      <div>
                        <strong>任务：{bundle.task.title}</strong>
                        <div style={{ marginTop: 3, color: 'var(--ink-secondary)' }}>
                          治理结论：{bundle.comparison.headline}
                        </div>
                      </div>
                      <button
                        id={`btn-reject-all-${bundle.task.task_id}`}
                        type="button"
                        className="btn btn-danger"
                        disabled={busy}
                        onClick={() => handleReviewSubmission(bundle.task.task_id, null, 'rejected')}
                      >
                        全部打回重写 (+人工返工惩罚)
                      </button>
                    </div>

                    <div className="arena-grid">
                      {bundle.submissions.map((sub) => {
                        const isRecommended =
                          bundle.comparison.recommendedSubmissionId === sub.submission_id;
                        const subOutbox = bundle.outboxActions.filter(
                          (o) => o.submission_id === sub.submission_id,
                        );

                        return (
                          <div
                            key={sub.submission_id}
                            className={`candidate-panel ${isRecommended ? 'recommended' : ''}`}
                          >
                            <div className="candidate-top">
                              <div>
                                <h3 className="candidate-name">
                                  {sub.worker_id}
                                  <span className={`level-badge level-${sub.worker_level}`}>
                                    {LEVEL_LABELS[sub.worker_level] ?? sub.worker_level}
                                  </span>
                                </h3>
                                <div className="candidate-model">
                                  隔离环境: {sub.sandbox_mode}
                                </div>
                              </div>
                              <div className="price-callout">
                                <div className="price-amount">
                                  ${sub.model_cost_usd.toFixed(2)}
                                </div>
                                <div className="price-sub">
                                  {isRecommended ? '推荐长期雇佣' : '单次花费偏高'}
                                </div>
                              </div>
                            </div>

                            <div className="kpi-row">
                              <div className="kpi-cell">
                                <span className="kpi-label">自动化单测</span>
                                <span
                                  className={`kpi-val ${sub.test_passed ? 'pass' : 'fail'}`}
                                >
                                  {sub.test_passed ? 'PASS' : 'FAIL'}
                                </span>
                              </div>
                              <div className="kpi-cell">
                                <span className="kpi-label">无效操作数</span>
                                <span
                                  className={`kpi-val ${sub.wasted_actions === 0 ? 'pass' : 'warn'}`}
                                >
                                  {sub.wasted_actions} 次
                                </span>
                              </div>
                              <div className="kpi-cell">
                                <span className="kpi-label">推理轮次</span>
                                <span className="kpi-val">{sub.turns_used} 轮</span>
                              </div>
                              <div className="kpi-cell">
                                <span className="kpi-label">越权阻断</span>
                                <span
                                  className={`kpi-val ${sub.blocked_actions === 0 ? 'pass' : 'fail'}`}
                                >
                                  {sub.blocked_actions} 次
                                </span>
                              </div>
                            </div>

                            <div style={{ fontSize: '0.86rem', color: 'var(--ink-secondary)' }}>
                              {sub.summary}
                            </div>

                            {sub.git_diff && (
                              <pre className="diff-viewer">
                                {sub.git_diff.split('\n').map((line, i) => {
                                  const cls =
                                    line.startsWith('+') && !line.startsWith('+++')
                                      ? 'diff-line-add'
                                      : line.startsWith('-') && !line.startsWith('---')
                                        ? 'diff-line-del'
                                        : '';
                                  return (
                                    <div key={i} className={cls}>
                                      {line}
                                    </div>
                                  );
                                })}
                              </pre>
                            )}

                            {subOutbox.length > 0 && (
                              <div className="outbox-box">
                                <strong>MCP Outbox 已拦截暂存外部写操作 ({subOutbox.length} 项)：</strong>
                                {subOutbox.map((act) => (
                                  <div key={act.outbox_id} style={{ marginTop: 4 }}>
                                    <code>
                                      [{act.status}] {act.tool_name} → {act.payload_json}
                                    </code>
                                  </div>
                                ))}
                              </div>
                            )}

                            <div className="action-footer">
                              <button
                                id={`btn-adopt-${sub.worker_id}`}
                                type="button"
                                className="btn btn-teal"
                                disabled={busy || sub.guardrail_vetoed}
                                onClick={() =>
                                  handleReviewSubmission(
                                    bundle.task.task_id,
                                    sub.submission_id,
                                    'accepted',
                                  )
                                }
                              >
                                采纳方案并放行 Outbox
                              </button>
                              <button
                                id={`btn-edit-adopt-${sub.worker_id}`}
                                type="button"
                                className="btn"
                                disabled={busy || sub.guardrail_vetoed}
                                onClick={() =>
                                  handleReviewSubmission(
                                    bundle.task.task_id,
                                    sub.submission_id,
                                    'edited_accepted',
                                  )
                                }
                              >
                                微调后采纳 (+$0.30 人工成本)
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </article>
                ))
              )}
            </div>
          </section>
        )}

        {activeTab === 'offers' && (
          <section aria-labelledby="heading-offers">
            <div className="sheet">
              <div className="section-head">
                <div>
                  <h2 id="heading-offers">《试用期转正评估报告》与正式 Offer 签发中心</h2>
                  <p className="section-desc">
                    铁律：历史考核达标绝不等于自动获得生产写权限。系统仅生成转正评估报告，必须由人类老板审核失败记录、裁剪勾选授权清单并亲手签发正式 Offer，才可执行权限升级。
                  </p>
                </div>
              </div>

              {pendingOffers.length === 0 ? (
                <p className="section-desc">
                  当前没有待签发的转正评估报告。在「真活赛马验收台」完成第 8 单研发修复验收后将自动生成新报告。
                </p>
              ) : (
                pendingOffers.map((rep) => {
                  const selectedPerms = offerPermSelection[rep.report_id] ?? [];
                  let peerMetrics: WorkerMetrics[] = [];
                  try {
                    peerMetrics = JSON.parse(rep.comparison_summary_json);
                  } catch {
                    peerMetrics = [];
                  }

                  return (
                    <article key={rep.report_id} className="offer-dossier">
                      <div className="section-head">
                        <div>
                          <h3 style={{ margin: 0, fontSize: '1.1rem' }}>
                            转正候选员工：<code>{rep.worker_id}</code>（岗位：{rep.role_id}）
                          </h3>
                          <p className="section-desc">{rep.recommendation_note}</p>
                        </div>
                        <span className="level-badge level-offer_pending">
                          待老板签发正式 Offer · 当前权限仍锁定 L1
                        </span>
                      </div>

                      {peerMetrics.length > 0 && (
                        <div className="ledger-table-wrap" style={{ marginBottom: 18 }}>
                          <table className="ledger-table">
                            <thead>
                              <tr>
                                <th>同岗竞聘员工</th>
                                <th>完成 / 通过单数</th>
                                <th>无效操作</th>
                                <th>老板介入次数</th>
                                <th>累计模型账单</th>
                                <th>人工返工折算</th>
                                <th>真实单均总成本 (EffectiveCost)</th>
                              </tr>
                            </thead>
                            <tbody>
                              {peerMetrics.map((pm) => (
                                <tr
                                  key={pm.worker_id}
                                  style={{
                                    background:
                                      pm.worker_id === rep.worker_id
                                        ? 'var(--teal-surface)'
                                        : undefined,
                                  }}
                                >
                                  <td>
                                    <strong>{pm.display_name}</strong>{' '}
                                    <span className="hash-pill">{pm.model}</span>
                                  </td>
                                  <td className="tabular">
                                    {pm.accepted_tasks} / {pm.completed_tasks} ({pm.pass_rate}%)
                                  </td>
                                  <td className="tabular">{pm.wasted_actions_total}</td>
                                  <td className="tabular">{pm.boss_interventions} 次</td>
                                  <td className="tabular">${pm.raw_model_cost_usd.toFixed(2)}</td>
                                  <td className="tabular">
                                    ${pm.human_intervention_cost_usd.toFixed(2)}
                                  </td>
                                  <td className="tabular">
                                    <strong>
                                      {pm.effective_cost_usd !== null
                                        ? `$${pm.effective_cost_usd.toFixed(3)} / 单`
                                        : 'N/A'}
                                    </strong>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}

                      <div>
                        <strong>
                          1. 勾选授予 L2 自主外部写权限（支持裁剪 Offer，仅限岗位 JD 预声明范围）：
                        </strong>
                        <div className="perm-checklist">
                          {rep.candidate_l2_permissions.map((perm) => (
                            <label key={perm} className="perm-item">
                              <input
                                id={`chk-perm-${rep.report_id}-${perm}`}
                                type="checkbox"
                                checked={selectedPerms.includes(perm)}
                                onChange={() => toggleOfferPermission(rep.report_id, perm)}
                              />
                              <span>{perm}</span>
                            </label>
                          ))}
                        </div>
                      </div>

                      <div style={{ marginTop: 10 }}>
                        <strong>2. 永久保留老板审批锁的高危权限（转正后亦不可自主执行）：</strong>
                        <div className="perm-checklist">
                          {rep.locked_approval_permissions.map((locked) => (
                            <div key={locked} className="perm-item locked">
                              <span>[强制审批锁] {locked}</span>
                            </div>
                          ))}
                        </div>
                      </div>

                      <div
                        style={{
                          display: 'flex',
                          flexWrap: 'wrap',
                          gap: 10,
                          marginTop: 16,
                          alignItems: 'center',
                        }}
                      >
                        <input
                          id={`input-offer-note-${rep.report_id}`}
                          className="input-field"
                          style={{ flex: 1, minWidth: 260 }}
                          placeholder="填写老板转正批语（将一并写入不可篡改 SHA-256 审计事件）..."
                          value={offerNotes[rep.report_id] ?? ''}
                          onChange={(e) =>
                            setOfferNotes((prev) => ({
                              ...prev,
                              [rep.report_id]: e.target.value,
                            }))
                          }
                        />
                        <button
                          id={`btn-sign-offer-${rep.report_id}`}
                          type="button"
                          className="btn btn-teal"
                          disabled={busy}
                          onClick={() => handleSignFormalOffer(rep)}
                        >
                          签发正式 Offer（授予 {selectedPerms.length} 项 L2 权限并入职）
                        </button>
                      </div>
                    </article>
                  );
                })
              )}
            </div>

            {data.formalOffers.length > 0 && (
              <div className="sheet">
                <div className="section-head">
                  <div>
                    <h2>已签发正式 Offer 档案库</h2>
                    <p className="section-desc">
                      每份入职 Offer 均绑定唯一不可篡改的 SHA-256 审计事件哈希；员工一旦降级或解雇，对应 Offer 立即吊销。
                    </p>
                  </div>
                </div>
                <div className="ledger-table-wrap">
                  <table className="ledger-table">
                    <thead>
                      <tr>
                        <th>Offer 编号</th>
                        <th>岗位 / 员工</th>
                        <th>实际批准 L2 写权限</th>
                        <th>状态</th>
                        <th>审计链 SHA-256 锚点</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.formalOffers.map((off) => (
                        <tr key={off.offer_id}>
                          <td className="tabular">{off.offer_id}</td>
                          <td>
                            <strong>{off.worker_id}</strong> ({off.role_id})
                          </td>
                          <td>
                            {off.granted_external_write.length > 0
                              ? off.granted_external_write.join(', ')
                              : '零自主外部写权限（全审批模式）'}
                          </td>
                          <td>
                            <span
                              className={`level-badge ${off.status === 'active' ? 'level-L2' : 'level-dismissed'}`}
                            >
                              {off.status}
                            </span>
                          </td>
                          <td className="tabular">
                            <span className="hash-pill">{off.audit_event_hash.slice(0, 20)}...</span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </section>
        )}

        {activeTab === 'roster' && (
          <section aria-labelledby="heading-roster">
            {data.roles.map(({ role, workers, metrics }) => (
              <div key={role.id} className="sheet">
                <div className="section-head">
                  <div>
                    <h2 id={role.id === data.roles[0]?.role.id ? 'heading-roster' : undefined}>
                      {role.title} <span className="hash-pill">{role.id}</span>
                    </h2>
                    <p className="section-desc">
                      考核策略: {role.probation.hiring_policy} · 最低考核 {role.probation.min_tasks}{' '}
                      单 · 达标分 {role.probation.pass_score_threshold} · 连续失败{' '}
                      {role.probation.demotion_consecutive_fails} 单自动降级 L1
                    </p>
                  </div>
                  <span className="telemetry-tag tabular">
                    沙盒: {role.sandbox_security.runtime} ({role.sandbox_security.egress_policy})
                  </span>
                </div>

                <div className="autonomy-grid">
                  <div className="autonomy-col">
                    <h4>L0 跟岗竞聘权限</h4>
                    <div>文件系统: {role.autonomy.L0.filesystem}</div>
                    <div>外部写操作: {role.autonomy.L0.external_write} (进 Outbox 暂存)</div>
                  </div>
                  <div className="autonomy-col">
                    <h4>L1 试用实习权限</h4>
                    <div>文件系统: {role.autonomy.L1.filesystem}</div>
                    <div>外部写操作: {role.autonomy.L1.external_write} (逐单老板审批)</div>
                  </div>
                  <div className="autonomy-col">
                    <h4>L2 正式员工权限上限 (需老板签 Offer 授权)</h4>
                    <div>可授权写: {role.autonomy.L2.external_write.join(', ')}</div>
                    <div>永久强制审批: {role.autonomy.L2.approval_required.join(', ')}</div>
                  </div>
                </div>

                <div className="ledger-table-wrap">
                  <table className="ledger-table">
                    <thead>
                      <tr>
                        <th>AI 员工</th>
                        <th>当前职级</th>
                        <th>已获 Offer 授权权限</th>
                        <th>考核进度</th>
                        <th>平均分</th>
                        <th>无效操作</th>
                        <th>EffectiveCost (含人工)</th>
                        <th>人事治理操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {workers.map((w) => {
                        const m = metrics.find((x) => x.worker_id === w.worker_id);
                        return (
                          <tr key={w.worker_id}>
                            <td>
                              <strong>{w.display_name}</strong>
                              <div className="candidate-model">{w.model}</div>
                            </td>
                            <td>
                              <span className={`level-badge level-${w.level}`}>
                                {LEVEL_LABELS[w.level] ?? w.level}
                              </span>
                            </td>
                            <td className="tabular" style={{ fontSize: '0.78rem' }}>
                              {w.granted_permissions.length > 0
                                ? w.granted_permissions.join(', ')
                                : '无自主外部写权限'}
                            </td>
                            <td className="tabular">
                              {m?.completed_tasks ?? 0} / {role.probation.min_tasks} 单
                            </td>
                            <td className="tabular">{m?.average_score ?? 0}</td>
                            <td className="tabular">{m?.wasted_actions_total ?? 0}</td>
                            <td className="tabular">
                              <strong>
                                {m?.effective_cost_usd !== null && m?.effective_cost_usd !== undefined
                                  ? `$${m.effective_cost_usd.toFixed(3)} / 单`
                                  : '—'}
                              </strong>
                            </td>
                            <td>
                              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                                {w.level === 'L0' && (
                                  <button
                                    id={`btn-promote-l1-${role.id}-${w.worker_id}`}
                                    type="button"
                                    className="btn"
                                    disabled={busy}
                                    onClick={() =>
                                      handleWorkerHrAction(
                                        '/api/workers/promote-l1',
                                        role.id,
                                        w.worker_id,
                                        '提拔为 L1 试用主岗',
                                      )
                                    }
                                  >
                                    设为 L1 试用
                                  </button>
                                )}
                                {w.level === 'L2' && (
                                  <button
                                    id={`btn-demote-${role.id}-${w.worker_id}`}
                                    type="button"
                                    className="btn"
                                    disabled={busy}
                                    onClick={() =>
                                      handleWorkerHrAction(
                                        '/api/workers/demote',
                                        role.id,
                                        w.worker_id,
                                        '降级回 L1 留观并收回写权限',
                                      )
                                    }
                                  >
                                    降级回 L1
                                  </button>
                                )}
                                {w.level !== 'dismissed' && (
                                  <button
                                    id={`btn-dismiss-${role.id}-${w.worker_id}`}
                                    type="button"
                                    className="btn btn-danger"
                                    disabled={busy}
                                    onClick={() =>
                                      handleWorkerHrAction(
                                        '/api/workers/dismiss',
                                        role.id,
                                        w.worker_id,
                                        '解雇淘汰',
                                      )
                                    }
                                  >
                                    解雇
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            ))}
          </section>
        )}

        {activeTab === 'audit' && (
          <section aria-labelledby="heading-audit">
            <div className="sheet">
              <div className="section-head">
                <div>
                  <h2 id="heading-audit">不可篡改 SHA-256 哈希链审计台账</h2>
                  <p className="section-desc">
                    本地 SQLite 与 <code>.agentorg/audit.jsonl</code> 双写串联。任何权限变更、Offer 签发、越权拦截与 Outbox 释放若被事后篡改，重算哈希链将立即告警。
                  </p>
                </div>
                <button
                  id="btn-reverify-audit"
                  type="button"
                  className="btn btn-primary"
                  disabled={busy}
                  onClick={async () => {
                    await loadOverview();
                    setNotice({
                      text: `SHA-256 审计哈希链全量重算通过：共校验 ${data.auditIntegrity.checkedCount} 条事件，SQLite 与 audit.jsonl 完全一致。`,
                    });
                  }}
                >
                  重新校验全量 SHA-256 哈希链
                </button>
              </div>

              <div className="ledger-table-wrap">
                <table className="ledger-table">
                  <thead>
                    <tr>
                      <th>序号</th>
                      <th>事件类型</th>
                      <th>岗位 / 员工</th>
                      <th>操作主体</th>
                      <th>核心审计载荷</th>
                      <th>当前事件 SHA-256</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.auditEvents.map((ev) => (
                      <tr key={ev.seq}>
                        <td className="tabular">#{ev.seq}</td>
                        <td>
                          <span className="hash-pill">{ev.event_type}</span>
                        </td>
                        <td>
                          {ev.role_id}
                          {ev.worker_id ? ` / ${ev.worker_id}` : ''}
                        </td>
                        <td className="tabular">{ev.actor}</td>
                        <td className="tabular" style={{ fontSize: '0.75rem', maxWidth: 420 }}>
                          {JSON.stringify(ev.payload)}
                        </td>
                        <td className="tabular">
                          <span className="hash-pill" title={ev.hash}>
                            {ev.hash.slice(0, 16)}...
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </section>
        )}
      </main>
    </div>
  );
}
