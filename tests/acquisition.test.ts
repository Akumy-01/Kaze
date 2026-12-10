import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { ArchiveAudioSource } from '../src/main/acquisition/archive.ts'
import { archiveFetch } from '../src/main/acquisition/source.ts'
import { matchTrack, sameRecording, unchangedIdentity } from '../src/main/acquisition/matching.ts'
import { downloadFlac, safeName, validateFlac } from '../src/main/acquisition/download.ts'
import { AcquisitionService } from '../src/main/acquisition/service.ts'
import type { AudioCandidate, AcquisitionJob } from '../src/shared/acquisition.ts'
import type { AudioSource, ResolvedAudio } from '../src/main/acquisition/source.ts'

// Generated silence (100 ms, 44.1 kHz stereo) using FFmpeg; no copyrighted audio fixture.
const silence = Buffer.from('ZkxhQwAAACISABIAAAAQAAAQCsRC8AAAETqILHAppQl3abhb0Xb1dSaEhAAALg0AAABMYXZmNjIuMTIuMTAxAQAAABUAAABlbmNvZGVyPUxhdmY2Mi4xMi4xMDH/+HkYABE56wAAAAAAAJQl', 'base64')
const md5 = createHash('md5').update(silence).digest('hex')
const candidate: AudioCandidate = { providerId: 'test', id: 'recording', title: 'A Song', artist: 'An Artist', album: 'An Album', duration: .1,
  sourceUrl: 'https://archive.org/details/test', license: { name: 'CC BY 4.0', url: 'https://creativecommons.org/licenses/by/4.0/', evidenceUrl: 'https://artist.example/license', attribution: 'A Song — An Artist' },
  size: silence.length, score: 100, match: 'metadata', quality: 'FLAC (source original)' }
const audio: ResolvedAudio = { candidate, md5, urls: ['https://archive.org/download/test/recording.flac'] }
const response = (body: Uint8Array = silence) => new Response(body, { headers: { 'content-length': String(body.length) } })
async function temp(t: { after: (cb: () => Promise<void>) => void }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kaze-acquisition-test-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}
function metadata() {
  return { metadata: { creator: 'Chris Zabriskie', mediatype: 'audio', licenseurl: 'https://creativecommons.org/licenses/by/4.0/' },
    files: [{ name: '01 - A Song.flac', source: 'original', format: 'Flac', title: 'A Song', artist: 'Chris Zabriskie', size: String(silence.length), md5, length: '.1' }],
    d1: 'ia600100.us.archive.org', d2: 'ia800100.us.archive.org', dir: '/20/items/cz-blackhole' }
}
function source(fetcher: (url: string) => Promise<Response>) { return new ArchiveAudioSource(fetcher) }
const json = (data: unknown) => new Response(JSON.stringify(data))

test('matching uses ISRC, Unicode normalization, artist and duration; rejects conflicting recordings', () => {
  assert.equal(matchTrack({ title: 'Other', isrc: 'US-AAA-26-00001' }, { ...candidate, isrc: 'USAAA2600001' })?.match, 'isrc')
  assert.equal(matchTrack({ title: 'A Song', isrc: 'USAAA2600001' }, { ...candidate, isrc: 'USAAA2600002' }), null)
  assert.equal(matchTrack({ title: 'Ａ Song', artist: 'An Artist' }, candidate)?.score, 100)
  for (const title of ['A Song (Live)', 'A Song (Remix)', 'A Song (Instrumental)', 'A Song (Remastered)']) assert.equal(matchTrack({ title }, candidate), null)
  assert.equal(matchTrack({ title: 'A Song', artist: 'Other Performer' }, candidate), null)
  assert.equal(matchTrack({ title: 'A Song', duration: 200 }, { ...candidate, duration: 230 }), null)
  assert.equal(sameRecording(candidate, { ...candidate, providerId: 'other', id: 'other', duration: undefined }), false)
  assert.equal(sameRecording(candidate, { ...candidate, providerId: 'other', id: 'other' }), true)
  assert.equal(matchTrack({ title: '', isrc: 'USAAA2600001' }, candidate), null)
  assert.equal(unchangedIdentity(candidate, { ...candidate, title: 'Different Song' }), false)
})

