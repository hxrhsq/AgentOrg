import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startGovernanceServer } from '@agentorg/server';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface HttpResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function httpJson(
  port: number,
  path: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: opts.method ?? 'GET',
        headers: opts.headers ?? {},
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: data }),
        );
      },
    );
    req.on('error', reject);
    if (opts.body) {
      req.write(opts.body);
    }
    req.end();
  });
}

describe('Boss Workbench API hardening', () => {
  it('requires the boss token, refuses cross-origin and non-loopback Host, and sends no CORS headers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentorg-srv-'));
    tempDirs.push(dir);

    const running = await startGovernanceServer({
      workspaceDir: dir,
      port: 0,
      bossToken: 'test-boss-token',
      seedShowcase: false,
      runInitialBugfixRace: false,
    });

    try {
      const noToken = await httpJson(running.port, '/api/overview');
      expect(noToken.status).toBe(401);

      const wrongToken = await httpJson(running.port, '/api/overview', {
        headers: { authorization: 'Bearer nope' },
      });
      expect(wrongToken.status).toBe(401);

      const ok = await httpJson(running.port, '/api/overview', {
        headers: { authorization: 'Bearer test-boss-token' },
      });
      expect(ok.status).toBe(200);
      expect(JSON.parse(ok.body).ok).toBe(true);
      expect(ok.headers['access-control-allow-origin']).toBeUndefined();

      const crossOrigin = await httpJson(running.port, '/api/overview', {
        headers: {
          authorization: 'Bearer test-boss-token',
          origin: 'http://evil.example',
        },
      });
      expect(crossOrigin.status).toBe(403);

      const rebound = await httpJson(running.port, '/api/overview', {
        headers: {
          authorization: 'Bearer test-boss-token',
          host: 'evil.example',
        },
      });
      expect(rebound.status).toBe(403);

      const mutation = await httpJson(running.port, '/api/workers/demote', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ roleId: 'bugfix-engineer', workerId: 'deepseek-fixer' }),
      });
      expect(mutation.status).toBe(401);

      // The returned URL carries the token so the SPA can bootstrap from it.
      expect(running.url).toContain('token=test-boss-token');
    } finally {
      await running.close();
    }
  });
});
