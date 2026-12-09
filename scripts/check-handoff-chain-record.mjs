import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

test('switch reports a saved target when its chain record cannot be added', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'watch-chain-record-'));
  try {
    const cwd = join(root, 'project');
    const claude = join(root, 'claude');
    const sessions = join(claude, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
    const dbPath = join(root, 'watch.db');
    await mkdir(cwd);
    await mkdir(sessions, { recursive: true });
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const text = 'Synthetic handoff verification only.';
    await writeFile(join(sessions, sessionId + '.jsonl'), JSON.stringify({
      type: 'user', cwd, sessionId, uuid: '22222222-2222-4222-8222-222222222222',
      timestamp: '2026-01-01T00:00:00.000Z',
      message: { role: 'user', content: text },
    }) + '\n');
    const run = (...args) => JSON.parse(execFileSync(process.execPath, [
      '--import', 'tsx', 'src/cli.ts', ...args, '--cwd', cwd, '--json',
    ], { encoding: 'utf8', env: {
      HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root,
      PATH: root, CLAUDE_CONFIG_DIR: claude, PI_CODING_AGENT_DIR: join(root, 'pi'), WATCH_DB: dbPath,
    } }));
    run('chain', 'list');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("CREATE TRIGGER fixture_reject_switch BEFORE INSERT ON switch_events BEGIN SELECT RAISE(ABORT, 'synthetic fault'); END");
    } finally {
      db.close();
    }

    const result = run('switch', 'pi');
    assert.equal(result.ok, true);
    assert.equal(result.chainRecordFailed, true);
    assert.match(result.resumeCommand, /^pi --session /);
    assert.ok((await readFile(result.newRef.filePath, 'utf8')).includes(text));
    const warning = result.warnings.find((item) => item.includes('链记录失败'));
    assert.ok(warning);
    assert.match(warning, /先核对目标会话/);
    assert.doesNotMatch(warning, /重跑同一条命令即可/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
