import { after, NextResponse } from 'next/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { insertHealthRun } from '@/lib/db/health-runs';
import { withDbRetry } from '@/lib/db/retry';
import { claimHealthRun, releaseHealthRun } from '@/lib/db/settings';
import { getServerEnv } from '@/lib/env';
import { maybeCleanup } from '@/lib/health/cleanup';
import { createHealthDeps } from '@/lib/health/deps';
import { HealthRunError } from '@/lib/health/errors';
import { runHealthChecks } from '@/lib/health/runner';

export const maxDuration = 60;

// Mỗi lần kết nối chờ tối đa 10s; 4 lần để còn kịp ghi lỗi trước maxDuration.
const CLAIM_ATTEMPTS = 4;

export async function POST(request: Request) {
  const secret = getServerEnv().CRON_SECRET;

  if (!verifyCronSecret(request.headers.get('x-cron-secret'), secret)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  after(runHealthCheck);

  return NextResponse.json({ accepted: true }, { status: 202 });
}

async function runHealthCheck(): Promise<void> {
  const startedAt = new Date();
  let token: string | null = null;
  let checked = 0;
  let failures = 0;
  let errorMessage: string | null = null;

  try {
    token = await withDbRetry(() => claimHealthRun(), { attempts: CLAIM_ATTEMPTS });
    if (!token) {
      console.info('health run skipped: another run holds the lock');
      return;
    }

    const result = await runHealthChecks(createHealthDeps());
    checked = result.checked;

    try {
      await maybeCleanup(new Date());
    } catch (error) {
      console.error('health cleanup failed', error);
    }
  } catch (error) {
    if (error instanceof HealthRunError) {
      checked = error.checked;
      failures = error.failures;
      errorMessage = error.describe();
    } else {
      errorMessage = error instanceof Error ? error.message : 'health run failed';
    }

    console.error('health run failed', error);
  }

  try {
    await insertHealthRun({
      started_at: startedAt,
      finished_at: new Date(),
      ok: errorMessage === null,
      checked,
      failures,
      error: errorMessage,
    });
  } catch (error) {
    console.error('failed to record health run', error);
  }

  if (!token) return;

  try {
    await releaseHealthRun(token);
  } catch (error) {
    console.error('failed to release health run lock', error);
  }
}
