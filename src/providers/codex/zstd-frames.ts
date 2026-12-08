import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { PassThrough, Readable, type Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { escapeControlChars } from '../../core/display.js';

/**
 * zstd 帧拼接解码（第 674 轮）。
 *
 * zstd 规范允许一个文件按顺序拼接多个 frame，并可夹带 skippable frame；Node 到 24.22
 * （v26 线到 26.10）才解码拼接帧，24.20 之前连截断的帧也会静默返回半份输出（本机 24.19.0
 * 实测；修复前是否只解第一帧还取决于 chunk 边界）。Watch 的
 * `.jsonl.zst` 是长期保存的会话副本，可能来自其它工具或旧版本，不能假定「恰好一帧且完整」。
 *
 * 这里按 zstd 帧格式（RFC 8878）流式遍历：帧头 → 块头 / 块数据 → 可选校验和；
 * 每个 frame 交给一个独立的解压器，解压输出按顺序拼接。结构在末尾必须恰好结束于
 * 帧边界，否则抛 `ZstdFrameStructureError`（由调用方翻成中文可读原因），绝不静默截断。
 * 解析只缓存头部与一个源 chunk，块数据直接透传给解压器，不会把整份文件读进内存。
 */

const ZSTD_MAGIC = 0xfd2fb528;
const SKIPPABLE_MAGIC = 0x184d2a50;
const SKIPPABLE_MASK = 0xfffffff0;
const MAX_BLOCK_SIZE = 128 * 1024;

/** 结构问题（截断 / 尾随垃圾 / 不认识的帧头）。消息是中文短原因，供调用方拼进既有文案。 */
export class ZstdFrameStructureError extends Error {
  constructor(public detail: string) {
    super(detail);
    this.name = 'ZstdFrameStructureError';
  }
}

/** 以精确读取为主的字节源：只保留一个尚未消费的源 chunk，避免整份缓冲。 */
class ByteSource {
  private readonly iterator: AsyncIterator<Buffer>;
  private pending: Buffer = Buffer.alloc(0);
  private ended = false;
  private consumed = 0;

  constructor(stream: Readable) {
    this.iterator = stream[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  }

  get offset(): number {
    return this.consumed;
  }

  private async pull(): Promise<void> {
    if (this.ended) return;
    const next = await this.iterator.next();
    if (next.done) {
      this.ended = true;
      return;
    }
    const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value as Uint8Array);
    this.pending = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);
  }

  async hasMore(): Promise<boolean> {
    while (this.pending.length === 0 && !this.ended) await this.pull();
    return this.pending.length > 0;
  }

  async readExact(count: number): Promise<Buffer> {
    while (this.pending.length < count && !this.ended) await this.pull();
    if (this.pending.length < count) {
      throw new ZstdFrameStructureError(
        `文件在偏移 ${this.offset} 处提前结束（还需要 ${count - this.pending.length} 字节，可能只写了一半）`,
      );
    }
    const out = this.pending.subarray(0, count);
    this.pending = this.pending.subarray(count);
    this.consumed += count;
    return out;
  }

  /** 产出接下来的 count 个字节（块数据），边读边交出去。 */
  async *readStream(count: number): AsyncGenerator<Buffer> {
    let remaining = count;
    while (remaining > 0) {
      while (this.pending.length === 0 && !this.ended) await this.pull();
      if (this.pending.length === 0) {
        throw new ZstdFrameStructureError(
          `文件在偏移 ${this.offset} 处提前结束（块数据还缺 ${remaining} 字节，可能只写了一半）`,
        );
      }
      const take = Math.min(remaining, this.pending.length);
      const out = this.pending.subarray(0, take);
      this.pending = this.pending.subarray(take);
      this.consumed += take;
      remaining -= take;
      yield out;
    }
  }

  async skip(count: number): Promise<void> {
    for await (const _chunk of this.readStream(count)) {
      // 丢弃：skippable frame 的载荷不进入会话内容
    }
  }
}

