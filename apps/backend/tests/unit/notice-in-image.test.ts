/**
 * The MIT notice of the code adapted from 9router ships wherever that code ships, the Docker image included.
 *
 * MIT asks for its notice in every copy; the image is the copy most people run. Read from the Dockerfile and the
 * Docker ignore list rather than by building the image, which the unit suite does not do.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..', '..', '..', '..');

describe('the image', () => {
  test("copies NOTICE into its last stage, beside the code, and the ignore list does not drop it", () => {
    const stages = readFileSync(join(ROOT, 'Dockerfile'), 'utf8').split(/^FROM /m);
    expect(stages.at(-1)).toMatch(/^COPY NOTICE \.\/$/m);
    const ignored = readFileSync(join(ROOT, '.dockerignore'), 'utf8').split('\n').map((line) => line.trim());
    expect(ignored).not.toContain('NOTICE');
    expect(readFileSync(join(ROOT, 'NOTICE'), 'utf8')).toContain('Copyright (c) 2024-2026 decolua and contributors');
  });
});
