/* global PDFLib */
importScripts('../../vendor/pdf-lib/1.17.1/pdf-lib.min.js');

const cancelledJobs = new Set();

function yieldToEventLoop() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function hasPdfHeader(bytes) {
  const limit = Math.min(bytes.length, 1024);
  const needle = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-
  outer: for (let i = 0; i <= limit - needle.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) {
      if (bytes[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

function formatLoadError(filename, err) {
  const msg = err?.message || String(err);
  if (
    (PDFLib.EncryptedPDFError && err instanceof PDFLib.EncryptedPDFError) ||
    /encrypt|password/i.test(msg)
  ) {
    return `"${filename}" is password-protected (encrypted) and cannot be merged without unlocking it first.`;
  }
  return `"${filename}" could not be read (${msg}). It may be corrupted or not a valid PDF.`;
}

async function runMerge(jobId, files) {
  if (!files || files.length === 0) {
    throw new Error('No PDF files provided.');
  }

  const mergedDoc = await PDFLib.PDFDocument.create();
  let totalPagesMerged = 0;
  const CHUNK_SIZE = 25;

  for (let fileIdx = 0; fileIdx < files.length; fileIdx += 1) {
    if (cancelledJobs.has(jobId)) {
      throw new DOMException('Cancelled by user', 'AbortError');
    }

    const file = files[fileIdx];
    const basePct = (fileIdx / files.length) * 90;
    const spanPct = 90 / files.length;

    self.postMessage({
      type: 'progress',
      jobId,
      percent: basePct,
      label: `Reading "${file.name}" (${fileIdx + 1}/${files.length})…`,
    });

    let bytes = new Uint8Array(await file.arrayBuffer());
    if (cancelledJobs.has(jobId)) {
      bytes = null;
      throw new DOMException('Cancelled by user', 'AbortError');
    }

    if (bytes.length < 8 || !hasPdfHeader(bytes)) {
      bytes = null;
      throw new Error(`"${file.name}" is not a valid PDF file (missing %PDF- header).`);
    }

    let srcDoc;
    let pageCount;
    try {
      srcDoc = await PDFLib.PDFDocument.load(bytes, { ignoreEncryption: false });
      pageCount = srcDoc.getPageCount();
    } catch (err) {
      bytes = null;
      srcDoc = null;
      throw new Error(formatLoadError(file.name, err));
    }
    // Release raw input buffer as soon as parsed structure is built
    bytes = null;

    if (pageCount === 0) {
      throw new Error(`"${file.name}" has 0 pages.`);
    }

    for (let start = 0; start < pageCount; start += CHUNK_SIZE) {
      if (cancelledJobs.has(jobId)) {
        srcDoc = null;
        throw new DOMException('Cancelled by user', 'AbortError');
      }

      const end = Math.min(start + CHUNK_SIZE, pageCount);
      const indices = [];
      for (let p = start; p < end; p += 1) indices.push(p);

      let copiedPages;
      try {
        copiedPages = await mergedDoc.copyPages(srcDoc, indices);
      } catch (err) {
        srcDoc = null;
        throw new Error(formatLoadError(file.name, err));
      }
      for (const page of copiedPages) {
        mergedDoc.addPage(page);
      }

      totalPagesMerged += indices.length;
      const fileFraction = end / pageCount;
      self.postMessage({
        type: 'progress',
        jobId,
        percent: basePct + fileFraction * spanPct,
        label: `Merging "${file.name}" (${fileIdx + 1}/${files.length}) · Page ${end} / ${pageCount}`,
      });

      await yieldToEventLoop();
    }

    srcDoc = null;
  }

  if (cancelledJobs.has(jobId)) {
    throw new DOMException('Cancelled by user', 'AbortError');
  }

  self.postMessage({
    type: 'progress',
    jobId,
    percent: 93,
    label: `Writing merged PDF (${totalPagesMerged} pages)…`,
  });
  await yieldToEventLoop();

  const outBytes = await mergedDoc.save({ useObjectStreams: true });

  if (cancelledJobs.has(jobId)) {
    throw new DOMException('Cancelled by user', 'AbortError');
  }

  self.postMessage(
    {
      type: 'done',
      jobId,
      bytes: outBytes,
      pageCount: totalPagesMerged,
    },
    [outBytes.buffer]
  );
}

self.onmessage = async (event) => {
  const { type, jobId, files } = event.data || {};
  if (type === 'cancel') {
    if (jobId) cancelledJobs.add(jobId);
    return;
  }

  if (type === 'merge') {
    cancelledJobs.delete(jobId);
    try {
      await runMerge(jobId, files);
    } catch (err) {
      if (err?.name === 'AbortError' || cancelledJobs.has(jobId)) {
        self.postMessage({ type: 'cancelled', jobId });
      } else {
        self.postMessage({
          type: 'error',
          jobId,
          message: err?.message || 'Unexpected error while merging PDFs.',
        });
      }
    } finally {
      cancelledJobs.delete(jobId);
    }
  }
};
