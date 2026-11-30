'use strict';
// The only bridge between the widget page and the main process: a few named messages, nothing else.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('radar', {
  onState: (fn) => ipcRenderer.on('state', (e, state) => fn(state)),
  onToast: (fn) => ipcRenderer.on('toast', (e, text) => fn(text)),
  ready: () => ipcRenderer.send('ready'),
  open: (id, opts) => ipcRenderer.send('open', id, opts || null),
  dismiss: (id) => ipcRenderer.send('dismiss', id),
  decide: (id, behavior) => ipcRenderer.send('decide', id, behavior),
  rowMenu: (id) => ipcRenderer.send('row-menu', id),
  menu: () => ipcRenderer.send('menu'),
  resize: (h) => ipcRenderer.send('resize', h),
  toggleCollapse: () => ipcRenderer.send('toggle-collapse'),
  installHooks: () => ipcRenderer.send('install-hooks'),
});
