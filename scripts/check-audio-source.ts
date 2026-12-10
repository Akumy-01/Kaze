import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ArchiveAudioSource } from '../src/main/acquisition/archive.ts'
import { downloadFlac } from '../src/main/acquisition/download.ts'

// Explicit, opt-in network check. Only a reviewed CC BY source; no credentials or commercial streams.
const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'kaze-live-source-'))
try {
  const fetcher = (url: string, init?: RequestInit) => fetch(url, init)
  const source = new ArchiveAudioSource(fetcher)
  const signal = AbortSignal.timeout(120000)
  const candidates = await source.search({ title: '' }, signal)
  if (!candidates.length) throw new Error('No authorized original FLAC is currently available')
  const selected = [...candidates].sort((a, b) => a.size - b.size)[0]
  const resolved = await source.resolve(selected.id, signal)
  const result = await downloadFlac(resolved, directory, fetcher, signal)
  console.log(JSON.stringify({ checkedAt: new Date().toISOString(), title: selected.title, artist: selected.artist, bytes: selected.size,
    sourceUrl: selected.sourceUrl, license: selected.license, sha256: result.sha256, availableTracks: candidates.length,
    validation: 'size, source MD5, SHA-256, native FLAC structure and parsed duration; original bytes preserved' }, null, 2))
} finally { await fs.rm(directory, { recursive: true, force: true }) }
