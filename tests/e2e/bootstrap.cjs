const { app, BrowserWindow } = require('electron')
app.setPath('userData', process.env.KAZE_TEST_DATA)
app.setPath('music', process.env.KAZE_TEST_MUSIC)
// Exercise the real desktop renderer without taking focus from the user's applications.
BrowserWindow.prototype.show = function () {}
app.on('browser-window-created', (_event, window) => window.webContents.setAudioMuted(true))
require('../../out/main/index.js')
