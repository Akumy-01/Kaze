import { randomUUID } from 'node:crypto'
import type { AcquisitionJob, AcquisitionQuery, AcquisitionSearch, AudioCandidate } from '../../shared/acquisition'
import { sameRecording, unchangedIdentity } from './matching.ts'
import { downloadFlac } from './download.ts'
import { SourceAccessError, type AudioSource, type FetchAudio } from './source.ts'

interface ServiceOptions {
  sources: AudioSource[]
  destination: string
  fetcher: FetchAudio
  importFile: (file: string) => Promise<string>
  changed: (jobs: AcquisitionJob[]) => void
  timeoutMs?: number
}

const active = (job: AcquisitionJob) => !['completed', 'failed', 'cancelled'].includes(job.state)
const candidateKey = (c: AudioCandidate) => `${c.providerId}:${c.id}`

export class AcquisitionService {
  private candidates = new Map<string, AudioCandidate>()
  private jobs: AcquisitionJob[] = []
  private controllers = new Map<string, AbortController>()
  private running = false
  private pending: Promise<void> | null = null
  private options: ServiceOptions
  constructor(options: ServiceOptions) { this.options = options }

  snapshot(): AcquisitionJob[] { return structuredClone(this.jobs) }
  setDestination(destination: string): void {
    if (this.jobs.some(active)) throw new Error('请先完成或取消队列中的下载')
    this.options.destination = destination
  }
  private emit() { this.options.changed(this.snapshot()) }

  async search(query: AcquisitionQuery): Promise<AcquisitionSearch> {
    if (!query || typeof query.title !== 'string' || query.title.length > 200 ||
      ['artist', 'album', 'isrc'].some(k => (query as any)[k] !== undefined && (typeof (query as any)[k] !== 'string' || (query as any)[k].length > 200)) ||
      (query.duration !== undefined && (!Number.isFinite(query.duration) || query.duration <= 0))) throw new Error('无效的搜索条件')
    const result: AcquisitionSearch = { candidates: [], warnings: [] }
    const signal = AbortSignal.timeout(20000)
    for (const source of this.options.sources) {
      try { result.candidates.push(...await source.search(query, signal)) }
      catch (e) { result.warnings.push(`${source.id}: ${e instanceof Error ? e.message : '查询失败'}`) }
    }
    result.candidates.sort((a, b) => b.score - a.score)
    for (const c of result.candidates) this.candidates.set(candidateKey(c), structuredClone(c))
    // Bound the reviewed candidate cache; queue entries carry their own snapshots.
    while (this.candidates.size > 500) this.candidates.delete(this.candidates.keys().next().value!)
    return result
  }

  enqueue(key: string): AcquisitionJob {
    if (typeof key !== 'string') throw new Error('无效的音源曲目')
    const candidate = this.candidates.get(key)
    if (!candidate) throw new Error('请先搜索并选择一个已核查的音源')
    const duplicate = this.jobs.find(j => active(j) && candidateKey(j.candidate) === key)
    if (duplicate) return structuredClone(duplicate)
    if (this.jobs.filter(active).length >= 20) throw new Error('下载队列已满')
    this.jobs = this.jobs.filter(j => active(j)).concat(this.jobs.filter(j => !active(j)).slice(-79))
    const job: AcquisitionJob = { id: randomUUID(), candidate: structuredClone(candidate), state: 'queued', received: 0, total: candidate.size }
    this.jobs.push(job)
    this.emit()
    if (!this.pending) this.pending = this.drain().finally(() => { this.pending = null })
    return structuredClone(job)
  }

  cancel(id: string): void {
    const job = this.jobs.find(j => j.id === id)
    // Atomic publication/import is a short commit phase; cancelling it would leave ambiguous results.
    if (!job || !active(job) || job.state === 'importing') return
    this.controllers.get(id)?.abort()
    job.state = 'cancelled'
    this.emit()
  }

  async stop(): Promise<void> {
    for (const job of this.jobs) this.cancel(job.id)
    await this.pending
  }

  private async drain(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      for (;;) {
        const job = this.jobs.find(j => j.state === 'queued')
        if (!job) break
        const ctrl = new AbortController()
        this.controllers.set(job.id, ctrl)
        const signal = AbortSignal.any([ctrl.signal, AbortSignal.timeout(this.options.timeoutMs ?? 10 * 60 * 1000)])
        job.state = 'resolving'; this.emit()
        try {
          const alternatives = [job.candidate, ...[...this.candidates.values()].filter(c => candidateKey(c) !== candidateKey(job.candidate) && sameRecording(job.candidate, c))]
          let complete = false, failure: unknown
          for (const choice of alternatives) {
            signal.throwIfAborted()
            const source = this.options.sources.find(s => s.id === choice.providerId)
            if (!source) continue
            try {
              const audio = await source.resolve(choice.id, signal)
              if (!unchangedIdentity(choice, audio.candidate) || audio.candidate.license.url !== choice.license.url) throw new Error('音源身份或许可已变化，请重新搜索')
              const result = await downloadFlac(audio, this.options.destination, this.options.fetcher, signal, p => { Object.assign(job, p); this.emit() })
              // Publication succeeded. Finish library import even if cancellation arrived at the commit boundary.
              job.candidate = audio.candidate
              job.filePath = result.filePath; job.sha256 = result.sha256; job.state = 'importing'; this.emit()
              job.trackId = await this.options.importFile(result.filePath)
              job.received = job.total = audio.candidate.size
              job.state = 'completed'; complete = true
              break
            } catch (e) {
              if (e instanceof SourceAccessError) throw e
              failure = e
              if (job.filePath) break // An import failure retains the validated file for recovery; no second download.
              signal.throwIfAborted()
            }
          }
          if (!complete) throw failure ?? new Error('没有可用的授权音源')
        } catch (e) {
          job.state = ctrl.signal.aborted ? 'cancelled' : 'failed'
          job.error = signal.aborted && !ctrl.signal.aborted ? '下载超时，请重试' : e instanceof Error ? e.message : '下载失败'
        } finally { this.controllers.delete(job.id); this.emit() }
      }
    } finally { this.running = false }
  }
}
