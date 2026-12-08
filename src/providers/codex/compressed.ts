import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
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

type RolloutLinePosition = {
  line: string;
  /** 从文件开头（压缩输入从解压后的开头）起计，包含该行实际存在的换行。 */
  endByteOffset: number;
};

function decodeLine(bytes: Buffer): string {
  const end = bytes.at(-1) === 0x0d ? bytes.length - 1 : bytes.length;
  return bytes.toString('utf8', 0, end);
}

async function* linesWithOffsets(chunks: AsyncIterable<Buffer>, acceptBareCr = false): AsyncGenerator<RolloutLinePosition> {
  let chunkOffset = 0;
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  let lineBeforeTrailingCr: string | undefined;
  function takeLine(tail: Buffer): string {
    // 先拼完整行的字节，再解码；UTF-8 字符可能跨读块或 zstd 帧。
    if (pendingBytes === 0) return decodeLine(tail);
    pending.push(tail);
    const line = decodeLine(Buffer.concat(pending, pendingBytes + tail.length));
    pending = [];
    pendingBytes = 0;
    return line;
  }
  for await (const chunk of chunks) {
    if (chunk.length === 0) continue;
    let start = 0;
    // 明文原先用 readline，除 LF 和 CRLF 外也支持裸 CR。块尾 CR 要等下个字节才能确定长度。
    if (lineBeforeTrailingCr !== undefined) {
      if (chunk[0] === 0x0a) start = 1;
      yield { line: lineBeforeTrailingCr, endByteOffset: chunkOffset + start };
      lineBeforeTrailingCr = undefined;
    }
    let lf = chunk.indexOf(0x0a, start);
    let cr = acceptBareCr ? chunk.indexOf(0x0d, start) : -1;
    while (lf !== -1 || cr !== -1) {
      const atCr = cr !== -1 && (lf === -1 || cr < lf);
      const delimiter = atCr ? cr : lf;
      // CR 也放进解码范围，让 decodeLine 只剥掉作为行尾的那一个 CR。
      const line = takeLine(chunk.subarray(start, delimiter + Number(atCr)));
      start = delimiter + 1;
      if (atCr && start === chunk.length) {
        lineBeforeTrailingCr = line;
        break;
      }
      if (atCr && chunk[start] === 0x0a) start++;
      yield { line, endByteOffset: chunkOffset + start };
      if (lf !== -1 && lf < start) lf = chunk.indexOf(0x0a, start);
      if (cr !== -1 && cr < start) cr = chunk.indexOf(0x0d, start);
    }
    if (start < chunk.length) {
      pending.push(chunk.subarray(start));
      pendingBytes += chunk.length - start;
    }
    chunkOffset += chunk.length;
  }
  if (lineBeforeTrailingCr !== undefined) {
    yield { line: lineBeforeTrailingCr, endByteOffset: chunkOffset };
  } else if (pendingBytes > 0) {
    yield { line: decodeLine(Buffer.concat(pending, pendingBytes)), endByteOffset: chunkOffset };
  }
}

/** 按实际字节位置读取祖先；不会从已解码的字符串反推源文件长度。 */
export async function* iterateRolloutLinesWithOffsets(filePath: string): AsyncGenerator<RolloutLinePosition> {
  if (!isCompressedRolloutPath(filePath)) {
    // 与 iterateFileLines 同口径：FIFO / 设备文件不能交给 createReadStream（open 会永久阻塞）。
    // stat 失败时不抢先改写错误，交给流保持原有 errno 语义。
    const info = await stat(filePath).catch(() => null);
    if (info && !info.isFile()) {
      throw new Error(`不是普通文件（可能是命名管道 FIFO 或设备文件），拒绝读取：${escapeControlChars(filePath)}`);
    }
    const stream = createReadStream(filePath);
    try {
      yield* linesWithOffsets(stream, true);
    } finally {
      stream.destroy();
    }
    return;
  }
  const factory = zstdDecompressorFactory();
  if (!factory) {
    throw new CodexCompressedReadError(
      `无法读取 Codex 压缩会话 ${escapeControlChars(filePath)}：${compressedRolloutSupport().reason}`,
    );
  }
  try {
    yield* linesWithOffsets(decodeZstdFrames(filePath, factory));
  } catch (error) {
    throw wrapDecompressError(filePath, error);
  }
}

async function* iterateCompressedLines(filePath: string): AsyncGenerator<string> {
  for await (const { line } of iterateRolloutLinesWithOffsets(filePath)) yield line;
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
