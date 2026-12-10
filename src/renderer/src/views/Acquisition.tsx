import { useEffect, useRef, useState } from 'react'
import { Download, FolderOpen, Search, X, Play } from 'lucide-react'
import type { AcquisitionJob, AcquisitionSearch, AudioCandidate } from '../../../shared/acquisition'
import { useLibrary } from '../store/library'
import { usePlayer } from '../store/player'
import { toast, useUI } from '../store/ui'
import { fmtTime } from '../lib/format'
import './acquisition.css'

const stateLabel: Record<AcquisitionJob['state'], string> = { queued: '排队中', resolving: '核查授权与文件', downloading: '正在下载', validating: '校验 FLAC', importing: '导入音乐库', completed: '已加入音乐库', failed: '未完成', cancelled: '已取消' }
const terminal = (j: AcquisitionJob) => ['completed', 'failed', 'cancelled'].includes(j.state)
const message = (e: unknown) => e instanceof Error ? e.message : '操作失败'
const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`

export function AcquisitionView({ trackId }: { trackId?: string }) {
  const track = useLibrary(s => trackId ? s.byId.get(trackId) : undefined)
  const [title, setTitle] = useState(track?.title ?? '')
  const [artist, setArtist] = useState(track?.artist ?? '')
  const [isrc, setIsrc] = useState(track?.isrc ?? '')
  const [destination, setDestination] = useState('')
  const [result, setResult] = useState<AcquisitionSearch | null>(null)
  const [busy, setBusy] = useState(false)
  const [jobs, setJobs] = useState<AcquisitionJob[]>([])
  const searchId = useRef(0)

  useEffect(() => {
    let mounted = true, revision = 0
    const off = window.kaze.acquisition.onJobs(value => { revision++; if (mounted) setJobs(value) })
    window.kaze.acquisition.info().then(info => {
      if (!mounted) return
      setDestination(info.destination)
      if (!revision) setJobs(info.jobs)
    }).catch(e => toast(message(e), 'error'))
    return () => { mounted = false; searchId.current++; off() }
  }, [])

  async function search(browse = false) {
    const id = ++searchId.current
    setBusy(true); setResult(null)
    try {
      const useOriginal = track && title === track.title && artist === track.artist
      const found = await window.kaze.acquisition.search(browse ? { title: '' } : {
        title, artist, isrc, album: useOriginal ? track.album : undefined, duration: useOriginal ? track.duration || undefined : undefined
      })
      if (id === searchId.current) setResult(found)
    } catch (e) { if (id === searchId.current) toast(message(e), 'error') }
    finally { if (id === searchId.current) setBusy(false) }
  }

  async function enqueue(c: AudioCandidate) {
    try { await window.kaze.acquisition.enqueue(`${c.providerId}:${c.id}`) }
    catch (e) { toast(message(e), 'error') }
  }

  return <section className="acquisition-view">
    <div className="acquisition-heading"><span className="acquisition-symbol"><Download size={25} /></span><div>
      <h1>把音乐留在身边</h1><p>从已核查许可的音源获取原始 FLAC，校验后自动加入音乐库。</p>
    </div></div>
    <div className="acquisition-card">
      <div className="acquisition-card-title"><h2>查找音源</h2><span className="acquisition-badge">CC BY 4.0</span></div>
      <p className="acquisition-muted">当前目录：Chris Zabriskie · The Black Hole。可浏览全部曲目，或用歌名、艺人和 ISRC 匹配。没有匹配结果时，表示当前授权目录未提供该录音。</p>
      <form onSubmit={e => { e.preventDefault(); void search() }} className="acquisition-search">
        <label>歌名<input value={title} onChange={e => setTitle(e.target.value)} placeholder="例如 March to the Sky" maxLength={200} /></label>
        <label>艺人<input value={artist} onChange={e => setArtist(e.target.value)} placeholder="Chris Zabriskie" maxLength={200} /></label>
        <label>ISRC（可选）<input value={isrc} onChange={e => setIsrc(e.target.value)} maxLength={30} /></label>
        <button className="btn primary" disabled={busy || (!title.trim() && !isrc.trim())}><Search size={15} />{busy ? '正在查询…' : '搜索'}</button>
        <button className="btn" type="button" disabled={busy} onClick={() => void search(true)}>浏览授权目录</button>
      </form>
      <div className="acquisition-location"><FolderOpen size={15} /><span title={destination}>{destination || '读取下载目录…'}</span><button className="btn" disabled={jobs.some(j => !terminal(j))} onClick={() => { void window.kaze.acquisition.pickDestination().then(setDestination).catch(e => toast(message(e), 'error')) }}>更改目录</button></div>
    </div>

    {result && <div className="acquisition-card" aria-live="polite">
      <h2>可获取的曲目 <span className="acquisition-muted">{result.candidates.length}</span></h2>
      {result.warnings.map(w => <p key={w} role="alert">{w}</p>)}
      {!result.candidates.length && <p className="acquisition-muted">当前目录没有可用的匹配 FLAC。可浏览授权目录，或稍后重试。</p>}
      {result.candidates.map(c => <div className="acquisition-track" key={`${c.providerId}:${c.id}`}>
        <div className="acquisition-track-info"><strong>{c.title}</strong><span>{c.artist} · {c.album} · {c.duration ? fmtTime(c.duration) : '时长待校验'} · {mb(c.size)}</span>
          <div className="acquisition-links"><button onClick={() => void window.kaze.openExternal(c.sourceUrl)}>来源</button><button onClick={() => void window.kaze.openExternal(c.license.evidenceUrl)}>艺人授权声明</button><button onClick={() => void window.kaze.openExternal(c.license.url)}>{c.license.name}</button><span>{c.match === 'browse' ? '目录曲目' : c.match === 'isrc' ? 'ISRC 一致' : `元数据匹配 ${c.score}%`}</span></div>
        </div>
        <button className="btn" disabled={jobs.some(j => !terminal(j) && j.candidate.id === c.id && j.candidate.providerId === c.providerId)} onClick={() => void enqueue(c)}><Download size={14} />获取 FLAC</button>
      </div>)}
      {result.candidates.length > 0 && <p className="acquisition-muted acquisition-note">下载时保留原始标签与内嵌封面，并保存来源、许可及署名记录。FLAC 容器与校验和可验证文件完整性；母带是否无损仍可通过 Kaze 的频谱分析进一步检查。</p>}
    </div>}

    <div className="acquisition-card" aria-live="polite">
      <h2>下载队列</h2>
      {!jobs.length && <p className="acquisition-muted">选择一首曲目开始。关闭应用会取消未完成的下载，重启后可重新获取。</p>}
      {[...jobs].reverse().map(j => <div className="acquisition-job" key={j.id}>
        <div className="acquisition-job-title"><strong>{j.candidate.title}</strong><span>{stateLabel[j.state]}</span></div>
        <div className="acquisition-muted">{j.candidate.artist} · {mb(j.received)} / {mb(j.total)}</div>
        {!terminal(j) && <progress aria-label={`${j.candidate.title} 下载进度`} value={j.received} max={j.total || 1} />}
        {j.error && <p role="alert">{j.error}</p>}
        {j.filePath && <div className="acquisition-links"><button onClick={() => void window.kaze.showItem(j.filePath!)}>在文件夹中显示</button>
          {j.state === 'completed' && j.trackId && <button onClick={() => usePlayer.getState().playTracks([j.trackId!])}><Play size={13} />播放</button>}
          {j.state === 'completed' && j.trackId && <button onClick={() => useUI.getState().openDialog({ kind: 'audioQuality', trackId: j.trackId, tab: 'quality' })}>分析音频质量</button>}
        </div>}
        {!terminal(j) && j.state !== 'importing' && <button className="btn" onClick={() => void window.kaze.acquisition.cancel(j.id).catch(e => toast(message(e), 'error'))}><X size={13} />取消</button>}
        {(j.state === 'failed' || j.state === 'cancelled') && <button className="btn" onClick={() => void enqueue(j.candidate)}>重试</button>}
      </div>)}
    </div>
  </section>
}
