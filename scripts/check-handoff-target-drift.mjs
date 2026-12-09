import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { digestFile } from '../src/core/atomic.ts';
import { assertTargetUnchanged, HandoffBlockedError } from '../src/core/handoff.ts';

test('handoff accepts an unchanged target and rejects an equal-size rewrite', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'watch-target-drift-'));
  try {
    const ref = { provider: 'synthetic', sessionId: 'synthetic-session', cwd, filePath: join(cwd, 'session.jsonl') };
    const adapter = { contentFingerprint: ({ filePath }) => digestFile(filePath) };
    const initial = '{"fixture":"before"}\n';
    const edited = '{"fixture":"edited"}\n';
    await writeFile(ref.filePath, initial);
    const snapshot = await digestFile(ref.filePath);
    assert.ok(snapshot);
    await assertTargetUnchanged(adapter, ref, snapshot);

    assert.equal(Buffer.byteLength(initial), Buffer.byteLength(edited));
    await writeFile(ref.filePath, edited);
    await assert.rejects(
      assertTargetUnchanged(adapter, ref, snapshot),
      (error) => error instanceof HandoffBlockedError && error.code === 'target_changed',
    );
    assert.equal(await readFile(ref.filePath, 'utf8'), edited);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