test('reviewed adapter checks artist, license, restriction, original FLAC, size and source checksum', async () => {
  const s = source(async () => json(metadata()))
  const found = await s.search({ title: 'A Song', artist: 'Chris Zabriskie' }, AbortSignal.timeout(1000))
  assert.equal(found.length, 1)
  assert.equal(found[0].license.evidenceUrl, 'https://chriszabriskie.com/use/')
  const resolved = await s.resolve(found[0].id, AbortSignal.timeout(1000))
  assert.equal(resolved.urls.length, 3)
  assert.match(resolved.urls[0], /01%20-%20A%20Song\.flac$/)
  await assert.rejects(s.resolve('unreviewed/file.flac', AbortSignal.timeout(1000)), /尚未核实/)
  for (const patch of [{ licenseurl: '' }, { licenseurl: 'https://example.org/license' }, { creator: 'Someone Else' }, { 'access-restricted-item': 'true' }]) {
    const data = metadata(); Object.assign(data.metadata, patch)
    await assert.rejects(source(async () => json(data)).search({ title: '' }, AbortSignal.timeout(1000)), /许可|公开下载/)
  }
  for (const patch of [{ source: 'derivative' }, { private: 'true' }, { md5: '' }, { size: '0' }, { name: '../bad.flac' }, { name: 'bad.mp3' }, { format: 'VBR MP3' }, { licenseurl: 'https://example.org/different' }]) {
    const data = metadata(); Object.assign(data.files[0], patch)
    assert.deepEqual(await source(async () => json(data)).search({ title: '' }, AbortSignal.timeout(1000)), [])
  }
})

test('permission is refreshed at resolve time, not trusted from search or renderer', async () => {
  let allowed = true
  const s = source(async () => { const d = metadata(); if (!allowed) d.metadata.licenseurl = ''; return json(d) })
  const [c] = await s.search({ title: '' }, AbortSignal.timeout(1000)); allowed = false
  await assert.rejects(s.resolve(c.id, AbortSignal.timeout(1000)), /许可/)
})

test('every network redirect is restricted to HTTPS Archive hosts', async () => {
  for (const url of ['http://archive.org/a', 'https://archive.org.evil.example/a', 'https://127.0.0.1/a', 'https://archive.org:444/a', 'https://name:secret@archive.org/a']) {
    await assert.rejects(archiveFetch(async () => { throw new Error('must not fetch') }, url, AbortSignal.timeout(1000)), /未获准/)
  }
  const requests: string[] = []
  await assert.rejects(archiveFetch(async url => { requests.push(url); return new Response(null, { status: 302, headers: { location: 'https://attacker.example/file' } }) }, 'https://archive.org/a', AbortSignal.timeout(1000)), /未获准/)
  assert.equal(requests.length, 1)
  let hops = 0
  const redirected = await archiveFetch(async () => ++hops === 1 ? new Response(null, { status: 302, headers: { location: 'https://dn720308.ca.archive.org/0/items/test/file.flac' } }) : response(), 'https://archive.org/a', AbortSignal.timeout(1000))
  assert.equal(redirected.status, 200); assert.equal(hops, 2)
  await assert.rejects(archiveFetch(async () => new Response('Denied', { status: 403 }), 'https://archive.org/a', AbortSignal.timeout(1000)), /403/)
})

test('downloads preserve bytes, validate, publish provenance and reuse an identical completed file', async t => {
  const destination = await temp(t)
  const states: string[] = []
  const first = await downloadFlac(audio, destination, async () => response(), AbortSignal.timeout(1000), p => states.push(p.state))
  assert.deepEqual(await fs.readFile(first.filePath), silence)
  assert.ok(states.includes('validating'))
  const receipt = JSON.parse(await fs.readFile(path.join(path.dirname(first.filePath), 'source.json'), 'utf8'))
  assert.equal(receipt.sourceMd5, md5)
  assert.equal(receipt.sha256, createHash('sha256').update(silence).digest('hex'))
  assert.equal(receipt.license.attribution, candidate.license.attribution)
  const again = await downloadFlac(audio, destination, async () => { throw new Error('no second request') }, AbortSignal.timeout(1000))
  assert.equal(again.reused, true)
  await fs.unlink(path.join(path.dirname(first.filePath), 'source.json'))
  await downloadFlac(audio, destination, async () => { throw new Error('no second request') }, AbortSignal.timeout(1000))
  assert.equal(JSON.parse(await fs.readFile(path.join(path.dirname(first.filePath), 'source.json'), 'utf8')).license.url, candidate.license.url)
  await fs.writeFile(first.filePath, 'local user file')
  await assert.rejects(downloadFlac(audio, destination, async () => response(), AbortSignal.timeout(1000)), /已存在/)
  assert.equal(await fs.readFile(first.filePath, 'utf8'), 'local user file')
})

