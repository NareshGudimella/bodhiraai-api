import { runsCleanup } from './session-cleanup';

describe('runsCleanup', () => {
  it('runs on the worker, and on the API only without Redis', () => {
    expect(runsCleanup({ APP_TYPE: 'WORKER', REDIS_URL: 'redis://x' })).toBe(
      true,
    );
    expect(runsCleanup({ REDIS_URL: 'redis://x' })).toBe(false);
    expect(runsCleanup({})).toBe(true);
    expect(runsCleanup({ REDIS_URL: '' })).toBe(true);
    expect(runsCleanup({ JEST_WORKER_ID: '1' })).toBe(false);
  });
});
