'use strict';

const enabledInput = document.getElementById('enabled');
const resetButton = document.getElementById('reset');
const versionElement = document.getElementById('version');
const note = document.getElementById('note');

const DEFAULT_NOTE = note.innerHTML;
const REPO_URL = 'https://github.com/ermperson/yandex-panorama-map-resizer';

const VERSION = chrome.runtime.getManifest().version;
versionElement.textContent = 'v' + VERSION;
document.title = 'Yandex Panorama Map Resizer ' + VERSION;

function setNote(text, ok) {
  note.classList.toggle('note--ok', ok === true);
  note.textContent = text;
}

function resetNote() {
  note.classList.remove('note--ok');
  note.innerHTML = DEFAULT_NOTE;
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

versionElement.addEventListener('click', (event) => {
  if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
    return;
  }
  event.preventDefault();
  chrome.tabs.create({ url: REPO_URL });
});
