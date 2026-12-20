// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const background = vi.hoisted(() => ({ tasks: [] as (() => Promise<void>)[] }));

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (task: () => Promise<void>) => {
    background.tasks.push(task);
  },
}));
vi.mock('@/lib/db/settings', () => ({
  claimHealthRun: vi.fn(),
  releaseHealthRun: vi.fn(),
}));
vi.mock('@/lib/db/health-runs', () => ({
  insertHealthRun: vi.fn(),
}));
vi.mock('@/lib/health/deps', () => ({
  createHealthDeps: vi.fn(() => ({}) as never),
}));
vi.mock('@/lib/health/runner', () => ({
  runHealthChecks: vi.fn(),
}));
vi.mock('@/lib/health/cleanup', () => ({
  maybeCleanup: vi.fn(async () => false),
}));

import { claimHealthRun, releaseHealthRun } from '@/lib/db/settings';
import { insertHealthRun } from '@/lib/db/health-runs';
import { maybeCleanup } from '@/lib/health/cleanup';
import { HealthRunError } from '@/lib/health/errors';
import { runHealthChecks } from '@/lib/health/runner';
import { maxDuration, POST } from '@/app/api/cron/health/route';

const secret = process.env.CRON_SECRET!;

function request(value?: string) {
  return new Request('https://hub.test/api/cron/health', {
    method: 'POST',
    headers: value ? { 'x-cron-secret': value } : {},
  });
}

async function flushBackground() {
  for (const task of background.tasks.splice(0)) await task();
}

async function postAndRun() {
  const response = await POST(request(secret));
  await flushBackground();
  return response;
}

describe('POST /api/cron/health', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    background.tasks.length = 0;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.mocked(claimHealthRun).mockResolvedValue('token-1');
    vi.mocked(insertHealthRun).mockResolvedValue(undefined);
    vi.mocked(runHealthChecks).mockResolvedValue({ checked: 2, skipped: false });
  });

  it('rejects a missing secret', async () => {
    const response = await POST(request());

    expect(response.status).toBe(401);
    expect(background.tasks).toHaveLength(0);
    expect(claimHealthRun).not.toHaveBeenCalled();
  });

  it('rejects a wrong secret, including a shorter one', async () => {
    expect((await POST(request('nope'))).status).toBe(401);
    expect((await POST(request(secret.slice(0, 10)))).status).toBe(401);
  });

  it('accepts immediately without touching the database', async () => {
    const response = await POST(request(secret));

    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ accepted: true });
    expect(background.tasks).toHaveLength(1);
    expect(claimHealthRun).not.toHaveBeenCalled();
    expect(maxDuration).toBe(60);
  });

  it('skips the run when another run holds the lock', async () => {
    vi.mocked(claimHealthRun).mockResolvedValue(null);

    await postAndRun();

    expect(runHealthChecks).not.toHaveBeenCalled();
    expect(insertHealthRun).not.toHaveBeenCalled();
    expect(releaseHealthRun).not.toHaveBeenCalled();
  });

  it('runs the checks in the background and releases the lock', async () => {
    await postAndRun();

    expect(runHealthChecks).toHaveBeenCalledOnce();
    expect(maybeCleanup).toHaveBeenCalledOnce();
    expect(releaseHealthRun).toHaveBeenCalledOnce();
    expect(releaseHealthRun).toHaveBeenCalledWith('token-1');
  });

  it('retries a transient claim failure', async () => {
    vi.mocked(claimHealthRun)
      .mockRejectedValueOnce({ code: 'CONNECTION_CLOSED' })
      .mockResolvedValue('token-1');

    await postAndRun();

    expect(claimHealthRun).toHaveBeenCalledTimes(2);
    expect(runHealthChecks).toHaveBeenCalledOnce();
  });

  it('records and logs a claim failure without rejecting', async () => {
    vi.mocked(claimHealthRun).mockRejectedValue(new Error('claim failed'));

    await postAndRun();

    expect(runHealthChecks).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalled();
    expect(insertHealthRun).toHaveBeenCalledWith(
      expect.objectContaining({ ok: false, checked: 0, error: 'claim failed' }),
    );
    expect(releaseHealthRun).not.toHaveBeenCalled();
  });

  it('records a successful run', async () => {
    await postAndRun();

    expect(insertHealthRun).toHaveBeenCalledWith(
      expect.objectContaining({
        ok: true,
        checked: 2,
        failures: 0,
        error: null,
        started_at: expect.any(Date),
        finished_at: expect.any(Date),
      }),
    );
  });

  it('records a generic failure', async () => {
    vi.mocked(runHealthChecks).mockRejectedValue(new Error('db down'));

    await postAndRun();

    expect(insertHealthRun).toHaveBeenCalledWith(
      expect.objectContaining({
        ok: false,
        checked: 0,
        failures: 0,
        error: 'db down',
      }),
    );
    expect(console.error).toHaveBeenCalled();
    expect(releaseHealthRun).toHaveBeenCalledWith('token-1');
  });

  it('records persistence failure details', async () => {
    vi.mocked(runHealthChecks).mockRejectedValue(
      new HealthRunError(3, [
        {
          slug: 'qr-app',
          target: 'app',
          code: 'CONNECTION_CLOSED',
          message: 'write CONNECTION_CLOSED ep-pooler:5432',
        },
      ]),
    );

    await postAndRun();

    expect(insertHealthRun).toHaveBeenCalledWith(
      expect.objectContaining({
        ok: false,
        checked: 3,
        failures: 1,
        error: expect.stringContaining('CONNECTION_CLOSED'),
      }),
    );
    expect(insertHealthRun).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.stringContaining('qr-app:app') }),
    );
  });

  it('still releases the lock when recording the run fails', async () => {
    vi.mocked(insertHealthRun).mockRejectedValue(new Error('insert failed'));

    await postAndRun();

    expect(releaseHealthRun).toHaveBeenCalledOnce();
  });
});
