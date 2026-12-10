import { app, BrowserWindow, dialog, ipcMain } from 'electron'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { addPaths, getLibrary, saveNow } from '../library'
import { ArchiveAudioSource } from './archive.ts'
import { AcquisitionService } from './service.ts'
import type { AcquisitionQuery } from '../../shared/acquisition'

export function registerAcquisitionIpc(getWindow: () => BrowserWindow | null): void {
  const configFile = path.join(app.getPath('userData'), 'acquisition.json')
  let destination = path.join(app.getPath('music'), 'Kaze Downloads')
  // Node fetch exposes manual redirects. Electron net.fetch rejects them with "Redirect was cancelled".
  // Public CC sources need no Chromium session cookies; every redirect is checked by the adapter.
  const fetcher = (url: string, init?: RequestInit) => globalThis.fetch(url, init)
  const service = new AcquisitionService({
    sources: [new ArchiveAudioSource(fetcher)], destination, fetcher,
    changed: jobs => {
      const win = getWindow()
      if (win && !win.isDestroyed()) win.webContents.send('acquisition:jobs', jobs)
    },
    importFile: async file => {
      const win = getWindow()
      const library = await addPaths([file], win, { remember: false })
      const track = library.tracks.find(t => t.path === file)
      if (!track) throw new Error('文件已保存，但音乐库导入失败；可从下载目录重新导入')
      await saveNow()
      if (win && !win.isDestroyed()) win.webContents.send('library:updated', getLibrary())
      return track.id
    }
  })
  const ready = fs.readFile(configFile, 'utf8').then(raw => {
    const saved = JSON.parse(raw)
    if (typeof saved.destination === 'string' && path.isAbsolute(saved.destination)) {
      destination = saved.destination; service.setDestination(destination)
    }
  }).catch(() => {})
  // Privileged download controls are only exposed to the main Kaze window, never a remote frame.
  const trusted = (e: Electron.IpcMainInvokeEvent) => {
    if (e.sender !== getWindow()?.webContents || e.senderFrame !== e.sender.mainFrame) throw new Error('不允许此窗口操作下载')
  }
  ipcMain.handle('acquisition:info', async e => {
    trusted(e); await ready
    return { destination, catalog: 'Chris Zabriskie · The Black Hole', license: 'CC BY 4.0', jobs: service.snapshot() }
  })
  ipcMain.handle('acquisition:search', async (e, query: AcquisitionQuery) => { trusted(e); await ready; return service.search(query) })
  ipcMain.handle('acquisition:enqueue', async (e, key: string) => { trusted(e); await ready; return service.enqueue(key) })
  ipcMain.handle('acquisition:cancel', (e, id: string) => { trusted(e); service.cancel(id) })
  ipcMain.handle('acquisition:pickDestination', async e => {
    trusted(e); await ready
    const chosen = await dialog.showOpenDialog(getWindow()!, { title: '选择 FLAC 下载目录', defaultPath: destination, properties: ['openDirectory', 'createDirectory'] })
    if (chosen.canceled || !chosen.filePaths[0]) return destination
    service.setDestination(chosen.filePaths[0])
    destination = chosen.filePaths[0]
    await fs.writeFile(configFile, JSON.stringify({ destination }, null, 2), 'utf8')
    return destination
  })
  app.once('before-quit', event => {
    event.preventDefault()
    void service.stop().finally(() => app.quit())
  })
}
