import assert from 'node:assert/strict';
import { mkdtemp, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { snapshotSourceState, sourceChangeSince, sourceDriftFields } from '../src/core/handoff.ts';

test('an atomic replacement with preserved size and timestamp is not an unchanged source', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'watch-source-drift-'));
  try {
    const path = join(dir, 'session.jsonl');
    const replacement = join(dir, 'replacement.jsonl');
    const timestamp = new Date('2026-01-01T00:00:00.000Z');
    const original = '{"fixture":"before"}\n';
    const edited = '{"fixture":"edited"}\n';
    await writeFile(path, original);
    await utimes(path, timestamp, timestamp);
    const before = await snapshotSourceState(path);
    assert.ok(before);
    assert.deepEqual(await sourceChangeSince(path, before), { kind: 'unchanged' });

    await writeFile(replacement, edited);
    await utimes(replacement, timestamp, timestamp);
    await rename(replacement, path);
    const after = await snapshotSourceState(path);
    assert.ok(after);
    assert.equal(after.size, before.size);
    assert.equal(after.mtimeMs, before.mtimeMs);
    const change = await sourceChangeSince(path, before);
    assert.equal(change.kind, 'changed');
    assert.deepEqual(sourceDriftFields(change), {
      sourceDrift: { from: before.size, to: before.size, growth: false },
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
