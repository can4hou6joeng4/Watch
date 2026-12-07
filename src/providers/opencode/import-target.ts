import { lstat, open, realpath, unlink } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import path from 'node:path';
import { describeWriteFailureReason } from '../../core/atomic.js';
import { escapeControlChars } from '../../core/display.js';
import { describePathReadFailureReason, isMissingPathError } from '../../core/read-text.js';

export type OpenCodeImportTarget = {
  policy: 'opencode-official-target-v1';
  path: string;
  device: string;
  inode: string;
};

export const OPENCODE_IMPORT_TARGET_LOCK = '.watch-opencode-official-import.lock';

/** 只按 inode 认领：被替换过的锁文件不属于本次操作，绝不删除（与 Codex 导入锁同一守卫）。 */
async function discardOwnLock(file: string, identity: { dev: bigint; ino: bigint }): Promise<boolean> {
  try {
    const current = await lstat(file, { bigint: true });
    if (!current.isFile() || current.dev !== identity.dev || current.ino !== identity.ino) return false;
    await unlink(file);
    return true;
  } catch {
    return false;
  }
}

export async function inspectOpenCodeImportTarget(directory: string): Promise<OpenCodeImportTarget> {
  if (!path.isAbsolute(directory)) throw new Error('OpenCode 数据目录必须是绝对路径');
  let canonical: string;
  let info: BigIntStats;
  try {
    canonical = await realpath(directory);
    info = await lstat(canonical, { bigint: true });
  } catch (error) {
    // realpath / lstat 的原文是英文 errno（`ENOENT: no such file or directory, realpath '…'`）：
    // 用户看到的必须是哪条路径、什么原因、下一步做什么。
    const reason = describePathReadFailureReason(error);
    const hint = isMissingPathError(error) ? '；请先确认 OpenCode 已安装并至少运行过一次（它会建好数据目录）' : '';
    throw new Error(`无法读取 OpenCode 数据目录 ${escapeControlChars(directory)}：${reason}${hint}`);
  }
  if (!info.isDirectory()) throw new Error('OpenCode 数据目标必须是目录');
  if (process.platform !== 'win32' && ((info.mode & 0o022n) !== 0n || info.uid !== BigInt(process.getuid!()))) {
    throw new Error('OpenCode 数据目录必须属于当前用户，且不能对组或其他用户可写');
  }
  return {
    policy: 'opencode-official-target-v1',
    path: canonical,
    device: info.dev.toString(),
    inode: info.ino.toString(),
  };
}

export async function assertOpenCodeImportTarget(expected: OpenCodeImportTarget): Promise<void> {
  const current = await inspectOpenCodeImportTarget(expected.path);
  if (JSON.stringify(current) !== JSON.stringify(expected)) {
    throw new Error('OpenCode 目标目录在预览之后已变化；请重新 prepare');
  }
}

/** Serializes Watch submissions. OpenCode itself does not honor this lock. */
export async function acquireOpenCodeImportTarget(
  target: OpenCodeImportTarget,
  planId: string,
): Promise<{ release(): Promise<void> }> {
  await assertOpenCodeImportTarget(target);
  const file = path.join(target.path, OPENCODE_IMPORT_TARGET_LOCK);
  let handle;
  try {
    handle = await open(file, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error('该 OpenCode 目标上还有进行中或结果未知的 Watch 导入；请先查看它的执行日志再重试');
    }
    // 目录不可写 / 锁路径被同名目录占住：英文 errno 原文不能直接给用户
    const reason = describeWriteFailureReason(error);
    if (reason) throw new Error(`无法在 OpenCode 数据目录里创建导入锁 ${escapeControlChars(file)}：${reason}`);
    throw error;
  }
  let identity: { dev: bigint; ino: bigint; birthtimeNs: bigint; size: bigint };
  // 内容写入失败时也要能确认锁还是自己的：先记下 wx 建出的 inode，再写内容。
  let created: { dev: bigint; ino: bigint } | undefined;
  try {
    const info = await handle.stat({ bigint: true });
    created = { dev: info.dev, ino: info.ino };
    await handle.writeFile(JSON.stringify({ planId, pid: process.pid, createdAt: new Date().toISOString() }) + '\n');
    await handle.sync();
    const written = await handle.stat({ bigint: true });
    identity = {
      dev: written.dev,
      ino: written.ino,
      birthtimeNs: written.birthtimeNs,
      size: written.size,
    };
  } catch (error) {
    // 锁文件已由 wx 建出：内容没写成功就删除，否则之后每次导入都会撞 EEXIST，
    // 被讲成「还有进行中或结果未知的导入」，而实际上没有任何导入在跑。
    // 只在能确认仍是本 inode 时删除：两次操作之间被替换过的锁属于别的导入。
    await handle.close().catch(() => {});
    const discarded = created ? await discardOwnLock(file, created) : false;
    const leftover = discarded
      ? '刚建立的锁文件已清理'
      : `刚建立的导入锁 ${escapeControlChars(file)} 没能确认归属，没有自动删除，请人工核对`;
    const reason = describeWriteFailureReason(error);
    if (reason) throw new Error(`无法写入 OpenCode 导入锁 ${escapeControlChars(file)}：${reason}；${leftover}，再重试`);
    throw error;
  }
  try {
    await handle.close();
  } catch (error) {
    const discarded = await discardOwnLock(file, identity);
    const leftover = discarded
      ? '刚建立的锁文件已清理'
      : `刚建立的导入锁 ${escapeControlChars(file)} 没能确认归属，没有自动删除，请人工核对`;
    const reason = describeWriteFailureReason(error);
    throw new Error(`无法关闭 OpenCode 导入锁 ${escapeControlChars(file)} 的文件句柄${reason ? `：${reason}` : ''}；${leftover}，再重试`);
  }
  return {
    release: async () => {
      let current;
      try {
        current = await lstat(file, { bigint: true });
      } catch (error) {
        // 「读不出来」与「已经不存在」在结论上没区别：都不能确认这把锁还是我们持有的那把
        if (isMissingPathError(error)) throw new Error('OpenCode 导入锁已被改变，需要人工复核：锁文件已不存在（可能被外部删除或被替换）');
        throw new Error(`OpenCode 导入锁已被改变，需要人工复核：无法读取锁文件 ${escapeControlChars(file)}（${describePathReadFailureReason(error)}）`);
      }
      if (
        !current.isFile()
        || current.dev !== identity.dev
        || current.ino !== identity.ino
        || current.birthtimeNs !== identity.birthtimeNs
        || current.size !== identity.size
      ) {
        throw new Error('OpenCode 导入锁在检测期间发生变化；需要人工复核后再继续');
      }
      await unlink(file);
    },
  };
}
