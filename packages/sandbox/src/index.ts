import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { RoleConfig } from '@agentorg/protocol';

export const AGENTORG_INTERNAL_NETWORK = 'agentorg-internal-net';

export interface PlatformSandboxSupport {
  platform: NodeJS.Platform;
  dockerAvailable: boolean;
  internalNetworkSupported: boolean;
  tier: 'tier1-linux-container' | 'tier2-container-vm' | 'unsupported-strong-sandbox';
  summary: string;
}

export function inspectPlatformSandboxSupport(): PlatformSandboxSupport {
  const platform = process.platform;
  let dockerAvailable = false;
  try {
    execFileSync('docker', ['version', '--format', '{{.Server.Version}}'], {
      stdio: 'pipe',
      timeout: 5000,
    });
    dockerAvailable = true;
  } catch {
    dockerAvailable = false;
  }

  if (platform === 'linux' && dockerAvailable) {
    return {
      platform,
      dockerAvailable: true,
      internalNetworkSupported: true,
      tier: 'tier1-linux-container',
      summary:
        'Linux native container isolation active (Docker --internal network + zero host credentials + masked .git).',
    };
  }

  if (platform === 'darwin' && dockerAvailable) {
    return {
      platform,
      dockerAvailable: true,
      internalNetworkSupported: true,
      tier: 'tier2-container-vm',
      summary:
        'macOS Linux-VM container isolation active (Docker/OrbStack --internal network). Do not run untrusted CLI agents outside container mode.',
    };
  }

  return {
    platform,
    dockerAvailable,
    internalNetworkSupported: false,
    tier: 'unsupported-strong-sandbox',
    summary:
      'Strong OS/network container sandbox unavailable on this host. AgentOrg refuses silent security downgrade for linux-container roles.',
  };
}

