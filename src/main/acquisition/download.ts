import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, promises as fs } from 'node:fs'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { parseFile } from 'music-metadata'
import { archiveFetch, SourceAccessError, type FetchAudio, type ResolvedAudio } from './source.ts'
import { MAX_AUDIO_BYTES } from './archive.ts'

export interface DownloadProgress { state: 'downloading' | 'validating'; received: number; total: number }
export interface DownloadResult { filePath: string; sha256: string; reused: boolean }

export function safeName(value: string): string {
  const name = value.normalize('NFKC').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 60).replace(/[.\s]+$/g, '')
  return !name || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name) ? `_${name || 'track'}` : name
}

export async function validateFlac(file: string, expectedDuration?: number): Promise<void> {
  const fh = await fs.open(file, 'r')
  try {
    const { size } = await fh.stat()
    const header = Buffer.alloc(42)
    if ((await fh.read(header, 0, 42, 0)).bytesRead !== 42 || header.toString('ascii', 0, 4) !== 'fLaC' ||
      (header[4] & 0x7f) !== 0 || header.readUIntBE(5, 3) !== 34) throw new Error('文件不是有效的原生 FLAC')
    const streamInfo = header.readBigUInt64BE(18)
    const sampleRate = Number(streamInfo >> 44n)
    const samples = Number(streamInfo & 0xfffffffffn)
    const bits = Number((streamInfo >> 36n) & 31n) + 1
    if (!sampleRate || !samples || bits < 4 || bits > 32) throw new Error('FLAC STREAMINFO 无效')
    let offset = 4, last = false, blocks = 0
    const block = Buffer.alloc(4)
    while (!last) {
      if (++blocks > 1000 || offset > 16 * 1024 * 1024 || (await fh.read(block, 0, 4, offset)).bytesRead !== 4 || (block[0] & 0x7f) === 127) {
        throw new Error('FLAC 元数据损坏')
      }
      last = !!(block[0] & 0x80)
      offset += 4 + block.readUIntBE(1, 3)
      if (offset >= size) throw new Error('FLAC 文件不完整')
    }
    const sync = Buffer.alloc(2)
    await fh.read(sync, 0, 2, offset)
    if (sync[0] !== 0xff || (sync[1] & 0xfc) !== 0xf8) throw new Error('FLAC 缺少音频帧')
    const duration = samples / sampleRate
    if (expectedDuration && Math.abs(duration - expectedDuration) > Math.max(3, expectedDuration * 0.02)) throw new Error('FLAC 时长与音源曲目不符')
  } finally { await fh.close() }
  const metadata = await parseFile(file, { duration: true, skipCovers: true })
  if (metadata.format.container !== 'FLAC' || metadata.format.lossless !== true || !metadata.format.duration) throw new Error('FLAC 解析失败')
}

async function hashes(file: string, signal: AbortSignal) {
  const md5 = createHash('md5'), sha256 = createHash('sha256')
  let size = 0
  for await (const chunk of createReadStream(file, { signal })) {
    size += chunk.length
    md5.update(chunk); sha256.update(chunk)
  }
  return { md5: md5.digest('hex'), sha256: sha256.digest('hex'), size }
}

