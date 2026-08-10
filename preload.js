'use strict';

/**
 * The only bridge between the page and Electron.
 *
 * Everything else the UI needs comes from the backend over HTTP, so this stays
 * deliberately tiny: a native folder picker is the one thing a web page cannot
 * do for itself. `window.hangar` is absent when the UI is opened in a plain
 * browser (`npm run server`), and the Add dialog checks for it before offering
 * the Browse button.
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('hangar', {
  /** Opens the OS folder chooser. Resolves to a path, or null if cancelled. */
  pickFolder: (opts) => ipcRenderer.invoke('hangar:pick-folder', opts || {}),
});
