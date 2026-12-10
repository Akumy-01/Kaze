import type { AcquisitionQuery, AudioCandidate } from '../../shared/acquisition'

const normalize = (s: string) => s.normalize('NFKC').toLocaleLowerCase('en').replace(/[^\p{L}\p{N}]/gu, '')
const isrc = (s?: string) => (s ?? '').replace(/[-\s]/g, '').toUpperCase()
const versions = (s: string) => [...new Set(s.toLowerCase().match(/\b(live|remix|remaster(?:ed)?|instrumental|acoustic|karaoke|edit|demo)\b/g) ?? [])].sort().join(',')

function similarity(a: string, b: string): number {
  a = normalize(a); b = normalize(b)
  if (!a || !b) return 0
  if (a === b) return 1
  const grams = (s: string) => {
    const m = new Map<string, number>()
    for (let i = 0; i < s.length - 1; i++) m.set(s.slice(i, i + 2), (m.get(s.slice(i, i + 2)) ?? 0) + 1)
    return m
  }
  const x = grams(a), y = grams(b)
  let shared = 0
  for (const [g, n] of x) shared += Math.min(n, y.get(g) ?? 0)
  return 2 * shared / Math.max(1, a.length + b.length - 2)
}

/** Conflicting recording IDs and version markers are never silently treated as matches. */
export function matchTrack(q: AcquisitionQuery, c: Pick<AudioCandidate, 'title' | 'artist' | 'album' | 'duration' | 'isrc'>): { score: number; match: AudioCandidate['match'] } | null {
  const a = isrc(q.isrc), b = isrc(c.isrc)
  if (a && b) return a === b ? { score: 100, match: 'isrc' } : null
  if (!q.title.trim() && !q.artist?.trim() && !a) return { score: 0, match: 'browse' }
  if (!q.title.trim()) return null
  if (versions(q.title) !== versions(c.title)) return null
  const title = similarity(q.title, c.title)
  const artist = q.artist?.trim() ? similarity(q.artist, c.artist) : 1
  if (title < 0.7 || artist < 0.65) return null
  if (q.duration && c.duration && Math.abs(q.duration - c.duration) > Math.max(3, q.duration * 0.02)) return null
  const album = q.album?.trim() ? similarity(q.album, c.album) : 1
  return { score: Math.round((title * 0.6 + artist * 0.3 + album * 0.1) * 100), match: 'metadata' }
}

export function sameRecording(a: AudioCandidate, b: AudioCandidate): boolean {
  if (a.providerId === b.providerId && a.id === b.id) return true
  const result = matchTrack(a, b)
  // Fallback requires an ISRC, or exact title/artist/album and a known matching duration.
  return result?.match === 'isrc' || (!!a.duration && !!b.duration && result?.score === 100 && !!a.album && normalize(a.album) === normalize(b.album))
}

export function unchangedIdentity(a: AudioCandidate, b: AudioCandidate): boolean {
  return a.providerId === b.providerId && a.id === b.id && normalize(a.title) === normalize(b.title) &&
    normalize(a.artist) === normalize(b.artist) && normalize(a.album) === normalize(b.album) &&
    (!a.isrc || isrc(a.isrc) === isrc(b.isrc)) &&
    (!a.duration || (!!b.duration && Math.abs(a.duration - b.duration) <= Math.max(3, a.duration * .02)))
}
