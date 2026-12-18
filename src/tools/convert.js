import { createDropzone } from '../ui/dropzone.js';
import { createBannerController } from '../ui/progress.js';
import { downloadAsZip, formatBytes, triggerDownload } from '../ui/download.js';
import { renderServiceOfflineCallout, runLocalJob } from '../api/local-service.js';

const ALLOWED_EXTS = ['.doc', '.docx', '.ppt', '.pptx'];

export function initConvertTool(panel, { onRetryService, onSendToMerge, onSendToCompress }) {
  let serviceOnline = false;
  const rows = []; // { id, file, status, percent, label, error, resultBlob, outputName, controller }
  let nextId = 1;
  let runningBatch = false;

  const bannerRef = { ctrl: null };

  function render() {
    if (!serviceOnline) {
      panel.innerHTML = `
        <div class="panel-header">
          <div>
            <h2 class="panel-title">Convert to PDF</h2>
            <p class="panel-desc">Convert Word (.doc, .docx) and PowerPoint (.ppt, .pptx) files to PDF locally using LibreOffice.</p>
          </div>
        </div>
        <div data-offline-slot></div>
      `;
      const slot = panel.querySelector('[data-offline-slot]');
      renderServiceOfflineCallout(slot, 'Word and PowerPoint to PDF conversion');
      slot.querySelector('[data-retry-service]')?.addEventListener('click', onRetryService);
      return;
    }

    panel.innerHTML = `
      <div class="panel-header">
        <div>
          <h2 class="panel-title">Convert to PDF</h2>
          <p class="panel-desc">Batch-convert Word (.doc, .docx) and PowerPoint (.ppt, .pptx) files locally via LibreOffice. Files never leave your machine.</p>
        </div>
      </div>
      <div data-dropzone-slot></div>
      <div data-queue-section hidden>
        <div class="toolbar-row">
          <span class="toolbar-meta" data-queue-summary></span>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="btn btn-sm" data-add-more>Add Files</button>
            <button type="button" class="btn btn-sm btn-danger" data-clear-all>Clear All</button>
          </div>
        </div>
        <ul class="file-list" data-file-list aria-label="Files to convert to PDF"></ul>
        <div class="options-row">
          <div class="result-actions">
            <button type="button" class="btn btn-primary" data-convert-all>Convert All to PDF</button>
            <button type="button" class="btn btn-danger" data-cancel-all hidden>Cancel Remaining</button>
          </div>
          <div class="result-actions" data-batch-actions hidden>
            <button type="button" class="btn btn-success" data-download-zip>Download All (.zip)</button>
            <button type="button" class="btn" data-chain-merge>Merge PDFs →</button>
            <button type="button" class="btn" data-chain-compress>Compress PDFs →</button>
          </div>
        </div>
      </div>
      <div data-feedback-slot></div>
    `;

    const dropSlot = panel.querySelector('[data-dropzone-slot]');
    const queueSection = panel.querySelector('[data-queue-section]');
    const queueSummary = panel.querySelector('[data-queue-summary]');
    const fileListEl = panel.querySelector('[data-file-list]');
    const addMoreBtn = panel.querySelector('[data-add-more]');
    const clearAllBtn = panel.querySelector('[data-clear-all]');
    const convertAllBtn = panel.querySelector('[data-convert-all]');
    const cancelAllBtn = panel.querySelector('[data-cancel-all]');
    const batchActions = panel.querySelector('[data-batch-actions]');
    const downloadZipBtn = panel.querySelector('[data-download-zip]');
    const chainMergeBtn = panel.querySelector('[data-chain-merge]');
    const chainCompressBtn = panel.querySelector('[data-chain-compress]');
    const feedbackSlot = panel.querySelector('[data-feedback-slot]');

    bannerRef.ctrl = createBannerController(feedbackSlot);

    const dropzone = createDropzone({
      title: 'Drop Word or PowerPoint files here',
      hint: 'Supports .doc, .docx, .ppt, .pptx · Multiple files allowed · No size caps',
      accept: '.doc,.docx,.ppt,.pptx',
      multiple: true,
      allowedExtensions: ALLOWED_EXTS,
      onFiles: (files) => {
        bannerRef.ctrl?.clear();
        for (const file of files) {
          rows.push({
            id: nextId++,
            file,
            status: 'ready',
            percent: 0,
            label: 'Ready',
            error: null,
            resultBlob: null,
            outputName: file.name.replace(/\.[^.]+$/, '') + '.pdf',
            controller: null,
          });
        }
        syncRows();
      },
      onInvalidFiles: (invalid) => {
        bannerRef.ctrl?.show(
          'Unsupported format',
          `Convert to PDF accepts .doc, .docx, .ppt, .pptx. Skipped: ${invalid.map((f) => f.name).join(', ')}`,
          'warning'
        );
      },
    });

    dropSlot.appendChild(dropzone.element);
    addMoreBtn.addEventListener('click', () => dropzone.openPicker());
    clearAllBtn.addEventListener('click', () => {
      if (runningBatch) return;
      rows.length = 0;
      bannerRef.ctrl?.clear();
      syncRows();
    });

    function syncRows() {
      queueSection.hidden = rows.length === 0;
      if (rows.length === 0) return;

      const doneRows = rows.filter((r) => r.status === 'done' && r.resultBlob);
      const pendingRows = rows.filter((r) => r.status === 'ready' || r.status === 'error' || r.status === 'cancelled');
      const totalBytes = rows.reduce((sum, r) => sum + r.file.size, 0);

      queueSummary.textContent = `${rows.length} file${rows.length === 1 ? '' : 's'} · ${formatBytes(totalBytes)} · ${doneRows.length} converted`;
      convertAllBtn.disabled = runningBatch || pendingRows.length === 0;
      convertAllBtn.textContent = pendingRows.length > 0 ? `Convert ${pendingRows.length} to PDF` : 'All Converted';
      cancelAllBtn.hidden = !runningBatch;
      clearAllBtn.disabled = runningBatch;
      addMoreBtn.disabled = runningBatch;
      dropzone.setDisabled(runningBatch);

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
        const infoParts = [`${formatBytes(row.file.size)}`];
        if (row.status === 'done' && row.resultBlob) {
          infoParts.push(`→ ${row.outputName} (${formatBytes(row.resultBlob.size)})`);
        } else if (row.status === 'error') {
          infoParts.push(row.error || 'Failed');
        } else {
          infoParts.push(row.label);
        }
        metaEl.textContent = infoParts.join(' · ');
        if (row.status === 'error') metaEl.classList.add('is-error-text');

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
          dlBtn.textContent = 'Download';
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

    function updateRowProgress(row) {
      const li = fileListEl.querySelector(`[data-row-id="${row.id}"]`);
      if (!li) return;
      const metaEl = li.querySelector('.file-meta');
      const fillEl = li.querySelector('.progress-fill');
      if (metaEl) metaEl.textContent = `${formatBytes(row.file.size)} · ${row.label}`;
      if (fillEl) fillEl.style.width = `${Math.round(row.percent)}%`;
    }

    convertAllBtn.addEventListener('click', async () => {
      if (runningBatch) return;
      bannerRef.ctrl?.clear();
      runningBatch = true;
      syncRows();

      let batchCancelled = false;
      const onCancelAll = () => {
        batchCancelled = true;
        rows.forEach((r) => r.controller?.abort());
      };
      cancelAllBtn.onclick = onCancelAll;

      for (const row of rows) {
        if (batchCancelled) break;
        if (row.status === 'done') continue;

        row.status = 'running';
        row.percent = 0;
        row.error = null;
        row.label = 'Starting…';
        row.controller = new AbortController();
        syncRows();

        const formData = new FormData();
        formData.append('file', row.file, row.file.name);

        try {
          const { blob, meta } = await runLocalJob({
            endpoint: '/api/convert',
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
          row.outputName = meta.outputName || row.outputName;
          row.label = 'Converted';
        } catch (err) {
          if (err?.name === 'AbortError') {
            row.status = 'cancelled';
            row.label = 'Cancelled';
          } else {
            row.status = 'error';
            row.error = err?.message || 'Conversion failed';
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
        'converted_pdfs.zip'
      );
    });

    chainMergeBtn.addEventListener('click', () => {
      const done = rows.filter((r) => r.status === 'done' && r.resultBlob);
      if (done.length === 0) return;
      const pdfFiles = done.map((r) => new File([r.resultBlob], r.outputName, { type: 'application/pdf' }));
      onSendToMerge(pdfFiles);
    });

    chainCompressBtn.addEventListener('click', () => {
      const done = rows.filter((r) => r.status === 'done' && r.resultBlob);
      if (done.length === 0) return;
      const pdfFiles = done.map((r) => new File([r.resultBlob], r.outputName, { type: 'application/pdf' }));
      onSendToCompress(pdfFiles);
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
  };
}
