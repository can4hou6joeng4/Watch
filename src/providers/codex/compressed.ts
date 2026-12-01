import { StringDecoder } from 'node:string_decoder';
import type { Transform } from 'node:stream';
import * as zlib from 'node:zlib';
import { escapeControlChars } from '../../core/display.js';
import { scanUnparsableLines, type BadLinesScan } from '../../core/jsonl.js';
import {
  COMPRESSED_SESSION_SUFFIX,
  isCompressedSessionPath,
  isFileSystemErrorCode,
  iterateFileLines,
} from '../../core/read-text.js';
import { decodeZstdFrames, ZstdFrameStructureError } from './zstd-frames.js';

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
  const detail = error instanceof ZstdFrameStructureError ? `；${error.detail}` : '';
  return new CodexCompressedReadError(
    `无法解压 Codex 压缩会话 ${escapeControlChars(filePath)}：zstd 数据无法读取（文件可能损坏、只写了一半，或不是完整的 .jsonl.zst）${detail}`,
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
  // 逐帧遍历 + 逐帧解压（第 674 轮）：Node 24.22 之前只解第一帧且不报错，24.20 之前
  // 帧被截断时还会静默返回半份输出。分行自己用 StringDecoder 处理跨 chunk 的多字节
  // 字符；readline 对输入流错误的转发依赖监听器，换成生成器后错误会直接抛给调用方。
  try {
    const decoder = new StringDecoder('utf8');
    let buffer = '';
    for await (const chunk of decodeZstdFrames(filePath, factory)) {
      buffer += decoder.write(chunk);
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        yield line.endsWith('\r') ? line.slice(0, -1) : line;
        index = buffer.indexOf('\n');
      }
    }
    buffer += decoder.end();
    if (buffer.length > 0) yield buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer;
  } catch (error) {
    throw wrapDecompressError(filePath, error);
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
