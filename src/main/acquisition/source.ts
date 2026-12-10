import type { AcquisitionQuery, AudioCandidate } from '../../shared/acquisition'

export interface ResolvedAudio {
  candidate: AudioCandidate
  urls: string[]
  md5: string
}

/** Only adapters reviewed for download permission may be registered in the main process. */
export interface AudioSource {
  id: string
  search(query: AcquisitionQuery, signal: AbortSignal): Promise<AudioCandidate[]>
  resolve(id: string, signal: AbortSignal): Promise<ResolvedAudio>
}

export type FetchAudio = (url: string, init?: RequestInit) => Promise<Response>

export class SourceAccessError extends Error {}

export const isArchiveDataHost = (host: string) => /^(?:ia\d+\.(?:us\.)?|dn\d+\.ca\.)archive\.org$/.test(host)

/** Redirects are followed explicitly so every hop remains on the source's media hosts. */
export function archiveUrl(value: string): URL {
  const u = new URL(value)
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443') ||
    !(u.hostname === 'archive.org' || isArchiveDataHost(u.hostname))) {
    throw new Error('音源返回了未获准的下载地址')
  }
  return u
}

export async function archiveFetch(fetcher: FetchAudio, url: string, signal: AbortSignal): Promise<Response> {
  for (let hop = 0; hop < 6; hop++) {
    archiveUrl(url)
    const res = await fetcher(url, { signal, redirect: 'manual', headers: { 'User-Agent': 'Kaze/1.1 (https://github.com/Akumy-01/Kaze)', 'Accept-Encoding': 'identity' } })
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers.get('location')
      await res.body?.cancel()
      if (!location) throw new Error('音源重定向缺少地址')
      url = new URL(location, url).href
      continue
    }
    if (!res.ok || res.status !== 200) {
      await res.body?.cancel()
      if ([401, 403, 429].includes(res.status)) throw new SourceAccessError(`音源拒绝访问或限制请求 (HTTP ${res.status})，请稍后重试`)
      throw new Error(`音源请求失败 (HTTP ${res.status})`)
    }
    return res
  }
  throw new Error('音源重定向次数过多')
}

export async function readLimited(res: Response, maxBytes: number): Promise<Buffer> {
  if (!res.body) throw new Error('音源响应为空')
  const chunks: Buffer[] = []
  let length = 0
  const reader = res.body.getReader()
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > maxBytes) throw new Error('音源响应超出大小限制')
      chunks.push(Buffer.from(value))
    }
    return Buffer.concat(chunks)
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
