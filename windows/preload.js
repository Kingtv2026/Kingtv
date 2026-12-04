const { contextBridge, ipcRenderer } = require('electron');
const info = ipcRenderer.sendSync('ktv:info');
contextBridge.exposeInMainWorld('ktv', {
  deviceId: info.deviceId,
  version: info.version,
  os: info.os,
  setFullscreen: on => ipcRenderer.send('ktv:fullscreen', on),
  onFullscreen: cb => ipcRenderer.on('fullscreen', (_e, on) => cb(on)),
  onUpdate: cb => ipcRenderer.on('update', (_e, u) => cb(u)),
  checkUpdate: () => ipcRenderer.send('ktv:checkUpdate'),
  installUpdate: () => ipcRenderer.send('ktv:installUpdate'),
  mediaPort: () => ipcRenderer.sendSync('ktv:mediaPort'),
});
