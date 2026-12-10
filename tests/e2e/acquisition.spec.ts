import { test, expect, _electron as electron } from '@playwright/test'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'

// Generated silence with original tags and a generated red-square embedded cover.
const encoded = 'ZkxhQwAAACISABIAAAAQAAAQCsRC8AAAETqILHAppQl3abhb0Xb1dSaEBgAAmAAAAAAAAAAJaW1hZ2UvcG5nAAAAAAAAABAAAAAQAAAAGAAAAAAAAABviVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAABAAAAAQBPJcTWAAAAIUlEQVR4nGP8y0AaYCFRPcOoBmIAC1GqkMCoBmIAyaEEAGgAATusqEGCAAAAAElFTkSuQmCChAAAcA0AAABMYXZmNjIuMTIuMTAxBAAAAAwAAAB0aXRsZT1BIFNvbmcWAAAAYXJ0aXN0PUNocmlzIFphYnJpc2tpZRQAAABhbGJ1bT1UaGUgQmxhY2sgSG9sZRUAAABlbmNvZGVyPUxhdmY2Mi4xMi4xMDH/+HkYABE56wAAAAAAAJQl'

test('desktop FLAC search → verified download → existing music library, playback controls and duplicate protection', async ({}, testInfo) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'kaze-desktop-test-'))
  await fs.mkdir(path.join(directory, 'profile')); await fs.mkdir(path.join(directory, 'music'))
  const application = await electron.launch({ args: [path.resolve('tests/e2e/bootstrap.cjs')], env: { ...process.env, KAZE_TEST_DATA: path.join(directory, 'profile'), KAZE_TEST_MUSIC: path.join(directory, 'music') } })
  try {
    const page = await application.firstWindow()
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await application.evaluate((_electron, value) => {
      const bytes = Buffer.from(value.encoded, 'base64')
      ;(globalThis as any).kazeTestMode = 'ok'
      globalThis.fetch = (async (url: string) => {
        if (url === 'https://archive.org/metadata/cz-blackhole') return new Response(JSON.stringify({
          metadata: { creator: 'Chris Zabriskie', mediatype: 'audio', licenseurl: (globalThis as any).kazeTestMode === 'revoked' ? '' : 'https://creativecommons.org/licenses/by/4.0/' },
          files: [{ name: '01 - A Song.flac', title: 'A Song', artist: 'Chris Zabriskie', album: 'The Black Hole', source: 'original', format: 'Flac', length: '.1', size: String(bytes.length), md5: value.md5 }]
        }))
        if (url.startsWith('https://archive.org/download/cz-blackhole/')) return (globalThis as any).kazeTestMode === 'offline' ? new Response(null, { status: 503 }) : new Response(bytes, { headers: { 'content-length': String(bytes.length) } })
        return new Response(null, { status: 503 })
      }) as typeof globalThis.fetch
    }, { encoded, md5: createHash('md5').update(Buffer.from(encoded, 'base64')).digest('hex') })
    await page.getByRole('button', { name: '获取 FLAC', exact: true }).click()
    await expect(page.getByRole('heading', { name: '把音乐留在身边' })).toBeVisible()
    await page.getByRole('button', { name: '浏览授权目录' }).click()
    await expect(page.locator('.acquisition-track strong')).toHaveText('A Song')
    await expect(page.getByRole('button', { name: '艺人授权声明' })).toBeVisible()
    await page.locator('.acquisition-track').getByRole('button', { name: '获取 FLAC' }).click()
    await expect(page.getByText('已加入音乐库', { exact: true })).toBeVisible()
    const library = await page.evaluate(() => window.kaze.library.get())
    expect(library.tracks).toHaveLength(1)
    expect(library.tracks[0]).toMatchObject({ title: 'A Song', artist: 'Chris Zabriskie', album: 'The Black Hole', lossless: true, format: 'FLAC' })
    expect(library.tracks[0].cover).toBeTruthy()
    await fs.access(path.join(directory, 'profile', 'covers', library.tracks[0].cover!))
    expect(await fs.readFile(library.tracks[0].path)).toEqual(Buffer.from(encoded, 'base64'))
    const receipt = JSON.parse(await fs.readFile(path.join(path.dirname(library.tracks[0].path), 'source.json'), 'utf8'))
    expect(receipt.license.url).toBe('https://creativecommons.org/licenses/by/4.0/')
    await expect(page.locator('.acquisition-job').getByRole('button', { name: '播放', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: '分析音频质量' })).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath('flac-acquisition.png'), fullPage: true })

    await page.locator('.acquisition-track').getByRole('button', { name: '获取 FLAC' }).click()
    await expect(page.getByText('已加入音乐库', { exact: true })).toHaveCount(2)
    expect((await page.evaluate(() => window.kaze.library.get())).tracks).toHaveLength(1)

    // Search results are not an authority: a later permission change must block a queued download.
    await application.evaluate(() => { (globalThis as any).kazeTestMode = 'revoked' })
    await page.locator('.acquisition-track').getByRole('button', { name: '获取 FLAC' }).click()
    await expect(page.getByText('未完成', { exact: true })).toBeVisible()
    await expect(page.getByRole('alert')).toContainText('许可')
    expect((await page.evaluate(() => window.kaze.library.get())).tracks).toHaveLength(1)
    expect(errors).toEqual([])
  } finally {
    await application.close()
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test('live reviewed source downloads through Electron and imports its original tags and cover', async ({}, testInfo) => {
  test.skip(!process.env.KAZE_LIVE_AUDIO, 'Opt-in network test; no live service dependency in CI')
  test.setTimeout(240000)
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'kaze-live-desktop-'))
  await fs.mkdir(path.join(directory, 'profile')); await fs.mkdir(path.join(directory, 'music'))
  const application = await electron.launch({ args: [path.resolve('tests/e2e/bootstrap.cjs')], env: { ...process.env, KAZE_TEST_DATA: path.join(directory, 'profile'), KAZE_TEST_MUSIC: path.join(directory, 'music') } })
  try {
    const page = await application.firstWindow()
    await page.getByRole('button', { name: '获取 FLAC', exact: true }).click()
    await page.getByLabel('歌名', { exact: true }).fill('I Will Take You Home')
    await page.locator('.acquisition-search').getByRole('button', { name: '搜索', exact: true }).click()
    await expect(page.locator('.acquisition-track strong')).toHaveText('I Will Take You Home', { timeout: 30000 })
    await page.locator('.acquisition-track').getByRole('button', { name: '获取 FLAC' }).click()
    await expect.poll(async () => (await page.evaluate(() => window.kaze.acquisition.info())).jobs[0]?.state, { timeout: 180000 }).toMatch(/completed|failed|cancelled/)
    const job = (await page.evaluate(() => window.kaze.acquisition.info())).jobs[0]
    expect(job.error).toBeUndefined(); expect(job.state).toBe('completed')
    await expect(page.getByText('已加入音乐库', { exact: true })).toBeVisible()
    const library = await page.evaluate(() => window.kaze.library.get())
    expect(library.tracks).toHaveLength(1)
    const track = library.tracks[0]
    expect(track).toMatchObject({ title: 'I Will Take You Home', artist: 'Chris Zabriskie', album: 'The Black Hole', format: 'FLAC', lossless: true, size: 12760336 })
    const receipt = JSON.parse(await fs.readFile(path.join(path.dirname(track.path), 'source.json'), 'utf8'))
    expect(receipt.sha256).toBe('45ade9e50031722dcc5831ee75729da2559d9614c78df77cec735ed2568d57b9')
    if (track.cover) await fs.access(path.join(directory, 'profile', 'covers', track.cover))
    await page.locator('.acquisition-job').getByRole('button', { name: '播放', exact: true }).click()
    await expect(page.getByTitle('暂停', { exact: true })).toBeVisible()
    await expect(page.locator('.pb-progress > span').first()).not.toHaveText('0:00', { timeout: 10000 })
    await page.getByTitle('暂停', { exact: true }).click()
    let fullDecode: string | undefined
    if (process.env.KAZE_VERIFY_FFMPEG) {
      const decoded = spawnSync('ffmpeg', ['-v', 'error', '-i', track.path, '-map', '0:a:0', '-f', 'null', '-'], { encoding: 'utf8', timeout: 30000, windowsHide: true })
      expect(decoded.error).toBeUndefined(); expect(decoded.status).toBe(0); expect(decoded.stderr).toBe('')
      fullDecode = 'FFmpeg decoded the complete audio stream without errors'
    }
    await fs.writeFile(testInfo.outputPath('live-source-evidence.json'), JSON.stringify({ checkedAt: new Date().toISOString(), track: { title: track.title, artist: track.artist, album: track.album, duration: track.duration, format: track.format, sampleRate: track.sampleRate, bitsPerSample: track.bitsPerSample, lossless: track.lossless, size: track.size, embeddedCoverImported: !!track.cover }, playbackVerified: true, fullDecode, receipt }, null, 2))
    await page.screenshot({ path: testInfo.outputPath('live-flac-search.png'), fullPage: true })
    await page.locator('.acquisition-job').scrollIntoViewIfNeeded()
    await page.screenshot({ path: testInfo.outputPath('live-flac-completed.png'), fullPage: true })
  } finally {
    await application.close()
    await fs.rm(directory, { recursive: true, force: true })
  }
})
