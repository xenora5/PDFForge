import { createDropzone } from '../ui/dropzone.js';
import { createBannerController } from '../ui/progress.js';
import { downloadAsZip, formatBytes, triggerDownload } from '../ui/download.js';
import { renderServiceOfflineCallout, runLocalJob } from '../api/local-service.js';

const PRESET_INFO = {
  light: { label: 'Light', detail: '150 dpi · High quality' },
  balanced: { label: 'Balanced', detail: '120 dpi · Recommended' },
  maximum: { label: 'Maximum', detail: '72 dpi · Smallest size' },
  custom: { label: 'Custom', detail: 'Set DPI & JPEG quality' },
};

export function initCompressTool(panel, { onRetryService, onSendToMerge }) {
  let serviceOnline = false;
  const rows = []; // { id, file, status, percent, label, error, resultBlob, outputName, keptOriginal, originalSize, finalSize, controller }
  let nextId = 1;
  let runningBatch = false;
  let selectedPreset = 'balanced';
  let customDpi = 120;
  let customQuality = 75;
  let syncRowsFn = null;

  function addPdfFiles(files) {
    for (const file of files) {
      rows.push({
        id: nextId++,
        file,
        status: 'ready',
        percent: 0,
        label: 'Ready',
        error: null,
        resultBlob: null,
        outputName: file.name.replace(/\.pdf$/i, '') + '_compressed.pdf',
        keptOriginal: false,
        originalSize: file.size,
        finalSize: null,
        controller: null,
      });
    }
    syncRowsFn?.();
  }

  function render() {
    if (!serviceOnline) {
      panel.innerHTML = `
        <div class="panel-header">
          <div>
            <h2 class="panel-title">Compress PDF</h2>
            <p class="panel-desc">Downsample embedded images with Ghostscript while keeping text and vectors selectable.</p>
          </div>
        </div>
        <div data-offline-slot></div>
      `;
      const slot = panel.querySelector('[data-offline-slot]');
      renderServiceOfflineCallout(slot, 'Ghostscript PDF compression');
      slot.querySelector('[data-retry-service]')?.addEventListener('click', onRetryService);
      syncRowsFn = null;
      return;
    }

    panel.innerHTML = `
      <div class="panel-header">
        <div>
          <h2 class="panel-title">Compress PDF</h2>
          <p class="panel-desc">Uses Ghostscript locally to downsample images while keeping text selectable and vectors crisp.</p>
        </div>
      </div>

      <div class="preset-grid" role="radiogroup" aria-label="Compression preset">
        ${Object.entries(PRESET_INFO)
          .map(
            ([key, info]) => `
          <button type="button" class="preset-card${selectedPreset === key ? ' is-selected' : ''}" data-preset="${key}" role="radio" aria-checked="${selectedPreset === key}">
            <span class="preset-title">${info.label}</span>
            <span class="preset-detail">${info.detail}</span>
          </button>
        `
          )
          .join('')}
      </div>

      <div class="custom-settings" data-custom-settings ${selectedPreset === 'custom' ? '' : 'hidden'}>
        <label class="field-inline">
          <span>Image DPI (36–600)</span>
          <input type="number" class="text-input input-narrow" data-custom-dpi min="36" max="600" value="${customDpi}">
        </label>
        <label class="field-inline">
          <span>JPEG Quality (10–100)</span>
          <input type="number" class="text-input input-narrow" data-custom-quality min="10" max="100" value="${customQuality}">
        </label>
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
        <ul class="file-list" data-file-list aria-label="PDF files to compress"></ul>
        <div class="options-row">
          <div class="result-actions">
            <button type="button" class="btn btn-primary" data-compress-all>Compress PDFs</button>
            <button type="button" class="btn btn-danger" data-cancel-all hidden>Cancel Remaining</button>
          </div>
          <div class="result-actions" data-batch-actions hidden>
            <button type="button" class="btn btn-success" data-download-zip>Download All (.zip)</button>
            <button type="button" class="btn" data-chain-merge>Merge Results →</button>
          </div>
        </div>
      </div>
      <div data-feedback-slot></div>
    `;

    const presetButtons = Array.from(panel.querySelectorAll('[data-preset]'));
    const customBox = panel.querySelector('[data-custom-settings]');
    const dpiInput = panel.querySelector('[data-custom-dpi]');
    const qualityInput = panel.querySelector('[data-custom-quality]');
    const dropSlot = panel.querySelector('[data-dropzone-slot]');
    const queueSection = panel.querySelector('[data-queue-section]');
    const queueSummary = panel.querySelector('[data-queue-summary]');
    const fileListEl = panel.querySelector('[data-file-list]');
    const addMoreBtn = panel.querySelector('[data-add-more]');
    const clearAllBtn = panel.querySelector('[data-clear-all]');
    const compressAllBtn = panel.querySelector('[data-compress-all]');
    const cancelAllBtn = panel.querySelector('[data-cancel-all]');
    const batchActions = panel.querySelector('[data-batch-actions]');
    const downloadZipBtn = panel.querySelector('[data-download-zip]');
    const chainMergeBtn = panel.querySelector('[data-chain-merge]');
    const feedbackSlot = panel.querySelector('[data-feedback-slot]');

    const banner = createBannerController(feedbackSlot);

    presetButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        if (runningBatch) return;
        selectedPreset = btn.dataset.preset;
        presetButtons.forEach((b) => {
          const active = b.dataset.preset === selectedPreset;
          b.classList.toggle('is-selected', active);
          b.setAttribute('aria-checked', String(active));
        });
        customBox.hidden = selectedPreset !== 'custom';
      });
    });

    dpiInput.addEventListener('change', () => {
      customDpi = Math.max(36, Math.min(600, Number(dpiInput.value) || 120));
      dpiInput.value = String(customDpi);
    });

    qualityInput.addEventListener('change', () => {
      customQuality = Math.max(10, Math.min(100, Number(qualityInput.value) || 75));
      qualityInput.value = String(customQuality);
    });

    const dropzone = createDropzone({
      title: 'Drop PDF files here to compress',
      hint: 'One or many PDFs · Preserves selectable text & vectors · No file-size limits',
      accept: '.pdf,application/pdf',
      multiple: true,
      allowedExtensions: ['.pdf'],
      onFiles: (files) => {
        banner.clear();
        addPdfFiles(files);
      },
      onInvalidFiles: (invalid) => {
        banner.show(
          'Unsupported format',
          `Compress only accepts .pdf files. Skipped: ${invalid.map((f) => f.name).join(', ')}`,
          'warning'
        );
      },
    });

    dropSlot.appendChild(dropzone.element);
    addMoreBtn.addEventListener('click', () => dropzone.openPicker());
    clearAllBtn.addEventListener('click', () => {
      if (runningBatch) return;
      rows.length = 0;
      banner.clear();
      syncRows();
    });

    function syncRows() {
      queueSection.hidden = rows.length === 0;
      if (rows.length === 0) return;

      const doneRows = rows.filter((r) => r.status === 'done' && r.resultBlob);
      const pendingRows = rows.filter((r) => r.status !== 'running');
      const totalIn = rows.reduce((sum, r) => sum + r.originalSize, 0);

      queueSummary.textContent = `${rows.length} file${rows.length === 1 ? '' : 's'} · ${formatBytes(totalIn)} · ${doneRows.length} processed`;
      compressAllBtn.disabled = runningBatch || rows.length === 0;
      compressAllBtn.textContent = doneRows.length === rows.length && rows.length > 0 ? 'Re-compress All' : `Compress ${rows.length} PDF${rows.length === 1 ? '' : 's'}`;
      cancelAllBtn.hidden = !runningBatch;
      clearAllBtn.disabled = runningBatch;
      addMoreBtn.disabled = runningBatch;
      dropzone.setDisabled(runningBatch);
      presetButtons.forEach((b) => { b.disabled = runningBatch; });
      dpiInput.disabled = runningBatch;
      qualityInput.disabled = runningBatch;

      batchActions.hidden = doneRows.length === 0;
      downloadZipBtn.hidden = doneRows.length < 2;
      chainMergeBtn.hidden = doneRows.length < 2;

      fileListEl.innerHTML = '';
      rows.forEach((row, index) => {
        const li = document.createElement('li');
        li.className = `file-item file-item-progress${row.status === 'error' ? ' has-error' : ''}`;
        li.dataset.rowId = String(row.id);
        li.innerHTML = `
          <div class="file-info">
            <div class="file-name"></div>
            <div class="file-meta"></div>
            <div class="inline-progress" ${row.status === 'running' ? '' : 'hidden'}>
              <div class="progress-track"><div class="progress-fill" style="width:${Math.round(row.percent)}%"></div></div>
            </div>
          </div>
          <div class="file-actions"></div>
        `;

        li.querySelector('.file-name').textContent = row.file.name;
        const metaEl = li.querySelector('.file-meta');

        if (row.status === 'done' && row.finalSize !== null) {
          if (row.keptOriginal) {
            metaEl.innerHTML = `
              <span>Original: ${formatBytes(row.originalSize)}</span>
              <span>New: ${formatBytes(row.finalSize)}</span>
              <span class="savings-pill is-neutral">0% saved · Kept original (already optimal)</span>
            `;
          } else {
            const pct = ((row.originalSize - row.finalSize) / row.originalSize) * 100;
            metaEl.innerHTML = `
              <span>Original: ${formatBytes(row.originalSize)}</span>
              <span>New: ${formatBytes(row.finalSize)}</span>
              <span class="savings-pill is-saved">-${pct.toFixed(1)}% saved</span>
            `;
          }
        } else if (row.status === 'error') {
          metaEl.textContent = `${formatBytes(row.originalSize)} · ${row.error || 'Failed'}`;
          metaEl.classList.add('is-error-text');
        } else {
          metaEl.textContent = `${formatBytes(row.originalSize)} · ${row.label}`;
        }

        const actionsEl = li.querySelector('.file-actions');
        if (row.status === 'running') {
          const cancelBtn = document.createElement('button');
          cancelBtn.type = 'button';
          cancelBtn.className = 'btn btn-sm btn-danger';
          cancelBtn.textContent = 'Cancel';
          cancelBtn.addEventListener('click', () => row.controller?.abort());
          actionsEl.appendChild(cancelBtn);
        } else if (row.status === 'done' && row.resultBlob) {
          const dlBtn = document.createElement('button');
          dlBtn.type = 'button';
          dlBtn.className = 'btn btn-sm btn-success';
          dlBtn.textContent = row.keptOriginal ? 'Download Original' : 'Download';
          dlBtn.addEventListener('click', () => triggerDownload(row.resultBlob, row.outputName));
          actionsEl.appendChild(dlBtn);
        }

        if (row.status !== 'running') {
          const rmBtn = document.createElement('button');
          rmBtn.type = 'button';
          rmBtn.className = 'btn btn-sm btn-icon btn-danger';
          rmBtn.textContent = '×';
          rmBtn.setAttribute('aria-label', `Remove ${row.file.name}`);
          rmBtn.disabled = runningBatch;
          rmBtn.addEventListener('click', () => {
            rows.splice(index, 1);
            syncRows();
          });
          actionsEl.appendChild(rmBtn);
        }

        fileListEl.appendChild(li);
      });
    }

    syncRowsFn = syncRows;

    function updateRowProgress(row) {
      const li = fileListEl.querySelector(`[data-row-id="${row.id}"]`);
      if (!li) return;
      const metaEl = li.querySelector('.file-meta');
      const fillEl = li.querySelector('.progress-fill');
      if (metaEl) metaEl.textContent = `${formatBytes(row.originalSize)} · ${row.label}`;
      if (fillEl) fillEl.style.width = `${Math.round(row.percent)}%`;
    }

    compressAllBtn.addEventListener('click', async () => {
      if (runningBatch || rows.length === 0) return;
      banner.clear();
      runningBatch = true;
      syncRows();

      let batchCancelled = false;
      cancelAllBtn.onclick = () => {
        batchCancelled = true;
        rows.forEach((r) => r.controller?.abort());
      };

      for (const row of rows) {
        if (batchCancelled) break;

        row.status = 'running';
        row.percent = 0;
        row.error = null;
        row.keptOriginal = false;
        row.finalSize = null;
        row.resultBlob = null;
        row.label = 'Starting…';
        row.controller = new AbortController();
        syncRows();

        const formData = new FormData();
        formData.append('file', row.file, row.file.name);
        formData.append('preset', selectedPreset);
        if (selectedPreset === 'custom') {
          formData.append('dpi', String(customDpi));
          formData.append('jpeg_quality', String(customQuality));
        }

        try {
          const { blob, meta } = await runLocalJob({
            endpoint: '/api/compress',
            formData,
            signal: row.controller.signal,
            onProgress: (pct, label) => {
              row.percent = pct;
              row.label = label;
              updateRowProgress(row);
            },
          });
          row.status = 'done';
          row.resultBlob = blob;
          row.keptOriginal = Boolean(meta.keptOriginal);
          row.originalSize = meta.originalSize ?? row.file.size;
          row.finalSize = meta.finalSize ?? blob.size;
          row.outputName = meta.outputName || row.outputName;
          row.label = row.keptOriginal ? 'Kept original' : 'Compressed';
        } catch (err) {
          if (err?.name === 'AbortError') {
            row.status = 'cancelled';
            row.label = 'Cancelled';
          } else {
            row.status = 'error';
            row.error = err?.message || 'Compression failed';
          }
        } finally {
          row.controller = null;
          syncRows();
        }
      }

      runningBatch = false;
      syncRows();
    });

    downloadZipBtn.addEventListener('click', async () => {
      const done = rows.filter((r) => r.status === 'done' && r.resultBlob);
      if (done.length === 0) return;
      await downloadAsZip(
        done.map((r) => ({ filename: r.outputName, blob: r.resultBlob })),
        'compressed_pdfs.zip'
      );
    });

    chainMergeBtn.addEventListener('click', () => {
      const done = rows.filter((r) => r.status === 'done' && r.resultBlob);
      if (done.length === 0) return;
      const pdfFiles = done.map((r) => new File([r.resultBlob], r.outputName, { type: 'application/pdf' }));
      onSendToMerge(pdfFiles);
    });

    syncRows();
  }

  render();

  return {
    setServiceStatus(online) {
      if (online === serviceOnline) return;
      serviceOnline = online;
      render();
    },
    addFiles(files) {
      addPdfFiles(files);
    },
  };
}
