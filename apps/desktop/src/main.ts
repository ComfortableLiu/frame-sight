import { app, BrowserWindow } from 'electron';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerAllIpcHandlers } from './ipc.js';
import { registerCommentaryIpcHandlers } from './commentary-ipc.js';
import {
  registerLocalMediaProtocol,
  handleLocalMediaProtocol,
  rebuildLocalMediaFromDisk,
  loadLocalMediaRegistry,
} from './local-media-protocol.js';
import { AgentScriptToolService } from './agent-script-tool.service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let mainWindow: BrowserWindow | null = null;

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  const isDev = !app.isPackaged && process.env.VITE_DEV_SERVER_URL;
  if (isDev && process.env.VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  } else {
    mainWindow.loadFile(path.join(__dirname, '../frontend-dist/index.html'));
  }
}

// 必须在 app ready 前注册特权 scheme
registerLocalMediaProtocol();

app.whenReady().then(() => {
  handleLocalMediaProtocol();

  const mediaRoot = path.join(app.getPath('userData'), 'media');
  // 重启后重建 local-media token 映射，恢复前端持久化的预览 URL
  rebuildLocalMediaFromDisk(mediaRoot);
  // 回放 mediaRoot 之外的持久化注册项（advideo/bgm/image 等用户任意路径）
  loadLocalMediaRegistry(mediaRoot, path.join(app.getPath('userData'), 'local-media-registry.json'));
  const scriptService = new AgentScriptToolService(
    path.join(mediaRoot, 'agent-outputs'),
  );

  registerAllIpcHandlers({ mediaRoot, scriptService });
  registerCommentaryIpcHandlers(mediaRoot);

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
