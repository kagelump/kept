import { describe, expect, it } from 'vitest';
import { ownPath } from './proxy-return.js';

describe('the way back from a proxy sign-in', () => {
  it('keeps a path of ours, with its query and fragment', () => {
    expect(ownPath('/things/abc?tab=files#top')).toBe('/things/abc?tab=files#top');
    expect(ownPath('/')).toBe('/');
  });

  it('goes home for anything that could lead elsewhere', () => {
    for (const next of [
      undefined,
      '',
      'things',
      'https://evil.example',
      '//evil.example',
      '/\\evil.example',
      '/\t/evil.example',
      '/.//evil.example',
      '/x/..//evil.example',
      'javascript:alert(1)',
    ]) {
      expect(ownPath(next), String(next)).toBe('/');
    }
  });
});