/** 一个 frame 的原始字节流（含 magic 与校验和），结构解析与透传在同一个生成器里完成。 */
async function* frameBytes(reader: ByteSource, magic: Buffer): AsyncGenerator<Buffer> {
  yield magic;

  const descriptorBuf = await reader.readExact(1);
  yield descriptorBuf;
  const descriptor = descriptorBuf[0]!;
  // bit4（unused）与 bit3（reserved）按规范必须为 0；置位说明不是我们能安全跳过的帧。
  if ((descriptor & 0x18) !== 0) {
    throw new ZstdFrameStructureError('帧头保留了不支持的标志位（可能不是 zstd 数据）');
  }
  const fcsFlag = descriptor >> 6;
  const singleSegment = (descriptor >> 5) & 1;
  const contentChecksum = (descriptor >> 2) & 1;
  const dictFlag = descriptor & 0x03;

  if (!singleSegment) yield await reader.readExact(1); // Window_Descriptor
  const dictSize = [0, 1, 2, 4][dictFlag]!;
  if (dictSize > 0) yield await reader.readExact(dictSize);
  let fcsSize = [0, 2, 4, 8][fcsFlag]!;
  if (fcsFlag === 0 && singleSegment) fcsSize = 1;
  if (fcsSize > 0) yield await reader.readExact(fcsSize);

  for (;;) {
    const block = await reader.readExact(3);
    yield block;
    const value = block[0]! | (block[1]! << 8) | (block[2]! << 16);
    const lastBlock = (value & 1) === 1;
    const blockType = (value >> 1) & 0x03;
    const blockSize = value >>> 3;
    if (blockType === 3) {
      throw new ZstdFrameStructureError('块类型是保留值（文件可能损坏）');
    }
    if (blockType !== 1 && blockSize > MAX_BLOCK_SIZE) {
      throw new ZstdFrameStructureError(`块大小 ${blockSize} 超过 zstd 上限 ${MAX_BLOCK_SIZE}`);
    }
    // RLE 块在头里写展开后的大小，载荷固定 1 字节；raw / compressed 的载荷就是块大小。
    const payloadSize = blockType === 1 ? 1 : blockSize;
    for await (const chunk of reader.readStream(payloadSize)) yield chunk;
    if (lastBlock) break;
  }

  if (contentChecksum) yield await reader.readExact(4);
}

/**
 * 流式解压 `.jsonl.zst`，支持任意数量的拼接帧与 skippable frame。
 * `factory` 由调用方提供（同一处负责判断当前 Node 是否有 zstd 能力）。
 */
export async function* decodeZstdFrames(
  filePath: string,
  factory: () => Transform,
): AsyncGenerator<Buffer> {
  // FIFO / 设备文件在 open 上会永久阻塞或无限读入，必须先判类型（与 read-text.ts 同口径）。
  // stat 本身失败时不抢先改写错误：交给 createReadStream 保持原有 errno 语义。
  try {
    const info = await stat(filePath);
    if (!info.isFile()) {
      throw new ZstdFrameStructureError(
        `不是普通文件（可能是命名管道 FIFO 或设备文件），拒绝读取：${escapeControlChars(filePath)}`,
      );
    }
  } catch (error) {
    if (error instanceof ZstdFrameStructureError) throw error;
  }
  const source = createReadStream(filePath);
  const reader = new ByteSource(source);
  try {
    while (await reader.hasMore()) {
      const magicBuf = await reader.readExact(4);
      const magic = magicBuf.readUInt32LE(0);
      if ((magic & SKIPPABLE_MASK) >>> 0 === SKIPPABLE_MAGIC) {
        const length = (await reader.readExact(4)).readUInt32LE(0);
        await reader.skip(length);
        continue;
      }
      if (magic !== ZSTD_MAGIC) {
        throw new ZstdFrameStructureError(
          `偏移 ${reader.offset - 4} 处不是 zstd 帧（完整帧之后有无法识别的字节，文件可能被改坏或不是完整的 .jsonl.zst）`,
        );
      }

      const readable = Readable.from(frameBytes(reader, magicBuf));
      const decompressor = factory();
      const output = new PassThrough();
      const done = pipeline(readable, decompressor, output);
      // 消费方只取首行就会提前结束，pipeline 随之中断；先接住，避免未处理的 rejection。
      done.catch(() => {});
      try {
        for await (const chunk of output) yield chunk as Buffer;
        await done;
      } finally {
        readable.destroy();
        decompressor.destroy();
        output.destroy();
      }
    }
  } finally {
    source.destroy();
  }
}
