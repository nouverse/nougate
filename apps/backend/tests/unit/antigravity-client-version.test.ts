/**
 * Antigravity client version — Google answers a client older than its supported floor with
 * "This version of Antigravity is no longer supported" as the reply, so every request must
 * claim the current IDE release (2.8.0), not the old 2.0.1 or the hub app's 2.0.6.
 *
 * The rest of what a request claims belongs to that release too: the 2.8.0 build is VS Code
 * 1.107.0 on Electron 39.2.3 and Chrome 142.0.7444.175, read from the build itself. A claim that
 * names a release and another release's Electron is a client that never existed.
 */

import { describe, expect, test } from 'bun:test';
import { generateFingerprint, getClientHeaders } from '@/providers/antigravity/upstream/headers';

describe('Antigravity client version', () => {
  test('the IDE User-Agent claims 2.8.0, with that release\'s own Chrome and Electron', () => {
    const headers = getClientHeaders('token', generateFingerprint('a@example.com'));
    expect(headers['User-Agent']).toContain('Antigravity/2.8.0 Chrome/142.0.7444.175 Electron/39.2.3 ');
  });

  test('a new fingerprint carries the same version', () => {
    expect(generateFingerprint().userAgent).toStartWith('antigravity/2.8.0 ');
  });
});
