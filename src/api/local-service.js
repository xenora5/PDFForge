const DEFAULT_TIMEOUT_MS = 1200;

export function getConverterBaseUrl() {
  const { protocol, hostname, port } = window.location;
  if (protocol === 'http:' && (hostname === '127.0.0.1' || hostname === 'localhost') && port === '8787') {
    return '';
  }
  return 'http://127.0.0.1:8787';
}

export async function checkServiceHealth() {
  const baseUrl = getConverterBaseUrl();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);

  try {
    const res = await fetch(`${baseUrl}/api/health`, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!res.ok) {
      return { online: false, reason: `HTTP ${res.status}`, baseUrl };
    }
    const data = await res.json();
    return {
      online: Boolean(data?.ok),
      libreoffice: Boolean(data?.libreoffice),
      ghostscript: Boolean(data?.ghostscript),
      baseUrl,
    };
  } catch {
    return { online: false, baseUrl };
  } finally {
    clearTimeout(timer);
  }
}

export function renderServiceOfflineCallout(container, featureLabel) {
  container.innerHTML = `
    <div class="service-callout">
      <div>
        <div class="banner-title">Local converter service is not running</div>
        <p class="panel-desc">
          ${featureLabel} runs locally in Docker with no file limits. Start the container with
          <code>docker compose up</code> and open <code>http://127.0.0.1:8787</code> (or click Re-check Service).
        </p>
      </div>
      <button type="button" class="btn btn-primary" data-retry-service>Re-check Service</button>
    </div>
  `;
}

function uploadFormWithProgress(url, formData, signal, onUploadProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    xhr.responseType = 'json';

    const onAbort = () => xhr.abort();
    if (signal) {
      if (signal.aborted) {
        reject(new DOMException('Cancelled', 'AbortError'));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    xhr.upload.addEventListener('progress', (e) => {
      if (e.lengthComputable && onUploadProgress) {
        onUploadProgress((e.loaded / e.total) * 100);
      }
    });

    xhr.addEventListener('load', () => {
      signal?.removeEventListener('abort', onAbort);
      const body = xhr.response && typeof xhr.response === 'object' ? xhr.response : null;
      if (xhr.status >= 200 && xhr.status < 300 && body?.jobId) {
        resolve(body.jobId);
      } else {
        reject(new Error(body?.detail || `Server returned HTTP ${xhr.status}`));
      }
    });

    xhr.addEventListener('error', () => {
      signal?.removeEventListener('abort', onAbort);
      reject(new Error('Could not reach local converter service (docker compose up).'));
    });

    xhr.addEventListener('abort', () => {
      signal?.removeEventListener('abort', onAbort);
      reject(new DOMException('Cancelled', 'AbortError'));
    });

    xhr.send(formData);
  });
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Cancelled', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(new DOMException('Cancelled', 'AbortError'));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Upload a file to /api/convert or /api/compress, stream progress, support cancel,
 * and download the resulting PDF Blob once finished (server cleans up temp files immediately).
 */
export async function runLocalJob({ endpoint, formData, signal, onProgress }) {
  const baseUrl = getConverterBaseUrl();
  onProgress?.(0, 'Uploading to local converter…');

  const jobId = await uploadFormWithProgress(`${baseUrl}${endpoint}`, formData, signal, (pct) => {
    // Reserve 0-20% for streaming upload, 20-95% for processing, 95-100% for fetching result
    onProgress?.(pct * 0.2, `Uploading… ${Math.round(pct)}%`);
  });

  const cancelRemote = () => {
    fetch(`${baseUrl}/api/jobs/${jobId}/cancel`, { method: 'POST' }).catch(() => {});
  };
  signal?.addEventListener('abort', cancelRemote, { once: true });

  try {
    while (true) {
      if (signal?.aborted) {
        throw new DOMException('Cancelled', 'AbortError');
      }

      const statusRes = await fetch(`${baseUrl}/api/jobs/${jobId}`, {
        cache: 'no-store',
        signal,
      });
      if (!statusRes.ok) {
        throw new Error(`Lost track of job (HTTP ${statusRes.status}).`);
      }
      const status = await statusRes.json();

      if (status.status === 'done') {
        onProgress?.(96, 'Downloading result…');
        const fileRes = await fetch(`${baseUrl}/api/jobs/${jobId}/result`, {
          cache: 'no-store',
          signal,
        });
        if (!fileRes.ok) {
          throw new Error(`Failed to fetch output PDF (HTTP ${fileRes.status}).`);
        }
        const blob = await fileRes.blob();
        onProgress?.(100, 'Complete');
        return { blob, meta: status };
      }

      if (status.status === 'error') {
        throw new Error(status.error || 'Converter job failed.');
      }

      if (status.status === 'cancelled') {
        throw new DOMException('Cancelled', 'AbortError');
      }

      const scaled = 20 + (Number(status.percent) || 0) * 0.75;
      onProgress?.(scaled, status.label || 'Processing…');
      await sleep(300, signal);
    }
  } finally {
    signal?.removeEventListener('abort', cancelRemote);
  }
}
