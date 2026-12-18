import * as pdfjsLib from '../../vendor/pdfjs-dist/6.5.438/pdf.min.mjs';
import { createDropzone } from '../ui/dropzone.js';
import { createBannerController, createProgressController } from '../ui/progress.js';
import { downloadAsZip, formatBytes, triggerDownload } from '../ui/download.js';
import { renderServiceOfflineCallout, runLocalJob } from '../api/local-service.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = './vendor/pdfjs-dist/6.5.438/pdf.worker.min.mjs';

function formatPdfJsError(filename, err) {
  const msg = err?.message || String(err);
  if (err?.name === 'PasswordException' || /password/i.test(msg)) {
    return `"${filename}" is password-protected (encrypted) and cannot be exported without unlocking it first.`;
  }
  return `"${filename}" could not be read (${msg}). It may be corrupted or not a valid PDF.`;
}

function yieldFrame() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export function initPdfExportTool(panel, { onRetryService }) {
  let serviceOnline = false;
  let activeSubMode = 'images'; // 'images' | 'pptx'

  // Images state
  const imageInputFiles = [];
  let imageFormat = 'png'; // 'png' | 'jpg'
  let imageDpi = 150;
  let imageQuality = 90;
  let exportedImages = []; // { filename, blob, width, height }
  let imageController = null;

  // PPTX state
  const pptxRows = []; // { id, file, status, percent, label, error, resultBlob, outputName, controller }
  let nextPptxId = 1;
  let pptxMode = 'visual'; // 'visual' | 'editable'
  let pptxRunning = false;

  function render() {
    panel.innerHTML = `
      <div class="panel-header">
        <div>
          <h2 class="panel-title">PDF to PPT &amp; Images</h2>
          <p class="panel-desc">Export PDF pages to PNG/JPG images offline in your browser, or convert PDFs to PowerPoint (.pptx) via Docker.</p>
        </div>
      </div>

      <div class="mode-switch" role="radiogroup" aria-label="Export target">
        <button type="button" class="mode-btn${activeSubMode === 'images' ? ' is-selected' : ''}" data-submode="images" role="radio" aria-checked="${activeSubMode === 'images'}">
          <span>PDF → Images</span>
          <span class="tab-badge">Offline</span>
        </button>
        <button type="button" class="mode-btn${activeSubMode === 'pptx' ? ' is-selected' : ''}" data-submode="pptx" role="radio" aria-checked="${activeSubMode === 'pptx'}">
          <span>PDF → PowerPoint (.pptx)</span>
          <span class="tab-badge">Docker</span>
        </button>
      </div>

      <div data-submode-body></div>
    `;

    panel.querySelectorAll('[data-submode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (imageController || pptxRunning) return;
        const next = btn.dataset.submode;
        if (next === activeSubMode) return;
        activeSubMode = next;
        render();
      });
    });

    const body = panel.querySelector('[data-submode-body]');
    if (activeSubMode === 'images') {
      renderImagesView(body);
    } else {
      renderPptxView(body);
    }
  }

  function renderImagesView(container) {
    container.innerHTML = `
      <div class="custom-settings" style="margin-top:0;">
        <label class="field-inline">
          <span>Format</span>
          <select class="text-input input-narrow" data-img-format>
            <option value="png" ${imageFormat === 'png' ? 'selected' : ''}>PNG</option>
            <option value="jpg" ${imageFormat === 'jpg' ? 'selected' : ''}>JPG</option>
          </select>
        </label>
        <label class="field-inline">
          <span>DPI</span>
          <select class="text-input input-narrow" data-img-dpi>
            <option value="72" ${imageDpi === 72 ? 'selected' : ''}>72 (Screen)</option>
            <option value="150" ${imageDpi === 150 ? 'selected' : ''}>150 (Standard)</option>
            <option value="300" ${imageDpi === 300 ? 'selected' : ''}>300 (High)</option>
          </select>
        </label>
        <label class="field-inline" data-jpg-q-wrap ${imageFormat === 'jpg' ? '' : 'hidden'}>
          <span>JPG Quality</span>
          <input type="number" class="text-input input-narrow" data-img-quality min="10" max="100" value="${imageQuality}">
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
        <ul class="file-list" data-file-list aria-label="PDFs to export as images"></ul>
        <div class="options-row">
          <span class="panel-desc">100% client-side via PDF.js · Pages render one at a time.</span>
          <button type="button" class="btn btn-primary" data-export-btn>Export to Images</button>
        </div>
      </div>

      <div data-feedback-slot></div>

      <div class="result-card" data-result-card hidden>
        <div>
          <div class="banner-title" data-result-title></div>
          <div class="panel-desc" data-result-meta></div>
        </div>
        <div class="result-actions">
          <button type="button" class="btn btn-success" data-download-zip>Download All (.zip)</button>
          <button type="button" class="btn btn-success" data-download-single hidden>Download Image</button>
        </div>
      </div>
      <ul class="file-list" data-image-results-list style="margin-top:12px;" hidden></ul>
    `;

    const formatSel = container.querySelector('[data-img-format]');
    const dpiSel = container.querySelector('[data-img-dpi]');
    const qualityWrap = container.querySelector('[data-jpg-q-wrap]');
    const qualityInput = container.querySelector('[data-img-quality]');
    const dropSlot = container.querySelector('[data-dropzone-slot]');
    const queueSection = container.querySelector('[data-queue-section]');
    const queueSummary = container.querySelector('[data-queue-summary]');
    const fileListEl = container.querySelector('[data-file-list]');
    const addMoreBtn = container.querySelector('[data-add-more]');
    const clearAllBtn = container.querySelector('[data-clear-all]');
    const exportBtn = container.querySelector('[data-export-btn]');
    const feedbackSlot = container.querySelector('[data-feedback-slot]');
    const resultCard = container.querySelector('[data-result-card]');
    const resultTitle = container.querySelector('[data-result-title]');
    const resultMeta = container.querySelector('[data-result-meta]');
    const downloadZipBtn = container.querySelector('[data-download-zip]');
    const downloadSingleBtn = container.querySelector('[data-download-single]');
    const imageResultsList = container.querySelector('[data-image-results-list]');

    const banner = createBannerController(feedbackSlot);
    const progress = createProgressController(feedbackSlot, {
      onCancel: () => imageController?.abort(),
    });

    formatSel.addEventListener('change', () => {
      imageFormat = formatSel.value;
      qualityWrap.hidden = imageFormat !== 'jpg';
    });

    dpiSel.addEventListener('change', () => {
      imageDpi = Number(dpiSel.value) || 150;
    });

    qualityInput.addEventListener('change', () => {
      imageQuality = Math.max(10, Math.min(100, Number(qualityInput.value) || 90));
      qualityInput.value = String(imageQuality);
    });

    function syncQueue() {
      const busy = Boolean(imageController);
      queueSection.hidden = imageInputFiles.length === 0;
      dropzone.setDisabled(busy);
      addMoreBtn.disabled = busy;
      clearAllBtn.disabled = busy;
      exportBtn.disabled = busy || imageInputFiles.length === 0;
      formatSel.disabled = busy;
      dpiSel.disabled = busy;
      qualityInput.disabled = busy;

      if (imageInputFiles.length === 0) return;
      const totalBytes = imageInputFiles.reduce((s, f) => s + f.size, 0);
      queueSummary.textContent = `${imageInputFiles.length} PDF${imageInputFiles.length === 1 ? '' : 's'} · ${formatBytes(totalBytes)}`;

      fileListEl.innerHTML = '';
      imageInputFiles.forEach((file, idx) => {
        const li = document.createElement('li');
        li.className = 'file-item file-item-progress';
        li.innerHTML = `
          <div class="file-info">
            <div class="file-name"></div>
            <div class="file-meta"></div>
          </div>
          <div class="file-actions">
            <button type="button" class="btn btn-sm btn-icon btn-danger" data-remove aria-label="Remove ${file.name}">×</button>
          </div>
        `;
        li.querySelector('.file-name').textContent = file.name;
        li.querySelector('.file-meta').textContent = formatBytes(file.size);
        const rmBtn = li.querySelector('[data-remove]');
        rmBtn.disabled = busy;
        rmBtn.addEventListener('click', () => {
          imageInputFiles.splice(idx, 1);
          resultCard.hidden = true;
          imageResultsList.hidden = true;
          syncQueue();
        });
        fileListEl.appendChild(li);
      });
    }

    function renderResults() {
      if (exportedImages.length === 0) {
        resultCard.hidden = true;
        imageResultsList.hidden = true;
        return;
      }

      const totalOutBytes = exportedImages.reduce((s, it) => s + it.blob.size, 0);
      resultCard.hidden = false;
      resultTitle.textContent = `Exported ${exportedImages.length} image${exportedImages.length === 1 ? '' : 's'} (${imageFormat.toUpperCase()} · ${imageDpi} DPI)`;
      resultMeta.textContent = `Total size: ${formatBytes(totalOutBytes)}${exportedImages.length > 24 ? ' · Showing first 24 below (all included in ZIP)' : ''}`;

      downloadSingleBtn.hidden = exportedImages.length !== 1;
      downloadZipBtn.hidden = exportedImages.length < 2;

      imageResultsList.innerHTML = '';
      imageResultsList.hidden = false;
      const previewItems = exportedImages.slice(0, 24);
      previewItems.forEach((item) => {
        const li = document.createElement('li');
        li.className = 'file-item file-item-progress';
        li.innerHTML = `
          <div class="file-info">
            <div class="file-name"></div>
            <div class="file-meta"></div>
          </div>
          <div class="file-actions">
            <button type="button" class="btn btn-sm btn-success" data-dl>Download</button>
          </div>
        `;
        li.querySelector('.file-name').textContent = item.filename;
        li.querySelector('.file-meta').textContent = `${item.width}×${item.height} px · ${formatBytes(item.blob.size)}`;
        li.querySelector('[data-dl]').addEventListener('click', () => triggerDownload(item.blob, item.filename));
        imageResultsList.appendChild(li);
      });
    }

    const dropzone = createDropzone({
      title: 'Drop PDF files here to export as images',
      hint: 'Renders PNG or JPG offline in your browser · Supports multi-page & batch PDFs',
      accept: '.pdf,application/pdf',
      multiple: true,
      allowedExtensions: ['.pdf'],
      onFiles: (files) => {
        banner.clear();
        exportedImages = [];
        imageInputFiles.push(...files);
        renderResults();
        syncQueue();
      },
      onInvalidFiles: (invalid) => {
        banner.show(
          'Unsupported format',
          `PDF to Images accepts .pdf files. Skipped: ${invalid.map((f) => f.name).join(', ')}`,
          'warning'
        );
      },
    });

    dropSlot.appendChild(dropzone.element);
    addMoreBtn.addEventListener('click', () => dropzone.openPicker());
    clearAllBtn.addEventListener('click', () => {
      if (imageController) return;
      imageInputFiles.length = 0;
      exportedImages = [];
      banner.clear();
      renderResults();
      syncQueue();
    });

    downloadSingleBtn.addEventListener('click', () => {
      if (exportedImages.length === 1) {
        triggerDownload(exportedImages[0].blob, exportedImages[0].filename);
      }
    });

    downloadZipBtn.addEventListener('click', async () => {
      if (exportedImages.length === 0) return;
      const base = imageInputFiles[0]?.name.replace(/\.pdf$/i, '') || 'pdf';
      const zipName = imageInputFiles.length === 1 ? `${base}_images.zip` : 'pdfforge_images.zip';
      await downloadAsZip(exportedImages, zipName);
    });

    exportBtn.addEventListener('click', async () => {
      if (imageController || imageInputFiles.length === 0) return;
      banner.clear();
      exportedImages = [];
      renderResults();

      imageController = new AbortController();
      const { signal } = imageController;
      syncQueue();
      progress.start('Loading PDF renderer…');

      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d', { alpha: false });
      const mime = imageFormat === 'jpg' ? 'image/jpeg' : 'image/png';
      const ext = imageFormat === 'jpg' ? 'jpg' : 'png';
      const qualityArg = imageFormat === 'jpg' ? imageQuality / 100 : undefined;
      const scale = imageDpi / 72;

      let activeLoadingTask = null;
      let activePdfDoc = null;
      let activeRenderTask = null;

      const onAbort = () => {
        activeRenderTask?.cancel?.();
        if (typeof activeLoadingTask?.destroy === 'function') {
          activeLoadingTask.destroy();
        }
        if (typeof activePdfDoc?.cleanup === 'function') {
          activePdfDoc.cleanup();
        }
      };
      signal.addEventListener('abort', onAbort, { once: true });

      try {
        for (let fileIdx = 0; fileIdx < imageInputFiles.length; fileIdx += 1) {
          if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
          const file = imageInputFiles[fileIdx];
          const stem = file.name.replace(/\.pdf$/i, '') || 'document';
          const basePct = (fileIdx / imageInputFiles.length) * 100;
          const spanPct = 100 / imageInputFiles.length;

          progress.update(basePct, `Opening "${file.name}" (${fileIdx + 1}/${imageInputFiles.length})…`);

          let bytes = new Uint8Array(await file.arrayBuffer());
          activeLoadingTask = pdfjsLib.getDocument({ data: bytes });
          try {
            activePdfDoc = await activeLoadingTask.promise;
          } catch (err) {
            bytes = null;
            if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
            throw new Error(formatPdfJsError(file.name, err));
          }
          bytes = null;

          const totalPages = activePdfDoc.numPages;
          const padWidth = Math.max(3, String(totalPages).length);

          for (let pageNum = 1; pageNum <= totalPages; pageNum += 1) {
            if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');

            const page = await activePdfDoc.getPage(pageNum);
            const viewport = page.getViewport({ scale });
            canvas.width = Math.max(1, Math.floor(viewport.width));
            canvas.height = Math.max(1, Math.floor(viewport.height));

            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, canvas.width, canvas.height);

            activeRenderTask = page.render({ canvasContext: ctx, viewport });
            try {
              await activeRenderTask.promise;
            } catch (err) {
              if (signal.aborted || err?.name === 'RenderingCancelledException') {
                throw new DOMException('Cancelled', 'AbortError');
              }
              throw err;
            } finally {
              activeRenderTask = null;
            }

            const blob = await new Promise((resolve, reject) => {
              canvas.toBlob(
                (b) => (b ? resolve(b) : reject(new Error('Failed to encode canvas image.'))),
                mime,
                qualityArg
              );
            });

            page.cleanup();
            const pageLabel = String(pageNum).padStart(padWidth, '0');
            const filename = imageInputFiles.length === 1
              ? `${stem}_page_${pageLabel}.${ext}`
              : `${stem}/${stem}_page_${pageLabel}.${ext}`;

            exportedImages.push({
              filename,
              blob,
              width: canvas.width,
              height: canvas.height,
            });

            progress.update(
              basePct + (pageNum / totalPages) * spanPct,
              `Rendering "${file.name}" · Page ${pageNum} / ${totalPages}`
            );
            await yieldFrame();
          }

          if (typeof activePdfDoc.cleanup === 'function') {
            await activePdfDoc.cleanup();
          }
          if (typeof activeLoadingTask.destroy === 'function') {
            await activeLoadingTask.destroy();
          }
          activePdfDoc = null;
          activeLoadingTask = null;
        }

        progress.hide();
        renderResults();
      } catch (err) {
        progress.hide();
        if (err?.name === 'AbortError' || signal.aborted) {
          exportedImages = [];
          banner.show('Export cancelled', 'Image export was stopped.', 'warning');
        } else {
          exportedImages = [];
          banner.show('Export failed', err?.message || 'Could not export PDF to images.', 'error');
        }
      } finally {
        signal.removeEventListener('abort', onAbort);
        canvas.width = 0;
        canvas.height = 0;
        imageController = null;
        syncQueue();
      }
    });

    syncQueue();
    renderResults();
  }

  function renderPptxView(container) {
    if (!serviceOnline) {
      container.innerHTML = `<div data-offline-slot></div>`;
      const slot = container.querySelector('[data-offline-slot]');
      renderServiceOfflineCallout(slot, 'PDF to PowerPoint (.pptx) conversion');
      slot.querySelector('[data-retry-service]')?.addEventListener('click', onRetryService);
      return;
    }

    container.innerHTML = `
      <div class="preset-grid" style="grid-template-columns:repeat(2,minmax(0,1fr));" role="radiogroup" aria-label="PowerPoint conversion mode">
        <button type="button" class="preset-card${pptxMode === 'visual' ? ' is-selected' : ''}" data-pptx-mode="visual" role="radio" aria-checked="${pptxMode === 'visual'}">
          <span class="preset-title">Visual Exact Slides</span>
          <span class="preset-detail">150 DPI page slides · Preserves layout &amp; scans 100%</span>
        </button>
        <button type="button" class="preset-card${pptxMode === 'editable' ? ' is-selected' : ''}" data-pptx-mode="editable" role="radio" aria-checked="${pptxMode === 'editable'}">
          <span class="preset-title">Editable Slides (Best Effort)</span>
          <span class="preset-detail">LibreOffice Impress import · Complex layouts may shift</span>
        </button>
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
        <ul class="file-list" data-file-list aria-label="PDFs to convert to PowerPoint"></ul>
        <div class="options-row">
          <div class="result-actions">
            <button type="button" class="btn btn-primary" data-convert-all>Convert to PPTX</button>
            <button type="button" class="btn btn-danger" data-cancel-all hidden>Cancel Remaining</button>
          </div>
          <div class="result-actions" data-batch-actions hidden>
            <button type="button" class="btn btn-success" data-download-zip>Download All (.zip)</button>
          </div>
        </div>
      </div>
      <div data-feedback-slot></div>
    `;

    const modeButtons = Array.from(container.querySelectorAll('[data-pptx-mode]'));
    const dropSlot = container.querySelector('[data-dropzone-slot]');
    const queueSection = container.querySelector('[data-queue-section]');
    const queueSummary = container.querySelector('[data-queue-summary]');
    const fileListEl = container.querySelector('[data-file-list]');
    const addMoreBtn = container.querySelector('[data-add-more]');
    const clearAllBtn = container.querySelector('[data-clear-all]');
    const convertAllBtn = container.querySelector('[data-convert-all]');
    const cancelAllBtn = container.querySelector('[data-cancel-all]');
    const batchActions = container.querySelector('[data-batch-actions]');
    const downloadZipBtn = container.querySelector('[data-download-zip]');
    const feedbackSlot = container.querySelector('[data-feedback-slot]');

    const banner = createBannerController(feedbackSlot);

    modeButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        if (pptxRunning) return;
        pptxMode = btn.dataset.pptxMode;
        modeButtons.forEach((b) => {
          const active = b.dataset.pptxMode === pptxMode;
          b.classList.toggle('is-selected', active);
          b.setAttribute('aria-checked', String(active));
        });
      });
    });

    const dropzone = createDropzone({
      title: 'Drop PDF files here to convert to PowerPoint',
      hint: 'Outputs .pptx via local Docker converter · No size limits',
      accept: '.pdf,application/pdf',
      multiple: true,
      allowedExtensions: ['.pdf'],
      onFiles: (files) => {
        banner.clear();
        for (const file of files) {
          pptxRows.push({
            id: nextPptxId++,
            file,
            status: 'ready',
            percent: 0,
            label: 'Ready',
            error: null,
            resultBlob: null,
            outputName: file.name.replace(/\.pdf$/i, '') + '.pptx',
            controller: null,
          });
        }
        syncPptxRows();
      },
      onInvalidFiles: (invalid) => {
        banner.show(
          'Unsupported format',
          `PDF to PowerPoint accepts .pdf files. Skipped: ${invalid.map((f) => f.name).join(', ')}`,
          'warning'
        );
      },
    });

    dropSlot.appendChild(dropzone.element);
    addMoreBtn.addEventListener('click', () => dropzone.openPicker());
    clearAllBtn.addEventListener('click', () => {
      if (pptxRunning) return;
      pptxRows.length = 0;
      banner.clear();
      syncPptxRows();
    });

    function updateRowProgress(row) {
      const li = fileListEl.querySelector(`[data-row-id="${row.id}"]`);
      if (!li) return;
      const metaEl = li.querySelector('.file-meta');
      const fillEl = li.querySelector('.progress-fill');
      if (metaEl) metaEl.textContent = `${formatBytes(row.file.size)} · ${row.label}`;
      if (fillEl) fillEl.style.width = `${Math.round(row.percent)}%`;
    }

    function syncPptxRows() {
      queueSection.hidden = pptxRows.length === 0;
      if (pptxRows.length === 0) return;

      const doneRows = pptxRows.filter((r) => r.status === 'done' && r.resultBlob);
      const totalBytes = pptxRows.reduce((s, r) => s + r.file.size, 0);
      queueSummary.textContent = `${pptxRows.length} file${pptxRows.length === 1 ? '' : 's'} · ${formatBytes(totalBytes)} · ${doneRows.length} converted`;

      convertAllBtn.disabled = pptxRunning || pptxRows.length === 0;
      convertAllBtn.textContent = `Convert ${pptxRows.length} to PPTX`;
      cancelAllBtn.hidden = !pptxRunning;
      clearAllBtn.disabled = pptxRunning;
      addMoreBtn.disabled = pptxRunning;
      dropzone.setDisabled(pptxRunning);
      modeButtons.forEach((b) => { b.disabled = pptxRunning; });
      batchActions.hidden = doneRows.length < 2;

      fileListEl.innerHTML = '';
      pptxRows.forEach((row, index) => {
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
        if (row.status === 'done' && row.resultBlob) {
          metaEl.textContent = `${formatBytes(row.file.size)} → ${row.outputName} (${formatBytes(row.resultBlob.size)})`;
        } else if (row.status === 'error') {
          metaEl.textContent = `${formatBytes(row.file.size)} · ${row.error || 'Failed'}`;
          metaEl.classList.add('is-error-text');
        } else {
          metaEl.textContent = `${formatBytes(row.file.size)} · ${row.label}`;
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
          dlBtn.textContent = 'Download PPTX';
          dlBtn.addEventListener('click', () => triggerDownload(row.resultBlob, row.outputName));
          actionsEl.appendChild(dlBtn);
        }

        if (row.status !== 'running') {
          const rmBtn = document.createElement('button');
          rmBtn.type = 'button';
          rmBtn.className = 'btn btn-sm btn-icon btn-danger';
          rmBtn.textContent = '×';
          rmBtn.setAttribute('aria-label', `Remove ${row.file.name}`);
          rmBtn.disabled = pptxRunning;
          rmBtn.addEventListener('click', () => {
            pptxRows.splice(index, 1);
            syncPptxRows();
          });
          actionsEl.appendChild(rmBtn);
        }

        fileListEl.appendChild(li);
      });
    }

    convertAllBtn.addEventListener('click', async () => {
      if (pptxRunning) return;
      banner.clear();
      pptxRunning = true;
      syncPptxRows();

      let batchCancelled = false;
      cancelAllBtn.onclick = () => {
        batchCancelled = true;
        pptxRows.forEach((r) => r.controller?.abort());
      };

      for (const row of pptxRows) {
        if (batchCancelled) break;
        row.status = 'running';
        row.percent = 0;
        row.error = null;
        row.resultBlob = null;
        row.label = 'Starting…';
        row.controller = new AbortController();
        syncPptxRows();

        const formData = new FormData();
        formData.append('file', row.file, row.file.name);
        formData.append('mode', pptxMode);

        try {
          const { blob, meta } = await runLocalJob({
            endpoint: '/api/pdf-to-pptx',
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
          syncPptxRows();
        }
      }

      pptxRunning = false;
      syncPptxRows();
    });

    downloadZipBtn.addEventListener('click', async () => {
      const done = pptxRows.filter((r) => r.status === 'done' && r.resultBlob);
      if (done.length === 0) return;
      await downloadAsZip(
        done.map((r) => ({ filename: r.outputName, blob: r.resultBlob })),
        'converted_pptx.zip'
      );
    });

    syncPptxRows();
  }

  render();

  return {
    setServiceStatus(online) {
      if (online === serviceOnline) return;
      serviceOnline = online;
      if (activeSubMode === 'pptx') render();
    },
  };
}
