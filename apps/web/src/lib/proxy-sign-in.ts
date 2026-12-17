/**
 * A sign-in page in front of Kept (Cloudflare Access, or another proxy that signs people in) whose
 * sign-in ran out. The service worker still opens the app, but the proxy redirects every API call
 * to its own site, which fetch() reports as a network failure: the app would take it for no signal
 * and show the phone's saved copy. Asked with `redirect: 'manual'`, the same call says it was
 * redirected, which Kept itself never does there.
 */
import { paths } from '@/api/paths';
import { withBase } from './base-path';
import { leave } from './leave';

const SENT_AT = 'kept.proxy-sign-in';
/** A second try this soon means the sign-in didn't help: show the app as it is instead. */
const AGAIN_AFTER_MS = 60_000;

async function proxyRedirects(): Promise<boolean> {
  try {
    const res = await fetch(withBase(paths.setup), { redirect: 'manual', cache: 'no-store' });
    return res.type === 'opaqueredirect';
  } catch {
    return false; // no network after all
  }
}

/** Remembers this try; false when the last one was moments ago, or can't be remembered. */
function mayLeave(now: number): boolean {
  try {
    const last = Number(sessionStorage.getItem(SENT_AT) ?? 0);
    if (now - last < AGAIN_AFTER_MS) return false;
    sessionStorage.setItem(SENT_AT, String(now));
    return true;
  } catch {
    return false;
  }
}

/** Sends the browser to the proxy's sign-in, to come back to `href` (as the router names it).
 * Answers whether it did. */
export async function toProxySignIn(href: string): Promise<boolean> {
  if (!(await proxyRedirects()) || !mayLeave(Date.now())) return false;
  leave.to(withBase(paths.proxyReturn(href)));
  return true;
}
