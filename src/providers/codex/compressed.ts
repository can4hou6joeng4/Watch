import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { PassThrough, type Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as zlib from 'node:zlib';
import { escapeControlChars } from '../../core/display.js';
import { scanUnparsableLines, type BadLinesScan } from '../../core/jsonl.js';
import {
  COMPRESSED_SESSION_SUFFIX,
  isCompressedSessionPath,
  isFileSystemErrorCode,
  iterateFileLines,
} from '../../core/read-text.js';

/** Codex 的本地线程压缩格式：与原 rollout 同名，仅多一个 `.zst` 后缀。 */
export const COMPRESSED_ROLLOUT_SUFFIX = COMPRESSED_SESSION_SUFFIX;

/** 与核心层的通用判定同源：搜索 / inspect 的展示标记也用它，避免两处后缀定义漂移。 */
export function isCompressedRolloutPath(filePath: string): boolean {
  return isCompressedSessionPath(filePath);
}

/** Node 在 22.15 / 23.8 才提供 `zlib.createZstdDecompress()`；更低的运行时保持旧的只披露行为。 */
function zstdDecompressorFactory(): (() => Transform) | null {
  const factory = (zlib as unknown as { createZstdDecompress?: () => Transform }).createZstdDecompress;
  return typeof factory === 'function' ? factory : null;
}

export type CompressedRolloutSupport = {
  available: boolean;
  /** 不可用时的中文原因（不包含路径） */
  reason: string;
};

export function compressedRolloutSupport(): CompressedRolloutSupport {
  if (zstdDecompressorFactory()) return { available: true, reason: '' };
  return {
    available: false,
    reason: `当前 Node ${process.versions.node} 不支持 zstd 解压（需要 Node ≥ 22.15）`,
  };
}

/** `.jsonl.zst` 解压 / 解码失败。消息已经是中文，调用方不要再按 errno 分档。 */
export class CodexCompressedReadError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CodexCompressedReadError';
  }
}

function wrapDecompressError(filePath: string, error: unknown): Error {
  const code = (error as NodeJS.ErrnoException).code;
  // 文件被删 / 没权限 / 变成目录仍然是文件系统事实，保留原 errno，交给既有分档；
  // 只有解压器报出的 Z_DATA_ERROR / ERR_ZLIB_* 等才换成可操作的中文说明。
  if (isFileSystemErrorCode(code)) return error as Error;
  return new CodexCompressedReadError(
    `无法解压 Codex 压缩会话 ${escapeControlChars(filePath)}：zstd 数据无法读取（文件可能损坏、只写了一半，或不是完整的 .jsonl.zst）`,
    { cause: error },
  );
}

async function* iterateCompressedLines(filePath: string): AsyncGenerator<string> {
  const factory = zstdDecompressorFactory();
  if (!factory) {
    throw new CodexCompressedReadError(
      `无法读取 Codex 压缩会话 ${escapeControlChars(filePath)}：${compressedRolloutSupport().reason}`,
    );
  }
  const source = createReadStream(filePath);
  const decompressor = factory();
  const output = new PassThrough();
  const done = pipeline(source, decompressor, output);
  // 消费方只取首行就会提前结束，pipeline 随之中断；这里先接住，避免未处理的 rejection。
  done.catch(() => {});
  const lines = createInterface({ input: output, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      yield line.endsWith('\r') ? line.slice(0, -1) : line;
    }
    // 行迭代正常结束不代表 zstd 流完整：末尾被截断时 readline 可能只丢最后半行，
    // 解压器自己的校验错误要在这里补上。
    await done;
  } catch (error) {
    throw wrapDecompressError(filePath, error);
  } finally {
    lines.close();
    source.destroy();
    decompressor.destroy();
    output.destroy();
  }
}

/** 逐行读取 rollout：普通 `.jsonl` 仍走公共流式实现，`.jsonl.zst` 流式解压，不整份读入内存。 */
export async function* iterateRolloutLines(filePath: string): AsyncGenerator<string> {
  if (!isCompressedRolloutPath(filePath)) {
    yield* iterateFileLines(filePath);
    return;
  }
  yield* iterateCompressedLines(filePath);
}

/** 只取压缩 rollout 的首行（session_meta）；解压到首个换行即停止。 */
export async function readFirstCompressedLine(filePath: string): Promise<string> {
  for await (const line of iterateCompressedLines(filePath)) return line;
  return '';
}

/**
 * 数 rollout 里的坏行：明文与 `.jsonl.zst` 共用同一判据，压缩副本流式解压。
 *
 * 这是搜索索引的坏行入口。缺省实现只看 `.jsonl`，对 `.zst` 会直接返回 0——
 * 那等于把「没数过」缓存成「没有坏行」，所以 Codex 适配器必须声明 `scanBadLines`。
 */
export async function scanRolloutBadLines(filePath: string): Promise<BadLinesScan> {
  return scanUnparsableLines(iterateRolloutLines(filePath), filePath);
}
