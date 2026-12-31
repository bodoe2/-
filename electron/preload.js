const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  getPaths: () => ipcRenderer.invoke('mlos:get-paths'),
  loadState: () => ipcRenderer.invoke('mlos:load-state'),
  saveState: (jsonStr) => ipcRenderer.invoke('mlos:save-state', jsonStr),
  explorer: {
    getRoots: () => ipcRenderer.invoke('explorer:get-roots'),
    listDir: (dirPath) => ipcRenderer.invoke('explorer:list-dir', dirPath),
    mkdirUnique: (parentDir, baseName = '새 폴더') => ipcRenderer.invoke('explorer:mkdir-unique', { parentDir, baseName }),
    renameExact: (itemPath, newName) => ipcRenderer.invoke('explorer:rename-exact', { itemPath, newName }),
    moveExact: (srcPath, destParentDir) => ipcRenderer.invoke('explorer:move-exact', { srcPath, destParentDir }),
    moveShortcut: (lnkPath, destParentDir) => ipcRenderer.invoke('explorer:move-shortcut', { lnkPath, destParentDir }),
    moveVirtualToPath: (payload) => ipcRenderer.invoke('explorer:move-virtual-to-path', payload),
    copyExact: (srcPath, destParentDir) => ipcRenderer.invoke('explorer:copy-exact', { srcPath, destParentDir }),
    deleteExact: (itemPath) => ipcRenderer.invoke('explorer:delete-exact', itemPath),
    trashItem: (itemPath) => ipcRenderer.invoke('explorer:trash-item', itemPath),
    importExternal: (srcPaths, destParentDir) => ipcRenderer.invoke('explorer:import-external', { srcPaths, destParentDir }),
    getProperties: (itemPath) => ipcRenderer.invoke('explorer:get-properties', itemPath),
    batchMove: (srcPaths, destParentDir) => ipcRenderer.invoke('explorer:batch-move', { srcPaths, destParentDir }),
    batchCopy: (srcPaths, destParentDir) => ipcRenderer.invoke('explorer:batch-copy', { srcPaths, destParentDir }),
    batchDelete: (itemPaths) => ipcRenderer.invoke('explorer:batch-delete', itemPaths),
    openItem: (itemPath, confirmed = false) => ipcRenderer.invoke('explorer:open-item', { itemPath, confirmed })
  },
  files: {
    list: () => ipcRenderer.invoke('files:list'),
    listReal: (area = 'downloads') => ipcRenderer.invoke('files:list-real', area),
    write: (key, content, isImageDataUrl = false) => ipcRenderer.invoke('files:write', { key, content, isImageDataUrl }),
    rename: (oldKey, newKey) => ipcRenderer.invoke('files:rename', { oldKey, newKey }),
    delete: (key) => ipcRenderer.invoke('files:delete', key),
    reveal: (area, name) => ipcRenderer.invoke('files:reveal', { area, name }),
    renameReal: (area, oldName, newName) => ipcRenderer.invoke('files:rename-real', { area, oldName, newName }),
    deleteReal: (area, name) => ipcRenderer.invoke('files:delete-real', { area, name }),
    openReal: (area, name, confirmed = false) => ipcRenderer.invoke('files:open-real', { area, name, confirmed }),
    extractZip: (area, name) => ipcRenderer.invoke('files:extract-zip', { area, name })
  },
  downloads: {
    list: () => ipcRenderer.invoke('downloads:list'),
    pause: (id) => ipcRenderer.invoke('downloads:pause', id),
    resume: (id) => ipcRenderer.invoke('downloads:resume', id),
    cancel: (id) => ipcRenderer.invoke('downloads:cancel', id),
    delete: (id) => ipcRenderer.invoke('downloads:delete', id),
    openFolder: () => ipcRenderer.invoke('downloads:open-folder'),
    getDir: () => ipcRenderer.invoke('downloads:get-dir'),
    pickDir: () => ipcRenderer.invoke('downloads:pick-dir'),
    reveal: (id) => ipcRenderer.invoke('downloads:reveal', id),
    open: (id, confirmed = false) => ipcRenderer.invoke('downloads:open', { id, confirmed }),
    onUpdate: (cb) => ipcRenderer.on('browser:download-updated', (_e, data) => cb(data))
  },
  display: {
    getInfo: () => ipcRenderer.invoke('display:get-info')
  },
  winCtl: {
    setFullScreen: (flag) => ipcRenderer.invoke('window:set-fullscreen', Boolean(flag)),
    isFullScreen: () => ipcRenderer.invoke('window:is-fullscreen')
  },
  win: {
    listPrograms: () => ipcRenderer.invoke('win:list-programs'),
    readShortcut: (lnkPath) => ipcRenderer.invoke('win:read-shortcut', lnkPath),
    launchProgram: (targetPath, confirmed = false) => ipcRenderer.invoke('win:launch-program', { targetPath, confirmed }),
    getRunning: () => ipcRenderer.invoke('win:get-running'),
    listShortcuts: () => ipcRenderer.invoke('win:list-shortcuts'),
    saveShortcut: (sc) => ipcRenderer.invoke('win:save-shortcut', sc),
    deleteShortcut: (id) => ipcRenderer.invoke('win:delete-shortcut', id),
    pickExe: () => ipcRenderer.invoke('win:pick-exe'),
    getFileIcon: (filePath) => ipcRenderer.invoke('win:get-file-icon', filePath)
  },
  desktop: {
    listGroups: () => ipcRenderer.invoke('desktop:list-groups'),
    saveGroup: (g) => ipcRenderer.invoke('desktop:save-group', g),
    deleteGroup: (id) => ipcRenderer.invoke('desktop:delete-group', id),
    mkdirFs: (name) => ipcRenderer.invoke('desktop:mkdir-fs', { name }),
    renameFs: (oldName, newName) => ipcRenderer.invoke('desktop:rename-fs', { oldName, newName }),
    deleteFs: (name) => ipcRenderer.invoke('desktop:delete-fs', { name }),
    getPath: () => ipcRenderer.invoke('desktop:get-path'),
    listFs: () => ipcRenderer.invoke('desktop:list-fs'),
    onFsChanged: (cb) => ipcRenderer.on('desktop:fs-changed', (_e, data) => cb(data)),
    listAssociations: () => ipcRenderer.invoke('desktop:list-associations'),
    setAssociation: (ext, appId, displayName) => ipcRenderer.invoke('desktop:set-association', { ext, appId, displayName })
  },
  media: {
    listPlaylists: () => ipcRenderer.invoke('media:list-playlists'),
    savePlaylist: (pl) => ipcRenderer.invoke('media:save-playlist', pl),
    deletePlaylist: (id) => ipcRenderer.invoke('media:delete-playlist', id),
    getState: () => ipcRenderer.invoke('media:get-state'),
    saveState: (st) => ipcRenderer.invoke('media:save-state', st),
    pickFiles: () => ipcRenderer.invoke('media:pick-files')
  },
  store: {
    catalog: () => ipcRenderer.invoke('store:catalog'),
    history: () => ipcRenderer.invoke('store:history'),
    install: (appId) => ipcRenderer.invoke('store:install', appId),
    update: (appId) => ipcRenderer.invoke('store:update', appId),
    uninstall: (appId, deleteUserData = false) => ipcRenderer.invoke('store:uninstall', { appId, deleteUserData }),
    launchUrl: (appId) => ipcRenderer.invoke('store:launch-url', appId),
    onProgress: (cb) => ipcRenderer.on('store:progress', (_e, data) => cb(data))
  },
  appSettings: {
    get: (appId, key) => ipcRenderer.invoke('app-settings:get', { appId, key }),
    set: (appId, key, value) => ipcRenderer.invoke('app-settings:set', { appId, key, value })
  },
  backup: {
    create: (opts) => ipcRenderer.invoke('backup:create', opts),
    list: () => ipcRenderer.invoke('backup:list'),
    restore: (backupName) => ipcRenderer.invoke('backup:restore', backupName)
  },
  vm: {
    probe: () => ipcRenderer.invoke('vm:probe'),
    getConfig: () => ipcRenderer.invoke('vm:get-config'),
    updateConfig: (partial) => ipcRenderer.invoke('vm:update-config', partial),
    getRecommendation: () => ipcRenderer.invoke('vm:get-recommendation'),
    getIsoStatus: () => ipcRenderer.invoke('vm:get-iso-status'),
    downloadIsoOfficial: () => ipcRenderer.invoke('vm:download-iso-official'),
    cancelIsoDownload: () => ipcRenderer.invoke('vm:cancel-iso-download'),
    deleteIso: () => ipcRenderer.invoke('vm:delete-iso'),
    onIsoProgress: (cb) => ipcRenderer.on('vm:iso-progress', (_e, data) => cb(data)),
    pickSharedFolder: () => ipcRenderer.invoke('vm:pick-shared-folder'),
    createDisk: (opts) => ipcRenderer.invoke('vm:create-disk', opts),
    getDiskUsage: () => ipcRenderer.invoke('vm:get-disk-usage'),
    start: (opts) => ipcRenderer.invoke('vm:start', opts),
    stopGraceful: () => ipcRenderer.invoke('vm:stop-graceful'),
    forceStop: () => ipcRenderer.invoke('vm:force-stop'),
    listSnapshots: () => ipcRenderer.invoke('vm:list-snapshots'),
    createSnapshot: (name) => ipcRenderer.invoke('vm:create-snapshot', name),
    restoreSnapshot: (tag) => ipcRenderer.invoke('vm:restore-snapshot', tag),
    deleteSnapshot: (tag) => ipcRenderer.invoke('vm:delete-snapshot', tag),
    backupDisk: (label) => ipcRenderer.invoke('vm:backup-disk', label),
    listBackups: () => ipcRenderer.invoke('vm:list-backups'),
    restoreBackup: (fileName) => ipcRenderer.invoke('vm:restore-backup', fileName),
    getLogs: () => ipcRenderer.invoke('vm:get-logs'),
    bootNow: () => ipcRenderer.invoke('vm:boot-now'),
    reconnectDisplay: () => ipcRenderer.invoke('vm:reconnect-display'),
    openIsoGuide: () => ipcRenderer.invoke('vm:open-iso-guide'),
    verifyDiskBoot: () => ipcRenderer.invoke('vm:verify-disk-boot'),
    markOsInstalled: () => ipcRenderer.invoke('vm:mark-os-installed'),
    onBootState: (cb) => ipcRenderer.on('vm:boot-state', (_e, data) => cb(data)),
    onDisplayStatus: (cb) => ipcRenderer.on('vm:display-status', (_e, data) => cb(data)),
    onStatus: (cb) => ipcRenderer.on('vm:status', (_e, data) => cb(data))
  },
  osProvision: {
    probe: () => ipcRenderer.invoke('os:probe'),
    ensureReady: () => ipcRenderer.invoke('os:ensure-ready'),
    retry: () => ipcRenderer.invoke('os:retry'),
    openDistro: () => ipcRenderer.invoke('os:open-distro'),
    launchIsoTest: () => ipcRenderer.invoke('os:launch-iso-test'),
    stopIsoTest: () => ipcRenderer.invoke('os:stop-iso-test'),
    getState: () => ipcRenderer.invoke('os:get-state'),
    getLogs: () => ipcRenderer.invoke('os:get-logs'),
    onProgress: (cb) => ipcRenderer.on('os:progress', (_e, data) => cb(data))
  },
  browser: {
    openTab: (tabId, url, bounds) => ipcRenderer.invoke('browser:open-tab', { tabId, url, bounds }),
    showTab: (tabId, bounds) => ipcRenderer.invoke('browser:show-tab', { tabId, bounds }),
    syncBounds: (tabId, bounds) => ipcRenderer.invoke('browser:sync-bounds', { tabId, bounds }),
    hideAll: () => ipcRenderer.invoke('browser:hide-all'),
    showActive: () => ipcRenderer.invoke('browser:show-active'),
    nav: (tabId, action) => ipcRenderer.invoke('browser:nav', { tabId, action }),
    closeTab: (tabId) => ipcRenderer.invoke('browser:close-tab', tabId),
    onState: (cb) => ipcRenderer.on('browser:state', (_e, data) => cb(data)),
    onRequestNewTab: (cb) => ipcRenderer.on('browser:request-new-tab', (_e, data) => cb(data))
  }
});