test('bad hash, HTML masquerading as FLAC, truncation and wrong duration never enter the library', async t => {
  const destination = await temp(t)
  const wrongHash = { ...audio, md5: '0'.repeat(32) }
  await assert.rejects(downloadFlac(wrongHash, destination, async () => response(), AbortSignal.timeout(1000)), /完整性校验/)
  await assert.rejects(downloadFlac(audio, destination, async () => response(silence.subarray(0, 50)), AbortSignal.timeout(1000)), /大小/)
  const html = Buffer.from('<html>' + 'x'.repeat(100) + '</html>')
  await assert.rejects(downloadFlac({ ...audio, md5: createHash('md5').update(html).digest('hex'), candidate: { ...candidate, size: html.length } }, destination, async () => response(html), AbortSignal.timeout(1000)), /不是有效/)
  await assert.rejects(downloadFlac({ ...audio, candidate: { ...candidate, duration: 240 } }, destination, async () => response(), AbortSignal.timeout(1000)), /时长/)
  assert.deepEqual(await fs.readdir(destination), [])
})

test('alternate authorized server is tried after a transport failure', async t => {
  const destination = await temp(t)
  let calls = 0
  const found = await downloadFlac({ ...audio, urls: [...audio.urls, 'https://ia600100.us.archive.org/20/items/test/file.flac'] }, destination, async () => { calls++; return calls === 1 ? new Response(null, { status: 503 }) : response() }, AbortSignal.timeout(1000))
  assert.equal(calls, 2)
  await validateFlac(found.filePath)
})

test('authentication failures and rate limits stop acquisition without trying alternate media nodes', async t => {
  const destination = await temp(t)
  for (const status of [401, 403, 429]) {
    let calls = 0
    await assert.rejects(downloadFlac({ ...audio, urls: [...audio.urls, 'https://ia600100.us.archive.org/file.flac'] }, destination,
      async () => { calls++; return new Response(null, { status }) }, AbortSignal.timeout(1000)), new RegExp(String(status)))
    assert.equal(calls, 1)
    assert.deepEqual(await fs.readdir(destination), [])
  }
})

test('stream cancellation removes the staging directory and never publishes a FLAC', async t => {
  const destination = await temp(t)
  const controller = new AbortController()
  const promise = downloadFlac(audio, destination, async () => new Response(new ReadableStream({ start(c) { c.enqueue(silence.subarray(0, 50)) } })), controller.signal, () => controller.abort())
  await assert.rejects(promise, /abort/i)
  assert.deepEqual(await fs.readdir(destination), [])
})

test('a stalled stream is cancelled and retried on the authorized alternate node', async t => {
  const destination = await temp(t)
  let calls = 0, cancelled = false
  const result = await downloadFlac({ ...audio, urls: [...audio.urls, 'https://ia600100.us.archive.org/file.flac'] }, destination,
    async () => ++calls === 1 ? new Response(new ReadableStream({ start(c) { c.enqueue(silence.subarray(0, 20)) }, cancel() { cancelled = true; return new Promise<void>(() => {}) } })) : response(),
    AbortSignal.timeout(1000), () => {}, { idleTimeoutMs: 10 })
  assert.equal(calls, 2); assert.equal(cancelled, true)
  assert.deepEqual(await fs.readFile(result.filePath), silence)
})

test('portable filenames cannot create paths or reserved Windows devices', () => {
  assert.equal(safeName('CON'), '_CON')
  assert.equal(safeName('../bad\\file?'), '.._bad_file_')
  assert.ok(!safeName('a'.repeat(500)).includes('/'))
  assert.equal(safeName('foo. '), 'foo')
  assert.ok(!safeName('a'.repeat(59) + '.x').endsWith('.'))
})

function waitForJob(service: AcquisitionService): Promise<AcquisitionJob> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const timer = setInterval(() => {
      const j = service.snapshot().find(j => ['completed', 'failed', 'cancelled'].includes(j.state))
      if (j) { clearInterval(timer); resolve(j) }
      else if (Date.now() - started > 3000) { clearInterval(timer); reject(new Error('job did not finish')) }
    }, 5)
  })
}

