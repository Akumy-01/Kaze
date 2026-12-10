export interface AcquisitionQuery {
  title: string
  artist?: string
  album?: string
  duration?: number
  isrc?: string
}

export interface AudioLicense {
  name: string
  url: string
  evidenceUrl: string
  attribution: string
}

export interface AudioCandidate {
  providerId: string
  id: string
  title: string
  artist: string
  album: string
  duration?: number
  isrc?: string
  sourceUrl: string
  license: AudioLicense
  size: number
  score: number
  match: 'isrc' | 'metadata' | 'browse'
  quality: 'FLAC (source original)'
}

export interface AcquisitionSearch {
  candidates: AudioCandidate[]
  warnings: string[]
}

export interface AcquisitionJob {
  id: string
  candidate: AudioCandidate
  state: 'queued' | 'resolving' | 'downloading' | 'validating' | 'importing' | 'completed' | 'failed' | 'cancelled'
  received: number
  total: number
  filePath?: string
  trackId?: string
  error?: string
  sha256?: string
}
