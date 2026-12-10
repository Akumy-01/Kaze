import type { AcquisitionQuery, AudioCandidate } from '../../shared/acquisition'
import { matchTrack } from './matching.ts'
import { archiveFetch, isArchiveDataHost, readLimited, type AudioSource, type FetchAudio, type ResolvedAudio } from './source.ts'

// Reviewed against the artist's own rights statement, independently of archive uploader metadata.
// This is deliberately a curated catalog, not an assertion that all Archive uploads are authorized.
export const REVIEWED_CATALOG = [{
  identifier: 'cz-blackhole',
  artist: 'Chris Zabriskie',
  album: 'The Black Hole',
  licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
  evidenceUrl: 'https://chriszabriskie.com/use/',
  reviewedOn: '2026-12-10'
}] as const

export const MAX_AUDIO_BYTES = 1024 * 1024 * 1024
const text = (v: unknown) => typeof v === 'string' ? v.trim() : ''

export class ArchiveAudioSource implements AudioSource {
  readonly id = 'archive-reviewed'
  private fetcher: FetchAudio
  constructor(fetcher: FetchAudio) { this.fetcher = fetcher }

  private async tracks(identifier: string, signal: AbortSignal): Promise<ResolvedAudio[]> {
    const entry = REVIEWED_CATALOG.find(x => x.identifier === identifier)
    if (!entry) throw new Error('此目录尚未核实下载授权')
    const res = await archiveFetch(this.fetcher, `https://archive.org/metadata/${identifier}`, signal)
    const data = JSON.parse((await readLimited(res, 4 * 1024 * 1024)).toString('utf8'))
    const m = data.metadata
    if (!m || data.is_dark || data.is_restricted || m['access-restricted-item'] || m.is_dark || m.is_restricted || m.mediatype !== 'audio' ||
      m.creator !== entry.artist || text(m.licenseurl).replace(/^http:/, 'https:') !== entry.licenseUrl) {
      throw new Error('音源不可公开下载，或其许可与已核查记录不一致')
    }
    if (!Array.isArray(data.files)) throw new Error('音源未提供文件目录')
    return data.files.flatMap((f: Record<string, unknown>) => {
      const name = text(f.name), size = Number(f.size), md5 = text(f.md5)
      if (f.source !== 'original' || f.private || f.is_restricted || !/\.flac$/i.test(name) || !/^flac$/i.test(text(f.format)) ||
        !name || /[\\\x00-\x1f]/.test(name) || name.split('/').some(p => p === '..' || p === '.' || !p) ||
        !Number.isSafeInteger(size) || size < 42 || size > MAX_AUDIO_BYTES || !/^[\da-f]{32}$/i.test(md5) ||
        (f.licenseurl && text(f.licenseurl).replace(/^http:/, 'https:') !== entry.licenseUrl) ||
        (f.artist && f.artist !== entry.artist) || (f.creator && f.creator !== entry.artist)) return []
      const title = text(f.title) || name.replace(/\.flac$/i, '').replace(/^\d+[\s.-]+/, '')
      const duration = Number(f.length)
      const candidate: AudioCandidate = {
        providerId: this.id, id: `${identifier}/${name}`, title, artist: entry.artist, album: text(f.album) || entry.album,
        duration: duration > 0 && Number.isFinite(duration) ? duration : undefined,
        isrc: /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/i.test(text(f.isrc)) ? text(f.isrc).toUpperCase() : undefined,
        sourceUrl: `https://archive.org/details/${identifier}`,
        license: { name: 'CC BY 4.0', url: entry.licenseUrl, evidenceUrl: entry.evidenceUrl,
          attribution: `“${title}” — ${entry.artist}, ${entry.album}. CC BY 4.0. https://chriszabriskie.com/` },
        size, quality: 'FLAC (source original)', score: 0, match: 'browse'
      }
      const encoded = name.split('/').map(encodeURIComponent).join('/')
      const urls = [`https://archive.org/download/${identifier}/${encoded}`]
      // Archive's own alternate data nodes; every address is still checked at every redirect.
      for (const server of [data.d1, data.d2]) {
        if (typeof server === 'string' && isArchiveDataHost(server) && /^\/\d+\/items\/[\w.-]+$/.test(text(data.dir))) {
          urls.push(`https://${server}${data.dir}/${encoded}`)
        }
      }
      return [{ candidate, urls: [...new Set(urls)], md5: md5.toLowerCase() }]
    })
  }

  async search(query: AcquisitionQuery, signal: AbortSignal): Promise<AudioCandidate[]> {
    const candidates: AudioCandidate[] = []
    for (const entry of REVIEWED_CATALOG) {
      for (const { candidate } of await this.tracks(entry.identifier, signal)) {
        const match = matchTrack(query, candidate)
        if (match) candidates.push({ ...candidate, ...match })
      }
    }
    return candidates.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
  }

  async resolve(id: string, signal: AbortSignal): Promise<ResolvedAudio> {
    if (typeof id !== 'string' || id.length > 1024) throw new Error('无效的音源曲目')
    const identifier = id.split('/')[0]
    const found = (await this.tracks(identifier, signal)).find(x => x.candidate.id === id)
    if (!found) throw new Error('原始 FLAC 已不可用或未获准下载')
    return found
  }
}
