const electron = require('electron');
if (!electron || typeof electron !== 'object' || !electron.app) {
  console.error('[A2Z Desktop] Electron main process APIs unavailable. Ensure the app is launched via Electron, not Node CLI.');
  process.exit(1);
}
const { app, BrowserWindow, ipcMain, dialog, Menu, shell } = electron;
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const {
  isLocalHostname,
  isTrustedAppUrl,
  classifyPopupUrl,
  isAllowedPaymentWindowUrl,
  isSafeExternalUrl,
} = require('./urlPolicy.cjs');

const LIVE_PRODUCTION_URL = 'https://tbs.atriowings.in/';

let mainWindow = null;

// Persistent log helper
function logToFile(message) {
  try {
    if (!app || typeof app.getPath !== 'function') return;
    const logDir = app.getPath('userData');
    fs.mkdirSync(logDir, { recursive: true });
    const logPath = path.join(logDir, 'desktop-app.log');
    const timestamp = new Date().toISOString();
    fs.appendFileSync(logPath, `[${timestamp}] ${message}\n`);
  } catch (err) {
    console.error('[A2Z Desktop] Log error:', err);
  }
}

// Global crash and rejection protection so app never silently disappears
process.on('uncaughtException', (error) => {
  console.error('[A2Z Desktop] Uncaught exception:', error);
  logToFile(`FATAL UNCAUGHT EXCEPTION: ${error ? (error.stack || error.message || error) : 'Unknown error'}`);
});

process.on('unhandledRejection', (reason) => {
  console.error('[A2Z Desktop] Unhandled rejection:', reason);
  logToFile(`UNHANDLED REJECTION: ${reason ? (reason.stack || reason.message || reason) : 'Unknown rejection'}`);
});

// Only allow self-signed TLS certificates for local/LAN development servers; never bypass production TLS
app.on('certificate-error', (event, webContents, url, error, certificate, callback) => {
  try {
    const parsed = new URL(url);
    const isDevOrUnpackaged = process.env.ELECTRON_DEV === 'true' || !app.isPackaged;
    if (isDevOrUnpackaged && isLocalHostname(parsed.hostname)) {
      event.preventDefault();
      callback(true);
      return;
    }
  } catch {}
  callback(false);
});

// Config file path in user data directory
function getConfigPath() {
  return path.join(app.getPath('userData'), 'server-config.json');
}

function getSavedConfig() {
  try {
    const cfgPath = getConfigPath();
    if (fs.existsSync(cfgPath)) {
      return JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) || {};
    }
  } catch (err) {
    console.error('[A2Z Desktop] Error reading server config:', err);
    logToFile(`Error reading server config: ${err.message}`);
  }
  return {};
}

function getCurrentInstallKey() {
  try {
    if (!app.isPackaged) return 'dev';
    const stat = fs.statSync(process.execPath);
    return `${app.getVersion()}:${Math.floor(stat.mtimeMs)}:${stat.size}`;
  } catch {
    return String(app.getVersion() || 'packaged');
  }
}

function isDesktopOnboarded() {
  const cfg = getSavedConfig();
  if (!cfg.onboarded) return false;
  if (app.isPackaged) {
    return cfg.onboardedInstallKey === getCurrentInstallKey();
  }
  return true;
}

function markDesktopOnboarded() {
  try {
    const cfgPath = getConfigPath();
    const existing = getSavedConfig();
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(
      cfgPath,
      JSON.stringify(
        {
          ...existing,
          onboarded: true,
          onboardedInstallKey: getCurrentInstallKey(),
          updatedAt: new Date().toISOString(),
        },
        null,
        2
      )
    );
    return true;
  } catch (err) {
    console.error('[A2Z Desktop] Error saving onboarded flag:', err);
    return false;
  }
}

function getSavedServerUrl() {
  try {
    const data = getSavedConfig();
    if (data && data.serverUrl) {
      const saved = String(data.serverUrl).trim();
      // Auto-migrate any previously saved old domain URL to the new production domain
      if (/^https?:\/\/(billing|textilebilling)\.atriowings\.in(\/|$)/i.test(saved)) {
        saveServerUrl(LIVE_PRODUCTION_URL);
        return LIVE_PRODUCTION_URL;
      }
      return saved;
    }
  } catch (err) {
    console.error('[A2Z Desktop] Error reading server config:', err);
    logToFile(`Error reading server config: ${err.message}`);
  }
  // In packaged desktop application, connect directly to the live production site
  if (app.isPackaged) {
    return process.env.APP_URL || LIVE_PRODUCTION_URL;
  }
  return process.env.APP_URL || (process.env.ELECTRON_DEV === 'true' ? `http://localhost:${process.env.PORT || 3000}` : LIVE_PRODUCTION_URL);
}