/** Stage and validate bytes before publishing a directory atomically; never overwrite library files. */
export async function downloadFlac(
  audio: ResolvedAudio, destination: string, fetcher: FetchAudio, signal: AbortSignal,
  progress: (value: DownloadProgress) => void = () => {}, options: { idleTimeoutMs?: number } = {}
): Promise<DownloadResult> {
  const { candidate } = audio
  if (!Number.isSafeInteger(candidate.size) || candidate.size < 42 || candidate.size > MAX_AUDIO_BYTES || !/^[\da-f]{32}$/i.test(audio.md5)) throw new Error('音源缺少完整性校验信息')
  await fs.mkdir(destination, { recursive: true })
  const key = createHash('sha256').update(`${candidate.providerId}/${candidate.id}`).digest('hex').slice(0, 12)
  const finalDir = path.join(destination, `${safeName(candidate.artist)} - ${safeName(candidate.title)} [${key}]`)
  const filename = `${safeName(candidate.title)}.flac`
  const finalFile = path.join(finalDir, filename)
  const receipt = (sha256: string) => JSON.stringify({
    version: 1, providerId: candidate.providerId, sourceId: candidate.id, title: candidate.title, artist: candidate.artist,
    album: candidate.album, sourceUrl: candidate.sourceUrl, license: candidate.license,
    acquiredAt: new Date().toISOString(), sourceMd5: audio.md5, sha256, size: candidate.size,
    changes: 'None. Original source bytes preserved.',
    validation: 'Source size and MD5, SHA-256 receipt, FLAC STREAMINFO, frame sync and metadata. Not proof of lossless mastering.'
  }, null, 2)
  try {
    await fs.stat(finalDir)
    const existing = await hashes(finalFile, signal)
    if (existing.size !== candidate.size || existing.md5 !== audio.md5) throw new Error('目标文件已存在且与音源不一致，请先检查文件')
    await validateFlac(finalFile, candidate.duration)
    const receiptFile = path.join(finalDir, 'source.json')
    try {
      const saved = JSON.parse(await fs.readFile(receiptFile, 'utf8'))
      if (saved.sourceId !== candidate.id || saved.sha256 !== existing.sha256 || saved.license?.url !== candidate.license.url) throw new Error('目标文件的来源记录已变更，请先检查文件')
    } catch (error: any) {
      if (error?.code !== 'ENOENT') throw error
      await fs.writeFile(receiptFile, receipt(existing.sha256), { flag: 'wx' })
    }
    return { filePath: finalFile, sha256: existing.sha256, reused: true }
  } catch (error: any) { if (error?.code !== 'ENOENT') throw error }

  let lastError: unknown = new Error('没有可用的下载地址')
  for (const url of audio.urls) {
    signal.throwIfAborted()
    const attempt = new AbortController()
    const transferSignal = AbortSignal.any([signal, attempt.signal])
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    const heartbeat = () => {
      clearTimeout(idleTimer)
      idleTimer = setTimeout(() => attempt.abort(new Error('音源连接无进度，已尝试备用节点')), options.idleTimeoutMs ?? 20000)
    }
    const tempDir = await fs.mkdtemp(path.join(destination, '.kaze-download-'))
    const temporary = path.join(tempDir, `${randomUUID()}.flac`)
    try {
      heartbeat()
      progress({ state: 'downloading', received: 0, total: candidate.size })
      const response = await archiveFetch(fetcher, url, transferSignal)
      if (!response.body) throw new Error('音源响应为空')
      const contentLength = response.headers.get('content-length')
      if (contentLength !== null && Number(contentLength) !== candidate.size) {
        await response.body.cancel()
        throw new Error('音源文件大小已变化，请重新搜索')
      }
      const md5 = createHash('md5'), sha256 = createHash('sha256')
      let received = 0, lastEmit = 0
      const meter = new Transform({ transform(chunk: Buffer, _encoding, callback) {
        heartbeat()
        received += chunk.length
        if (received > candidate.size || received > MAX_AUDIO_BYTES) return callback(new Error('下载超过音源声明的大小'))
        md5.update(chunk); sha256.update(chunk)
        if (Date.now() - lastEmit > 120 || received === candidate.size) {
          progress({ state: 'downloading', received, total: candidate.size }); lastEmit = Date.now()
        }
        callback(null, chunk)
      } })
      // Use the standard reader contract: Electron and Node may supply different stream realms.
      const reader = response.body.getReader()
      const incoming = new Readable({
        read() {
          void reader.read().then(({ value, done }) => this.push(done ? null : Buffer.from(value)), error => this.destroy(error))
        },
        destroy(error, callback) {
          // Some network bodies keep cancel() pending while a stalled socket closes.
          // Finish stream destruction promptly so cancellation and fallback can clean up the file.
          void reader.cancel(error).catch(() => {}).finally(() => reader.releaseLock())
          callback(error)
        }
      })
      await pipeline(incoming, meter, createWriteStream(temporary, { flags: 'wx' }), { signal: transferSignal })
      clearTimeout(idleTimer)
      progress({ state: 'validating', received, total: candidate.size })
      if (received !== candidate.size || md5.digest('hex') !== audio.md5) throw new Error('FLAC 完整性校验失败（大小或 MD5 不一致）')
      const digest = sha256.digest('hex')
      await validateFlac(temporary, candidate.duration)
      signal.throwIfAborted()
      const staged = path.join(tempDir, filename)
      await fs.rename(temporary, staged)
      await fs.writeFile(path.join(tempDir, 'source.json'), receipt(digest), { flag: 'wx' })
      signal.throwIfAborted()
      await fs.rename(tempDir, finalDir)
      return { filePath: finalFile, sha256: digest, reused: false }
    } catch (error) {
      if (error instanceof SourceAccessError) throw error
      lastError = error
      signal.throwIfAborted()
    } finally {
      clearTimeout(idleTimer)
      await fs.rm(tempDir, { recursive: true, force: true })
    }
  }
  throw lastError
}
