const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ticker', {
  onEvent: (cb) => ipcRenderer.on('ticker:event', (_e, o) => cb(o)),
  onMode: (cb) => ipcRenderer.on('ticker:mode', (_e, v) => cb(v)),
  pointer: (inHit, inWindow) => ipcRenderer.send('ui:pointer', inHit, inWindow),
  toggle: () => ipcRenderer.send('ui:toggle-interactive'),
  kick: () => ipcRenderer.send('ui:kick'),
  resize: (h) => ipcRenderer.send('ui:set-size', h),
  resizeWidth: (w) => ipcRenderer.send('ui:set-width', w),
  edge: (msg) => ipcRenderer.send('ui:edge', msg),
  submit: (text) => ipcRenderer.send('ui:submit', text),
  stop: () => ipcRenderer.send('ui:stop'),
  pin: () => ipcRenderer.send('ui:pin'),
  onPin: (cb) => ipcRenderer.on('ticker:pin', (_e, o) => cb(o)),
  close: () => ipcRenderer.send('ui:close'),
});
