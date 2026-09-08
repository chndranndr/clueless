const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cluelessSelection', Object.freeze({
  complete: (selection) => ipcRenderer.send('clueless:area-selection', selection),
  cancel: () => ipcRenderer.send('clueless:area-selection', { cancelled: true })
}));
