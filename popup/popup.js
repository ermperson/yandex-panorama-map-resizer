'use strict';

const enabledInput = document.getElementById('enabled');
const resetButton = document.getElementById('reset');
const openFolderButton = document.getElementById('open-folder');
const folderPathElement = document.getElementById('folder-path');
const versionElement = document.getElementById('version');
const note = document.getElementById('note');

const DEFAULT_NOTE = note.innerHTML;

// Folder the unpacked extension is loaded from. Update this constant if the
// folder is moved; the "open folder" button uses it to build a file:// URL.
const FOLDER_PATH = 'D:\\deepseek-harness\\yandex-panorama-map-resizer\\yandex-panorama-map-resizer';

const VERSION = chrome.runtime.getManifest().version;
versionElement.textContent = 'v' + VERSION;
document.title = 'Yandex Panorama Map Resizer ' + VERSION;
folderPathElement.textContent = FOLDER_PATH;

function setNote(text, ok) {
  note.classList.toggle('note--ok', ok === true);
  note.textContent = text;
}

function resetNote() {
  note.classList.remove('note--ok');
  note.innerHTML = DEFAULT_NOTE;
}

function folderUrl(path) {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
  const encoded = encodeURI(normalized).replace(/#/g, '%23').replace(/\?/g, '%3F');
  return 'file:///' + encoded + '/';
}

async function copyText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    try {
      const copied = await Promise.race([
        navigator.clipboard.writeText(text).then(() => true, () => false),
        new Promise((resolve) => setTimeout(() => resolve(false), 800))
      ]);
      if (copied) return true;
    } catch (error) {
      /* fall back to execCommand below */
    }
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const copied = document.execCommand('copy');
    area.remove();
    return copied;
  } catch (error) {
    return false;
  }
}

function isFileAccessAllowed() {
  return new Promise((resolve) => {
    try {
      if (!chrome.extension || !chrome.extension.isAllowedFileSchemeAccess) {
        resolve(false);
        return;
      }
      chrome.extension.isAllowedFileSchemeAccess((allowed) => resolve(Boolean(allowed)));
    } catch (error) {
      resolve(false);
    }
  });
}

chrome.storage.local.get({ ymprEnabled: true }, (data) => {
  enabledInput.checked = data.ymprEnabled !== false;
});

enabledInput.addEventListener('change', () => {
  chrome.storage.local.set({ ymprEnabled: enabledInput.checked });
  resetNote();
});

resetButton.addEventListener('click', async () => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || tab.id == null) throw new Error('no tab');
    await chrome.tabs.sendMessage(tab.id, { type: 'ympr:reset' });
    setNote('Высота карты сброшена.', true);
  } catch (error) {
    setNote('Откройте Яндекс.Карты в режиме панорамы и попробуйте снова.');
  }
});

openFolderButton.addEventListener('click', async () => {
  openFolderButton.disabled = true;
  try {
    if (await isFileAccessAllowed()) {
      try {
        await chrome.tabs.create({ url: folderUrl(FOLDER_PATH) });
        setNote('Папка открыта в новой вкладке браузера.', true);
        return;
      } catch (error) {
        /* fall back to copying the path */
      }
    }
    const copied = await copyText(FOLDER_PATH);
    setNote(copied
      ? 'Chrome не открывает локальные папки без доступа к файлам. Путь скопирован — вставьте его в проводник. Включить: chrome://extensions → «Разрешить доступ к файлам».'
      : 'Путь к папке: ' + FOLDER_PATH, copied);
  } finally {
    openFolderButton.disabled = false;
  }
});

folderPathElement.addEventListener('click', async () => {
  const copied = await copyText(FOLDER_PATH);
  setNote(copied ? 'Путь к папке скопирован.' : 'Не удалось скопировать путь.', copied);
});
