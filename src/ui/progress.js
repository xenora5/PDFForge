/**
 * Reusable progress card (with cancel button) and dismissible error/warning banners.
 */
export function createProgressController(container, { onCancel } = {}) {
  const card = document.createElement('div');
  card.className = 'progress-card';
  card.hidden = true;
  card.innerHTML = `
    <div class="progress-header">
      <span class="progress-label" data-label>Preparing…</span>
      <div style="display:flex;align-items:center;gap:10px;">
        <span data-percent>0%</span>
        <button type="button" class="btn btn-danger btn-sm" data-cancel>Cancel</button>
      </div>
    </div>
    <div class="progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
      <div class="progress-fill" data-fill></div>
    </div>
  `;

  const labelEl = card.querySelector('[data-label]');
  const percentEl = card.querySelector('[data-percent]');
  const trackEl = card.querySelector('.progress-track');
  const fillEl = card.querySelector('[data-fill]');
  const cancelBtn = card.querySelector('[data-cancel]');

  cancelBtn.addEventListener('click', () => {
    cancelBtn.disabled = true;
    cancelBtn.textContent = 'Cancelling…';
    if (onCancel) onCancel();
  });

  container.appendChild(card);

  return {
    start(label = 'Starting…') {
      card.hidden = false;
      cancelBtn.disabled = false;
      cancelBtn.textContent = 'Cancel';
      this.update(0, label);
    },
    update(percent, label) {
      const clamped = Math.max(0, Math.min(100, Math.round(percent)));
      fillEl.style.width = `${clamped}%`;
      trackEl.setAttribute('aria-valuenow', String(clamped));
      percentEl.textContent = `${clamped}%`;
      if (label !== undefined) {
        labelEl.textContent = label;
      }
    },
    hide() {
      card.hidden = true;
    },
  };
}

export function createBannerController(container) {
  const banner = document.createElement('div');
  banner.className = 'banner banner-error';
  banner.setAttribute('role', 'alert');
  banner.hidden = true;
  banner.innerHTML = `
    <div class="banner-body">
      <div class="banner-title" data-title></div>
      <div data-message></div>
    </div>
    <button type="button" class="btn btn-sm" data-dismiss aria-label="Dismiss message">Dismiss</button>
  `;

  const titleEl = banner.querySelector('[data-title]');
  const msgEl = banner.querySelector('[data-message]');
  banner.querySelector('[data-dismiss]').addEventListener('click', () => {
    banner.hidden = true;
  });

  container.appendChild(banner);

  return {
    show(title, message, variant = 'error') {
      banner.className = `banner banner-${variant}`;
      titleEl.textContent = title;
      msgEl.textContent = message;
      banner.hidden = false;
    },
    clear() {
      banner.hidden = true;
    },
  };
}