test('queue integrates a validated file with library import and supports same-recording source fallback', async t => {
  const destination = await temp(t)
  const other = { ...candidate, providerId: 'backup', id: 'backup' }
  const bad: AudioSource = { id: 'test', search: async () => [candidate], resolve: async () => { throw new Error('unavailable') } }
  const good: AudioSource = { id: 'backup', search: async () => [other], resolve: async () => ({ ...audio, candidate: other }) }
  let imports = 0
  const service = new AcquisitionService({ destination, sources: [bad, good], fetcher: async () => response(), changed: () => {}, importFile: async file => { await validateFlac(file); imports++; return 'library-track-id' } })
  await assert.rejects(service.search({ title: 12 } as any), /无效/)
  assert.throws(() => service.enqueue('test:forged'), /先搜索/)
  await service.search({ title: 'A Song' })
  service.enqueue('test:recording')
  const done = await waitForJob(service)
  assert.equal(done.state, 'completed'); assert.equal(done.candidate.providerId, 'backup')
  assert.equal(done.trackId, 'library-track-id'); assert.equal(imports, 1)
})

test('license changes fail the queue without downloading; import failures retain a recovery path', async t => {
  const destination = await temp(t)
  const changed: AudioSource = { id: 'test', search: async () => [candidate], resolve: async () => ({ ...audio, candidate: { ...candidate, license: { ...candidate.license, url: '' } } }) }
  let downloads = 0
  const service = new AcquisitionService({ destination, sources: [changed], fetcher: async () => { downloads++; return response() }, changed: () => {}, importFile: async () => 'id' })
  await service.search({ title: '' }); service.enqueue('test:recording')
  assert.equal((await waitForJob(service)).state, 'failed'); assert.equal(downloads, 0)
  const good: AudioSource = { ...changed, resolve: async () => audio }
  const recovery = new AcquisitionService({ destination, sources: [good], fetcher: async () => response(), changed: () => {}, importFile: async () => { throw new Error('library failure') } })
  await recovery.search({ title: '' }); recovery.enqueue('test:recording')
  const failed = await waitForJob(recovery)
  assert.equal(failed.state, 'failed'); assert.ok(failed.filePath)
  assert.deepEqual(await fs.readFile(failed.filePath!), silence)
})

test('queue deduplicates active requests, cancels queued jobs and waits for active staging cleanup on shutdown', async t => {
  const destination = await temp(t)
  const second = { ...candidate, id: 'second', title: 'Another Song' }
  const s: AudioSource = { id: 'test', search: async () => [candidate, second], resolve: async id => ({ ...audio, candidate: id === 'second' ? second : candidate }) }
  let imports = 0
  let resolveStarted!: () => void
  const started = new Promise<void>(r => { resolveStarted = r })
  const service = new AcquisitionService({ destination, sources: [s], changed: () => {}, importFile: async () => { imports++; return 'id' },
    fetcher: async () => new Response(new ReadableStream({ start(c) { c.enqueue(silence.subarray(0, 20)); resolveStarted() } })) })
  await service.search({ title: '' })
  const first = service.enqueue('test:recording')
  assert.equal(service.enqueue('test:recording').id, first.id)
  const queued = service.enqueue('test:second')
  service.cancel(queued.id)
  assert.throws(() => service.setDestination(destination), /完成或取消/)
  await started
  await service.stop()
  assert.equal(imports, 0)
  assert.deepEqual(service.snapshot().map(j => j.state), ['cancelled', 'cancelled'])
  assert.deepEqual(await fs.readdir(destination), [])
})

test('resolve identity changes and deadlines cannot silently import a different recording', async t => {
  const destination = await temp(t)
  const changed: AudioSource = { id: 'test', search: async () => [candidate], resolve: async () => ({ ...audio, candidate: { ...candidate, title: 'A Song (Live)' } }) }
  const service = new AcquisitionService({ destination, sources: [changed], fetcher: async () => { throw new Error('must not download') }, changed: () => {}, importFile: async () => 'id' })
  await service.search({ title: '' }); service.enqueue('test:recording')
  assert.match((await waitForJob(service)).error!, /身份或许可/)
  const slow: AudioSource = { id: 'test', search: async () => [candidate], resolve: async (_id, signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })) }
  const timeout = new AcquisitionService({ destination, sources: [slow], fetcher: async () => response(), changed: () => {}, importFile: async () => 'id', timeoutMs: 10 })
  await timeout.search({ title: '' }); timeout.enqueue('test:recording')
  assert.match((await waitForJob(timeout)).error!, /超时/)
})