function saveServerUrl(url) {
  try {
    const cfgPath = getConfigPath();
    const existing = getSavedConfig();
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify({ ...existing, serverUrl: url.trim(), updatedAt: new Date().toISOString() }, null, 2));
    logToFile(`Saved server URL: ${url.trim()}`);
    return true;
  } catch (err) {
    console.error('[A2Z Desktop] Error saving server config:', err);
    logToFile(`Error saving server config: ${err.message}`);
    return false;
  }
}

// Determine icon path
function getIconPath() {
  const icoPath = path.join(__dirname, 'assets', 'icon.ico');
  if (fs.existsSync(icoPath)) return icoPath;
  const pngPath = path.join(__dirname, 'assets', 'icon.png');
  if (fs.existsSync(pngPath)) return pngPath;
  const defaultPng = path.join(__dirname, '..', 'client', 'public', 'icon.png');
  if (fs.existsSync(defaultPng)) return defaultPng;
  return undefined;
}

function pollServer(url, timeoutMs = 25000) {
  const start = Date.now();
  return new Promise((resolve) => {
    const check = () => {
      try {
        http.get(url, (res) => {
          if (res.statusCode && res.statusCode < 500) {
            resolve(true);
          } else {
            retry();
          }
        }).on('error', () => {
          retry();
        });
      } catch {
        retry();
      }
    };
    const retry = () => {
      if (Date.now() - start > timeoutMs) {
        resolve(false);
      } else {
        setTimeout(check, 500);
      }
    };
    check();
  });
}

function loadOfflinePage(win, currentUrl, errorMsg) {
  if (!win || win.isDestroyed()) return;
  const offlinePath = path.join(__dirname, 'offline.html');
  win.loadFile(offlinePath, {
    query: {
      url: String(currentUrl || LIVE_PRODUCTION_URL),
      error: String(errorMsg || ''),
    },
  }).catch(() => {});
}

