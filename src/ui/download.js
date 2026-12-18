export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${units[unitIndex]}`;
}

export function sanitizePdfFilename(rawName, fallback = 'output.pdf') {
  const trimmed = (rawName || '').trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
  if (!trimmed) return fallback;
  return trimmed.toLowerCase().endsWith('.pdf') ? trimmed : `${trimmed}.pdf`;
}

export function suggestMergedFilename(files) {
  if (!files || files.length === 0) return 'merged.pdf';
  const base = files[0].name.replace(/\.pdf$/i, '').trim() || 'document';
  return sanitizePdfFilename(`${base}_merged.pdf`);
}

export function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export async function downloadAsZip(items, zipName = 'pdfforge_results.zip') {
  if (!window.JSZip) {
    throw new Error('JSZip failed to load. Refresh the page and try again.');
  }
  const zip = new window.JSZip();
  const usedNames = new Map();

  for (const item of items) {
    let name = item.filename;
    const count = usedNames.get(name) || 0;
    usedNames.set(name, count + 1);
    if (count > 0) {
      const dot = name.lastIndexOf('.');
      name = dot > 0
        ? `${name.slice(0, dot)}_${count + 1}${name.slice(dot)}`
        : `${name}_${count + 1}`;
    }
    zip.file(name, item.blob);
  }

  const zipBlob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
  triggerDownload(zipBlob, zipName);
}
