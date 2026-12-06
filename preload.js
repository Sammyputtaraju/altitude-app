const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('altitudeMedia', {
  getStatus: () => ipcRenderer.invoke('media:poll'),
  control: (cmd) => ipcRenderer.invoke('media:control', cmd)
});
