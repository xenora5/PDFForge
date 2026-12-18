import { checkServiceHealth } from './api/local-service.js';
import { initMergeTool } from './tools/merge.js';
import { initConvertTool } from './tools/convert.js';
import { initPdfExportTool } from './tools/pdf-export.js';
import { initCompressTool } from './tools/compress.js';

const tabButtons = Array.from(document.querySelectorAll('.tab-btn'));
const panels = {
  merge: document.getElementById('panel-merge'),
  convert: document.getElementById('panel-convert'),
  export: document.getElementById('panel-export'),
  compress: document.getElementById('panel-compress'),
};

const statusPill = document.getElementById('service-status-pill');
const statusText = document.getElementById('service-status-text');
const refreshBtn = document.getElementById('refresh-service-btn');

let serviceOnline = false;

function selectTab(tabName, { focusTab = false } = {}) {
  const target = panels[tabName] ? tabName : 'merge';

  tabButtons.forEach((btn) => {
    const isActive = btn.dataset.tab === target;
    btn.setAttribute('aria-selected', String(isActive));
    btn.tabIndex = isActive ? 0 : -1;
    if (isActive && focusTab) btn.focus();
  });

  Object.entries(panels).forEach(([key, panel]) => {
    panel.hidden = key !== target;
  });

  if (window.location.hash !== `#${target}`) {
    history.replaceState(null, '', `#${target}`);
  }
}

tabButtons.forEach((btn, idx) => {
  btn.addEventListener('click', () => selectTab(btn.dataset.tab));
  btn.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const delta = e.key === 'ArrowRight' ? 1 : -1;
      const next = tabButtons[(idx + delta + tabButtons.length) % tabButtons.length];
      selectTab(next.dataset.tab, { focusTab: true });
    }
  });
});

let mergeCtrl;
let convertCtrl;
let exportCtrl;
let compressCtrl;

async function refreshServiceStatus() {
  refreshBtn.disabled = true;
  const health = await checkServiceHealth();
  serviceOnline = health.online;

  statusPill.classList.toggle('is-online', serviceOnline);
  statusPill.classList.toggle('is-offline', !serviceOnline);
  statusText.textContent = serviceOnline
    ? 'Converter: Ready (localhost)'
    : 'Converter: Offline (Merge & Images work offline)';

  mergeCtrl?.setServiceStatus(serviceOnline);
  convertCtrl?.setServiceStatus(serviceOnline);
  exportCtrl?.setServiceStatus(serviceOnline);
  compressCtrl?.setServiceStatus(serviceOnline);
  refreshBtn.disabled = false;
}

mergeCtrl = initMergeTool(panels.merge, {
  isServiceOnline: () => serviceOnline,
  onSendToCompress: (files) => {
    selectTab('compress');
    compressCtrl.addFiles(files);
  },
});

convertCtrl = initConvertTool(panels.convert, {
  onRetryService: refreshServiceStatus,
  onSendToMerge: (files) => {
    selectTab('merge');
    mergeCtrl.addFiles(files);
  },
  onSendToCompress: (files) => {
    selectTab('compress');
    compressCtrl.addFiles(files);
  },
});

exportCtrl = initPdfExportTool(panels.export, {
  onRetryService: refreshServiceStatus,
});

compressCtrl = initCompressTool(panels.compress, {
  onRetryService: refreshServiceStatus,
  onSendToMerge: (files) => {
    selectTab('merge');
    mergeCtrl.addFiles(files);
  },
});

refreshBtn.addEventListener('click', refreshServiceStatus);

// Initialize tab from URL hash
const initialHash = window.location.hash.replace('#', '');
if (panels[initialHash]) {
  selectTab(initialHash);
}

refreshServiceStatus();

// Register Service Worker for offline Merge support
if ('serviceWorker' in navigator) {
  const registerSw = () => {
    navigator.serviceWorker
      .register('./sw.js', { updateViaCache: 'none' })
      .then((reg) => reg.update().catch(() => {}))
      .catch((err) => {
        console.warn('Service worker registration failed:', err);
      });
  };
  if (document.readyState === 'complete') {
    registerSw();
  } else {
    window.addEventListener('load', registerSw);
  }
}
