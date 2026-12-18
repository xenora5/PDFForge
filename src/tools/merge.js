import { createDropzone } from '../ui/dropzone.js';
import { createProgressController, createBannerController } from '../ui/progress.js';
import {
  formatBytes,
  sanitizePdfFilename,
  suggestMergedFilename,
  triggerDownload,
} from '../ui/download.js';

async function quickValidatePdfHeader(file) {
  if (file.size < 8) {
    return 'File is empty or too small to be a PDF.';
  }
  const buf = new Uint8Array(await file.slice(0, 1024).arrayBuffer());
  const needle = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-
  let found = false;
  outer: for (let i = 0; i <= buf.length - needle.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) {
      if (buf[i + j] !== needle[j]) continue outer;
    }
    found = true;
    break;
  }
  if (!found) {
    return 'Missing %PDF- header (may be corrupted or renamed).';
  }
  return null;
}

export function initMergeTool(panel, { onSendToCompress, isServiceOnline }) {
  panel.innerHTML = `
    <div class="panel-header">
      <div>
        <h2 class="panel-title">Merge PDFs</h2>
        <p class="panel-desc">Combine multiple PDF files in any order. Runs 100% locally in your browser — works offline with no size limits.</p>
      </div>
    </div>
    <div data-dropzone-slot></div>
    <div data-queue-section hidden>
      <div class="toolbar-row">
        <span class="toolbar-meta" data-queue-summary></span>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="button" class="btn btn-sm" data-add-more>Add PDFs</button>
          <button type="button" class="btn btn-sm btn-danger" data-clear-all>Clear All</button>
        </div>
      </div>
      <ul class="file-list" data-file-list aria-label="PDF files to merge"></ul>
      <div class="options-row">
        <div style="display:flex;flex-wrap:wrap;gap:16px;align-items:center;">
          <label class="field-inline">
            <span>Output filename</span>
            <input type="text" class="text-input" data-output-name value="merged.pdf" spellcheck="false">
          </label>
          <label class="checkbox-label" data-compress-after-wrap>
            <input type="checkbox" data-compress-after>
            <span>Compress after merging</span>
          </label>
        </div>
        <button type="button" class="btn btn-primary" data-merge-btn>Merge PDFs</button>
      </div>
    </div>
    <div data-feedback-slot></div>
    <div class="result-card" data-result-card hidden>
      <div>
        <div class="banner-title" data-result-title></div>
        <div class="panel-desc" data-result-meta></div>
      </div>
      <div class="result-actions">
        <button type="button" class="btn btn-success" data-download-result>Download PDF</button>
        <button type="button" class="btn" data-chain-compress>Send to Compress →</button>
      </div>
    </div>
  `;

  const dropSlot = panel.querySelector('[data-dropzone-slot]');
  const queueSection = panel.querySelector('[data-queue-section]');
  const queueSummary = panel.querySelector('[data-queue-summary]');
  const fileListEl = panel.querySelector('[data-file-list]');
  const addMoreBtn = panel.querySelector('[data-add-more]');
  const clearAllBtn = panel.querySelector('[data-clear-all]');
  const outputNameInput = panel.querySelector('[data-output-name]');
  const compressAfterCheckbox = panel.querySelector('[data-compress-after]');
  const compressAfterWrap = panel.querySelector('[data-compress-after-wrap]');
  const mergeBtn = panel.querySelector('[data-merge-btn]');
  const feedbackSlot = panel.querySelector('[data-feedback-slot]');
  const resultCard = panel.querySelector('[data-result-card]');
  const resultTitle = panel.querySelector('[data-result-title]');
  const resultMeta = panel.querySelector('[data-result-meta]');
  const downloadResultBtn = panel.querySelector('[data-download-result]');
  const chainCompressBtn = panel.querySelector('[data-chain-compress]');

  const items = []; // { id, file, error }
  let nextId = 1;
  let worker = null;
  let activeJobId = null;
  let cancelForceTimer = null;
  let dragSourceIndex = null;
  let lastResult = null; // { blob, filename, pageCount }
  let filenameEditedByUser = false;

  outputNameInput.addEventListener('input', () => {
    filenameEditedByUser = true;
  });

  const banner = createBannerController(feedbackSlot);
  const progress = createProgressController(feedbackSlot, {
    onCancel: () => cancelActiveMerge(),
  });

  function ensureWorker() {
    if (worker) return worker;
    worker = new Worker('./src/workers/merge.worker.js');
    return worker;
  }

  function resetWorker() {
    if (worker) {
      worker.terminate();
      worker = null;
    }
  }

  function cancelActiveMerge() {
    if (!activeJobId || !worker) return;
    const cancellingId = activeJobId;
    worker.postMessage({ type: 'cancel', jobId: cancellingId });
    clearTimeout(cancelForceTimer);
    cancelForceTimer = setTimeout(() => {
      if (activeJobId === cancellingId) {
        resetWorker();
        finishRun();
        banner.show('Merge cancelled', 'The merge job was stopped.', 'warning');
      }
    }, 1500);
  }

  function finishRun() {
    clearTimeout(cancelForceTimer);
    activeJobId = null;
    progress.hide();
    setBusy(false);
  }

  function setBusy(busy) {
    dropzone.setDisabled(busy);
    addMoreBtn.disabled = busy;
    clearAllBtn.disabled = busy;
    mergeBtn.disabled = busy || items.length < 2 || items.some((it) => Boolean(it.error));
    outputNameInput.disabled = busy;
    compressAfterCheckbox.disabled = busy || !isServiceOnline();
  }

  function updateServiceAvailability(online) {
    compressAfterWrap.title = online
      ? 'Automatically open Compress tab with the merged PDF'
      : 'Start the Docker converter (docker compose up) to chain directly into Compress';
    compressAfterCheckbox.disabled = Boolean(activeJobId) || !online;
    if (!online) compressAfterCheckbox.checked = false;
  }

  function syncQueueUi() {
    queueSection.hidden = items.length === 0;
    if (items.length === 0) {
      filenameEditedByUser = false;
      outputNameInput.value = 'merged.pdf';
      return;
    }

    if (!filenameEditedByUser) {
      outputNameInput.value = suggestMergedFilename(items.map((it) => it.file));
    }

    const totalSize = items.reduce((sum, it) => sum + it.file.size, 0);
    const invalidCount = items.filter((it) => it.error).length;
    queueSummary.textContent = `${items.length} file${items.length === 1 ? '' : 's'} · ${formatBytes(totalSize)}${
      invalidCount ? ` · ${invalidCount} invalid` : ''
    }`;

    fileListEl.innerHTML = '';
    items.forEach((item, index) => {
      const li = document.createElement('li');
      li.className = `file-item${item.error ? ' has-error' : ''}`;
      li.draggable = !activeJobId;
      li.dataset.index = String(index);

      li.innerHTML = `
        <span class="drag-handle" aria-hidden="true" title="Drag to reorder">⋮⋮</span>
        <div class="file-info">
          <div class="file-name"></div>
          <div class="file-meta"></div>
        </div>
        <div class="file-actions">
          <button type="button" class="btn btn-sm btn-icon" data-move="up" aria-label="Move ${item.file.name} up">↑</button>
          <button type="button" class="btn btn-sm btn-icon" data-move="down" aria-label="Move ${item.file.name} down">↓</button>
          <button type="button" class="btn btn-sm btn-icon btn-danger" data-remove aria-label="Remove ${item.file.name}">×</button>
        </div>
      `;

      li.querySelector('.file-name').textContent = item.file.name;
      const metaEl = li.querySelector('.file-meta');
      const sizeSpan = document.createElement('span');
      sizeSpan.textContent = `#${index + 1} · ${formatBytes(item.file.size)}`;
      metaEl.appendChild(sizeSpan);

      if (item.error) {
        const errSpan = document.createElement('span');
        errSpan.className = 'is-error-text';
        errSpan.textContent = item.error;
        metaEl.appendChild(errSpan);
      }

      const upBtn = li.querySelector('[data-move="up"]');
      const downBtn = li.querySelector('[data-move="down"]');
      const removeBtn = li.querySelector('[data-remove]');

      upBtn.disabled = index === 0 || Boolean(activeJobId);
      downBtn.disabled = index === items.length - 1 || Boolean(activeJobId);
      removeBtn.disabled = Boolean(activeJobId);

      upBtn.addEventListener('click', () => moveItem(index, index - 1));
      downBtn.addEventListener('click', () => moveItem(index, index + 1));
      removeBtn.addEventListener('click', () => {
        items.splice(index, 1);
        resultCard.hidden = true;
        syncQueueUi();
      });

      // Drag-and-drop reordering
      li.addEventListener('dragstart', (e) => {
        dragSourceIndex = index;
        li.classList.add('is-dragging');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', String(index));
        }
      });

      li.addEventListener('dragend', () => {
        dragSourceIndex = null;
        li.classList.remove('is-dragging');
        fileListEl.querySelectorAll('.is-drop-target').forEach((el) => el.classList.remove('is-drop-target'));
      });

      li.addEventListener('dragover', (e) => {
        if (dragSourceIndex === null || dragSourceIndex === index) return;
        e.preventDefault();
        li.classList.add('is-drop-target');
      });

      li.addEventListener('dragleave', () => {
        li.classList.remove('is-drop-target');
      });

      li.addEventListener('drop', (e) => {
        if (dragSourceIndex === null || dragSourceIndex === index) return;
        e.preventDefault();
        e.stopPropagation();
        li.classList.remove('is-drop-target');
        moveItem(dragSourceIndex, index);
      });

      fileListEl.appendChild(li);
    });

    mergeBtn.disabled = Boolean(activeJobId) || items.length < 2 || invalidCount > 0;
    mergeBtn.textContent = items.length < 2 ? 'Add at least 2 PDFs' : `Merge ${items.length} PDFs`;
  }

  function moveItem(fromIndex, toIndex) {
    if (fromIndex === toIndex || toIndex < 0 || toIndex >= items.length) return;
    const [moved] = items.splice(fromIndex, 1);
    items.splice(toIndex, 0, moved);
    syncQueueUi();
  }

  async function addFiles(fileList) {
    banner.clear();
    resultCard.hidden = true;
    const newItems = [];

    for (const file of fileList) {
      const headerError = await quickValidatePdfHeader(file);
      newItems.push({ id: nextId++, file, error: headerError });
    }

    items.push(...newItems);
    syncQueueUi();

    const invalid = newItems.filter((it) => it.error);
    if (invalid.length > 0) {
      banner.show(
        'Invalid PDF detected',
        invalid.map((it) => `${it.file.name}: ${it.error}`).join(' '),
        'error'
      );
    }
  }

  const dropzone = createDropzone({
    title: 'Drop PDF files here to merge',
    hint: 'Or click / press Enter to choose files · Drag rows below to reorder',
    accept: '.pdf,application/pdf',
    multiple: true,
    allowedExtensions: ['.pdf'],
    onFiles: (files) => addFiles(files),
    onInvalidFiles: (invalid) => {
      banner.show(
        'Unsupported file type',
        `Merge only accepts .pdf files. Skipped: ${invalid.map((f) => f.name).join(', ')}`,
        'warning'
      );
    },
  });

  dropSlot.appendChild(dropzone.element);
  addMoreBtn.addEventListener('click', () => dropzone.openPicker());
  clearAllBtn.addEventListener('click', () => {
    items.length = 0;
    lastResult = null;
    resultCard.hidden = true;
    banner.clear();
    syncQueueUi();
  });

  mergeBtn.addEventListener('click', () => {
    if (activeJobId || items.length < 2) return;
    banner.clear();
    resultCard.hidden = true;
    lastResult = null;

    const jobId = `merge-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const outName = sanitizePdfFilename(outputNameInput.value, 'merged.pdf');
    outputNameInput.value = outName;

    activeJobId = jobId;
    setBusy(true);
    progress.start('Starting merge worker…');

    const w = ensureWorker();
    w.onmessage = (e) => {
      const msg = e.data || {};
      if (msg.jobId !== jobId) return;

      if (msg.type === 'progress') {
        progress.update(msg.percent, msg.label);
      } else if (msg.type === 'done') {
        const blob = new Blob([msg.bytes], { type: 'application/pdf' });
        lastResult = { blob, filename: outName, pageCount: msg.pageCount };
        finishRun();

        resultTitle.textContent = `Merged ${items.length} PDFs (${msg.pageCount} pages)`;
        resultMeta.textContent = `${outName} · ${formatBytes(blob.size)}`;
        resultCard.hidden = false;

        if (compressAfterCheckbox.checked && isServiceOnline()) {
          const mergedFile = new File([blob], outName, { type: 'application/pdf' });
          onSendToCompress([mergedFile]);
        }
      } else if (msg.type === 'cancelled') {
        finishRun();
        banner.show('Merge cancelled', 'No file was generated.', 'warning');
      } else if (msg.type === 'error') {
        finishRun();
        banner.show('Merge failed', msg.message, 'error');
      }
    };

    w.onerror = (err) => {
      resetWorker();
      finishRun();
      banner.show('Worker error', err?.message || 'The PDF worker crashed unexpectedly.', 'error');
    };

    w.postMessage({
      type: 'merge',
      jobId,
      files: items.map((it) => it.file),
    });
  });

  downloadResultBtn.addEventListener('click', () => {
    if (!lastResult) return;
    triggerDownload(lastResult.blob, lastResult.filename);
  });

  chainCompressBtn.addEventListener('click', () => {
    if (!lastResult) return;
    const mergedFile = new File([lastResult.blob], lastResult.filename, { type: 'application/pdf' });
    onSendToCompress([mergedFile]);
  });

  updateServiceAvailability(isServiceOnline());

  return {
    addFiles,
    setServiceStatus: updateServiceAvailability,
  };
}
