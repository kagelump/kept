import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { leave } from './leave';
import { toProxySignIn } from './proxy-sign-in';

let to: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  sessionStorage.clear();
  to = vi.spyOn(leave, 'to').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const answer = (res: Partial<Response>) => {
  const fetcher = vi.fn(async () => res as Response);
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
};

describe('a sign-in page in front of Kept', () => {
  it('sends the browser there when the API is redirected, to come back to the page', async () => {
    const fetcher = answer({ type: 'opaqueredirect' });
    expect(await toProxySignIn('/things/abc?tab=files')).toBe(true);
    expect(fetcher).toHaveBeenCalledWith(
      '/api/v1/setup',
      expect.objectContaining({ redirect: 'manual' }),
    );
    expect(to).toHaveBeenCalledWith('/api/v1/proxy-return?next=%2Fthings%2Fabc%3Ftab%3Dfiles');
  });

  it('stays when Kept answers, or nothing does', async () => {
    answer({ type: 'basic', status: 502 });
    expect(await toProxySignIn('/')).toBe(false);
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('Failed to fetch');
    });
    expect(await toProxySignIn('/')).toBe(false);
    expect(to).not.toHaveBeenCalled();
  });

  it('never loops: one try a minute', async () => {
    vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
    answer({ type: 'opaqueredirect' });
    expect(await toProxySignIn('/')).toBe(true);
    expect(await toProxySignIn('/')).toBe(false);
    vi.setSystemTime(new Date('2026-01-01T00:01:01Z'));
    expect(await toProxySignIn('/')).toBe(true);
    expect(to).toHaveBeenCalledTimes(2);
  });
});
