const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('keepVocabDesktop', Object.freeze({
  backupFile: args => ipcRenderer.invoke('keepvocab:backup-file', args),
  modelStorage: args => ipcRenderer.invoke('keepvocab:model-storage', args),
  checkForUpdates: () => ipcRenderer.invoke('keepvocab:check-update'),
  installUpdate: () => ipcRenderer.invoke('keepvocab:install-update'),
  onUpdateProgress: cb => { const l = (_e, p) => cb(p); ipcRenderer.on('keepvocab:update-progress', l); return () => ipcRenderer.removeListener('keepvocab:update-progress', l); },
  requestMicrophoneAccess: () => ipcRenderer.invoke('keepvocab:request-microphone-access'),
  prepareDriveConsent: () => ipcRenderer.invoke('keepvocab:prepare-drive-consent')
}));