async function createWindow() {
  const icon = getIconPath();

  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    title: 'Atriowings Billing Software',
    icon: icon,
    show: false, // Show once ready-to-show to prevent blank screen flicker
    autoHideMenuBar: true,
    backgroundColor: '#ffffff',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
    },
  });

  mainWindow.setMenuBarVisibility(false);

  // Strict popup & Razorpay checkout window policy
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    const decision = classifyPopupUrl(url);
    if (decision === 'external_upi' || decision === 'external_safe') {
      if (isSafeExternalUrl(url)) {
        shell.openExternal(url).catch(() => {});
      }
      return { action: 'deny' };
    }
    if (decision === 'payment_window') {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 520,
          height: 700,
          autoHideMenuBar: true,
          parent: mainWindow || undefined,
          webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            webSecurity: true,
            // No preload.cjs on third-party Razorpay/3DS payment windows
          },
        },
      };
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('did-create-window', (childWin) => {
    childWin.setMenuBarVisibility(false);
    const wc = childWin.webContents;
    wc.setWindowOpenHandler(({ url }) => {
      if (isSafeExternalUrl(url) && url.startsWith('upi://')) {
        shell.openExternal(url).catch(() => {});
      }
      return { action: 'deny' };
    });
    const onWillNavigate = (ev, navUrl) => {
      if (!isAllowedPaymentWindowUrl(navUrl)) {
        ev.preventDefault();
      }
    };
    wc.on('will-navigate', onWillNavigate);
    childWin.once('closed', () => {
      try {
        wc.removeListener('will-navigate', onWillNavigate);
      } catch {}
    });
  });

  // Show window smoothly when content is ready, with safety timeout fallback
  mainWindow.once('ready-to-show', () => {
    if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });

  setTimeout(() => {
    if (mainWindow && !mainWindow.isVisible()) {
      mainWindow.show();
      mainWindow.focus();
    }
  }, 1500);

  const isDev = process.env.ELECTRON_DEV === 'true' || !app.isPackaged;
  const rawTargetUrl = getSavedServerUrl();
  const hasExplicitHash = rawTargetUrl.includes('#');
  const firstOpen = !isDesktopOnboarded();
  let targetUrl = rawTargetUrl;
  if (firstOpen && !hasExplicitHash) {
    const base = rawTargetUrl.replace(/#.*$/, '');
    const sep = base.includes('?') ? '&' : '?';
    targetUrl = `${base}${sep}desktopFirstOpen=1#register`;
  }

  logToFile(`Target URL: ${targetUrl}, onboarded: ${!firstOpen}, isDev: ${isDev}, isPackaged: ${app.isPackaged}`);

  // Handle connection errors gracefully
  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    // Error code -3 is aborted (e.g. redirected or user cancelled), do not show error page for it
    if (errorCode === -3 || isMainFrame === false) return;
    console.warn(`[A2Z Desktop] Failed to load ${validatedURL}: ${errorDescription} (${errorCode})`);
    logToFile(`Failed to load ${validatedURL}: ${errorDescription} (${errorCode})`);
    if (mainWindow) {
      loadOfflinePage(mainWindow, validatedURL || targetUrl, errorDescription);
    }
  });

  if (isDev) {
    console.log(`[A2Z Desktop] Checking connection to dev server at ${targetUrl}...`);
    const ready = await pollServer(targetUrl, 25000);
    if (mainWindow) {
      console.log(`[A2Z Desktop] Loading ${targetUrl}`);
      mainWindow.loadURL(targetUrl).catch((err) => {
        logToFile(`Error loading dev URL: ${err.message}`);
        if (mainWindow) {
          loadOfflinePage(mainWindow, targetUrl, err.message);
        }
      });
    }
  } else {
    console.log(`[A2Z Desktop] Loading target URL: ${targetUrl}`);
    mainWindow.loadURL(targetUrl).catch((err) => {
      logToFile(`Error loading target URL: ${err.message}`);
      if (mainWindow) {
        loadOfflinePage(mainWindow, targetUrl, err.message);
      }
    });
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// Single instance lock
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  logToFile('Another instance is already running. Quitting duplicate process.');
  app.quit();
} else {
  app.on('second-instance', () => {
    logToFile('Second instance launch intercepted. Bringing window to focus.');
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    logToFile('App ready. Creating main window...');
    createWindow().catch((err) => {
      logToFile(`Fatal createWindow error: ${err.stack || err.message || err}`);
    });

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  }).catch((err) => {
    logToFile(`Fatal whenReady error: ${err.stack || err.message || err}`);
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// IPC Handlers
ipcMain.handle('get-app-version', () => app.getVersion());

ipcMain.handle('get-server-url', () => getSavedServerUrl());

ipcMain.handle('save-server-url', (event, url) => {
  const senderUrl = event?.senderFrame?.url || '';
  const isFromOffline = senderUrl.startsWith('file://') && senderUrl.includes('offline.html');
  if (!isFromOffline && !isTrustedAppUrl(senderUrl)) {
    return false;
  }
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url.trim())) {
    return false;
  }
  return saveServerUrl(url);
});

ipcMain.handle('mark-onboarded', () => markDesktopOnboarded());

ipcMain.handle('is-first-open', () => !isDesktopOnboarded());

ipcMain.handle('get-printers', async () => {
  if (!mainWindow) return [];
  return mainWindow.webContents.getPrintersAsync();
});

ipcMain.handle('print-receipt', async (event, options = {}) => {
  if (!mainWindow) return { success: false, error: 'No active window' };
  return new Promise((resolve) => {
    mainWindow.webContents.print(
      {
        silent: options.silent !== false,
        printBackground: true,
        deviceName: options.deviceName || '',
        margins: { marginType: 'none' },
      },
      (success, failureReason) => {
        if (!success) {
          resolve({ success: false, error: failureReason });
        } else {
          resolve({ success: true });
        }
      }
    );
  });
});

ipcMain.handle('share-bill-whatsapp', async (event, { base64Data, filename, phone, message } = {}) => {
  try {
    const tempDir = app.getPath('temp');
    const safeFilename = (filename || 'Bill.pdf').replace(/[^a-zA-Z0-9._-]/g, '_');
    const filePath = path.join(tempDir, safeFilename);

    if (base64Data) {
      const buffer = Buffer.from(base64Data, 'base64');
      fs.writeFileSync(filePath, buffer);
    }

    const cleanPhone = String(phone || '').replace(/[^0-9]/g, '');
    const encodedText = encodeURIComponent(message || '');
    const waUrl = `https://api.whatsapp.com/send?phone=${cleanPhone}&text=${encodedText}`;

    await shell.openExternal(waUrl);

    try {
      if (fs.existsSync(filePath)) {
        shell.showItemInFolder(filePath);
      }
    } catch (err) {
      logToFile(`showItemInFolder error: ${err.message}`);
    }

    setTimeout(() => {
      try {
        if (fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
        }
      } catch {}
    }, 5 * 60 * 1000);

    return { success: true, filePath };
  } catch (err) {
    logToFile(`share-bill-whatsapp error: ${err.message}`);
    return { success: false, error: err.message };
  }
});

ipcMain.on('window-minimize', () => {
  if (mainWindow) mainWindow.minimize();
});

ipcMain.on('window-maximize', () => {
  if (mainWindow) {
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  }
});

ipcMain.on('window-close', () => {
  if (mainWindow) mainWindow.close();
});