const SHELL_DANGEROUS_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /[;&|`]/, reason: 'Shell command chaining, pipes, or backticks are disallowed' },
  { pattern: /\$\(/, reason: 'Command substitution $() is disallowed' },
  { pattern: /[<>]/, reason: 'Shell redirection is disallowed' },
  { pattern: /[\r\n]/, reason: 'Multiline shell commands are disallowed' },
  {
    pattern: /\b(curl|wget|nc|ncat|netcat|ssh|scp|sftp|gh|telnet)\b/,
    reason: 'Direct network/credential binaries are prohibited; all external IO must transit AgentOrg MCP Gateway',
  },
  {
    pattern: /\bgit\s+(push|remote|fetch|pull|clone)\b/,
    reason: 'Git remote network mutations are prohibited inside worker sandbox',
  },
];

export function validateShellCommand(
  command: string,
  allowlist: string[],
): { allowed: boolean; reason: string | null } {
  const trimmed = command.trim();
  if (!trimmed) {
    return { allowed: false, reason: 'Empty command' };
  }

  for (const rule of SHELL_DANGEROUS_PATTERNS) {
    if (rule.pattern.test(trimmed)) {
      return { allowed: false, reason: rule.reason };
    }
  }

  const matchesPrefix = allowlist.some(
    (prefix) => trimmed === prefix || trimmed.startsWith(`${prefix} `),
  );
  if (!matchesPrefix) {
    return {
      allowed: false,
      reason: `Command "${trimmed}" is not permitted by role shell_allowlist: [${allowlist.join(', ')}]`,
    };
  }

  return { allowed: true, reason: null };
}

export interface WorktreeHandle {
  taskId: string;
  workerId: string;
  branchName: string;
  worktreePath: string;
}

export class GitWorktreeManager {
  constructor(private readonly repoRoot: string) {}

  public ensureGitInitialized(): void {
    if (!existsSync(join(this.repoRoot, '.git'))) {
      execFileSync('git', ['init', '-b', 'main'], { cwd: this.repoRoot, stdio: 'pipe' });
      execFileSync('git', ['config', 'user.name', 'AgentOrg Workspace'], {
        cwd: this.repoRoot,
        stdio: 'pipe',
      });
      execFileSync('git', ['config', 'user.email', 'workspace@agentorg.local'], {
        cwd: this.repoRoot,
        stdio: 'pipe',
      });
      execFileSync('git', ['add', '-A'], { cwd: this.repoRoot, stdio: 'pipe' });
      execFileSync('git', ['commit', '--allow-empty', '-m', 'chore: initialize workspace'], {
        cwd: this.repoRoot,
        stdio: 'pipe',
      });
    }
  }

  public createIsolatedWorktree(taskId: string, workerId: string): WorktreeHandle {
    this.ensureGitInitialized();
    const safeTask = taskId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const safeWorker = workerId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const branchName = `agentorg/${safeTask}/${safeWorker}`;
    const worktreePath = resolve(
      this.repoRoot,
      '.agentorg',
      'worktrees',
      safeTask,
      safeWorker,
    );

    if (existsSync(worktreePath)) {
      this.removeWorktree(worktreePath, branchName);
    }
    mkdirSync(resolve(this.repoRoot, '.agentorg', 'worktrees', safeTask), {
      recursive: true,
    });

    try {
      execFileSync('git', ['branch', '-D', branchName], {
        cwd: this.repoRoot,
        stdio: 'pipe',
      });
    } catch {
      // Branch does not exist yet
    }

    execFileSync('git', ['worktree', 'add', '-b', branchName, worktreePath, 'HEAD'], {
      cwd: this.repoRoot,
      stdio: 'pipe',
    });

    return {
      taskId,
      workerId,
      branchName,
      worktreePath,
    };
  }

  public captureDiffAndCommit(
    handle: WorktreeHandle,
    commitMessage: string,
  ): { diff: string; changedFiles: string[] } {
    execFileSync('git', ['add', '-A'], { cwd: handle.worktreePath, stdio: 'pipe' });
    const diff = execFileSync('git', ['diff', '--cached'], {
      cwd: handle.worktreePath,
      encoding: 'utf8',
    });
    const namesRaw = execFileSync('git', ['diff', '--cached', '--name-only'], {
      cwd: handle.worktreePath,
      encoding: 'utf8',
    });
    const changedFiles = namesRaw
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);

    if (changedFiles.length > 0) {
      execFileSync(
        'git',
        [
          '-c',
          'user.name=AgentOrg Worker',
          '-c',
          'user.email=worker@agentorg.local',
          'commit',
          '-m',
          commitMessage,
        ],
        { cwd: handle.worktreePath, stdio: 'pipe' },
      );
    }

    return { diff, changedFiles };
  }

  public mergeWinningBranch(branchName: string): void {
    execFileSync(
      'git',
      [
        '-c',
        'user.name=AgentOrg Boss',
        '-c',
        'user.email=boss@agentorg.local',
        'merge',
        '--no-ff',
        branchName,
        '-m',
        `feat(agentorg): adopt winning candidate branch ${branchName}`,
      ],
      { cwd: this.repoRoot, stdio: 'pipe' },
    );
  }

  public removeWorktree(worktreePath: string, branchName?: string): void {
    try {
      execFileSync('git', ['worktree', 'remove', '--force', worktreePath], {
        cwd: this.repoRoot,
        stdio: 'pipe',
      });
    } catch {
      if (existsSync(worktreePath)) {
        rmSync(worktreePath, { recursive: true, force: true });
      }
      try {
        execFileSync('git', ['worktree', 'prune'], { cwd: this.repoRoot, stdio: 'pipe' });
      } catch {
        // ignore
      }
    }
    if (branchName) {
      try {
        execFileSync('git', ['branch', '-D', branchName], {
          cwd: this.repoRoot,
          stdio: 'pipe',
        });
      } catch {
        // ignore
      }
    }
  }
}

export interface ContainerExecutionRequest {
  role: RoleConfig;
  worktreePath: string;
  gatewayPort: number;
  runToken: string;
  commandArgs: string[];
  extraReadOnlyMounts?: Array<{ hostPath: string; containerPath: string }>;
  timeoutMs?: number;
}

export interface ContainerExecutionResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  sandboxMode: string;
  bridgeGatewayIp: string;
}

export class LinuxContainerSandbox {
  private cachedBridgeIp: string | null = null;

  /**
   * Ensures a Docker `--internal` bridge network exists with NO external internet route,
   * returning the host bridge IP reachable from inside the isolated container.
   */
  public ensureInternalNetwork(): string {
    if (this.cachedBridgeIp) {
      return this.cachedBridgeIp;
    }

    let inspectJson = '';
    try {
      inspectJson = execFileSync(
        'docker',
        ['network', 'inspect', AGENTORG_INTERNAL_NETWORK, '--format', '{{json .}}'],
        { encoding: 'utf8', stdio: 'pipe' },
      );
    } catch {
      execFileSync('docker', ['network', 'create', '--internal', AGENTORG_INTERNAL_NETWORK], {
        stdio: 'pipe',
      });
      inspectJson = execFileSync(
        'docker',
        ['network', 'inspect', AGENTORG_INTERNAL_NETWORK, '--format', '{{json .}}'],
        { encoding: 'utf8', stdio: 'pipe' },
      );
    }

    const parsed = JSON.parse(inspectJson) as {
      Internal?: boolean;
      IPAM?: { Config?: Array<{ Gateway?: string }> };
    };
    if (!parsed.Internal) {
      throw new Error(
        `Security invariant failed: Docker network ${AGENTORG_INTERNAL_NETWORK} is not marked Internal!`,
      );
    }

    const gatewayIp = parsed.IPAM?.Config?.[0]?.Gateway;
    if (!gatewayIp) {
      throw new Error(
        `Unable to determine bridge gateway IP for Docker network ${AGENTORG_INTERNAL_NETWORK}`,
      );
    }

    this.cachedBridgeIp = gatewayIp;
    return gatewayIp;
  }

  /**
   * Executes a worker command or shell check inside a locked-down Linux Docker container:
   * - Attached ONLY to `agentorg-internal-net` (--internal: physical DROP for any public internet egress)
   * - Zero host environment variables / zero SSH/GitHub/API tokens mounted
   * - `/workspace/.git` masked by `/dev/null:ro` so container cannot inspect remotes or tamper git metadata
   * - `--cap-drop=ALL`, `--security-opt=no-new-privileges`, non-root host UID:GID
   */
  public async runInContainer(
    req: ContainerExecutionRequest,
  ): Promise<ContainerExecutionResult> {
    const cap = inspectPlatformSandboxSupport();
    if (!cap.dockerAvailable) {
      throw new Error(
        `Cannot execute linux-container sandbox: ${cap.summary}`,
      );
    }

    const bridgeIp = this.ensureInternalNetwork();
    const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
    const gid = typeof process.getgid === 'function' ? process.getgid() : 1000;
    const llmProxyUrl = `http://${bridgeIp}:${req.gatewayPort}/llm`;
    const mcpGatewayUrl = `http://${bridgeIp}:${req.gatewayPort}/mcp`;
    const gatewayBaseUrl = `http://${bridgeIp}:${req.gatewayPort}`;
    const timeoutMs = req.timeoutMs ?? req.role.guardrails.max_duration_sec * 1000;

    const containerName = `agentorg-${randomUUID().replace(/-/g, '').slice(0, 12)}`;

    const dockerArgs: string[] = [
      'run',
      '--rm',
      '--name',
      containerName,
      '--network',
      AGENTORG_INTERNAL_NETWORK,
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--pids-limit=128',
      '--memory=512m',
      '--user',
      `${uid}:${gid}`,
      '-v',
      `${req.worktreePath}:/workspace:rw`,
      '-v',
      '/dev/null:/workspace/.git:ro',
      '-w',
      '/workspace',
      '-e',
      'HOME=/tmp',
      '-e',
      `AGENTORG_GATEWAY_URL=${gatewayBaseUrl}`,
      '-e',
      `AGENTORG_LLM_PROXY_URL=${llmProxyUrl}`,
      '-e',
      `AGENTORG_MCP_GATEWAY_URL=${mcpGatewayUrl}`,
      '-e',
      `AGENTORG_RUN_TOKEN=${req.runToken}`,
      '-e',
      `OPENAI_BASE_URL=${llmProxyUrl}/v1`,
      '-e',
      `OPENAI_API_KEY=${req.runToken}`,
      '-e',
      `ANTHROPIC_BASE_URL=${llmProxyUrl}`,
      '-e',
      `ANTHROPIC_API_KEY=${req.runToken}`,
    ];

    for (const mount of req.extraReadOnlyMounts ?? []) {
      dockerArgs.push('-v', `${mount.hostPath}:${mount.containerPath}:ro`);
    }

    dockerArgs.push(req.role.sandbox_security.container_image, ...req.commandArgs);

    const startTime = Date.now();
    return await new Promise<ContainerExecutionResult>((resolveResult, reject) => {
      const child = spawn('docker', dockerArgs, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          DOCKER_HOST: process.env.DOCKER_HOST ?? '',
        },
      });

      let stdout = '';
      let stderr = '';
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        // Killing the `docker run` client does NOT stop the container, so the
        // container itself must be killed by name; otherwise it keeps burning
        // CPU/memory until it exits on its own.
        const killer = spawn('docker', ['kill', containerName], { stdio: 'ignore' });
        killer.on('error', () => {
          /* docker unavailable or container already gone */
        });
        child.kill('SIGKILL');
      }, timeoutMs);

      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        resolveResult({
          exitCode: code ?? 1,
          stdout,
          stderr,
          durationMs: Date.now() - startTime,
          timedOut,
          sandboxMode: `linux-container (${AGENTORG_INTERNAL_NETWORK})`,
          bridgeGatewayIp: bridgeIp,
        });
      });
    });
  }

  /**
   * Runs a shell-allowlisted verification command (such as `node --test`) inside the isolated container.
   */
  public async runAllowlistedCommandInContainer(input: {
    role: RoleConfig;
    worktreePath: string;
    gatewayPort: number;
    runToken: string;
    command: string;
  }): Promise<ContainerExecutionResult> {
    const check = validateShellCommand(
      input.command,
      input.role.sandbox_security.shell_allowlist,
    );
    if (!check.allowed) {
      return {
        exitCode: 126,
        stdout: '',
        stderr: `AgentOrg ShellAllowlistBlocked: ${check.reason}`,
        durationMs: 0,
        timedOut: false,
        sandboxMode: 'shell-allowlist-blocked',
        bridgeGatewayIp: '0.0.0.0',
      };
    }

    const tokens = input.command.trim().split(/\s+/);
    return this.runInContainer({
      role: input.role,
      worktreePath: input.worktreePath,
      gatewayPort: input.gatewayPort,
      runToken: input.runToken,
      commandArgs: tokens,
    });
  }
}
