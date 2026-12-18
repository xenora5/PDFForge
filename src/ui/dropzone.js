/**
 * Creates an accessible drag-and-drop + file-picker zone.
 * Prevents the browser from opening dropped files outside the dropzone.
 */
let windowDragGuardInstalled = false;

function installWindowDragGuard() {
  if (windowDragGuardInstalled) return;
  windowDragGuardInstalled = true;
  for (const eventName of ['dragover', 'drop']) {
    window.addEventListener(eventName, (e) => {
      e.preventDefault();
    });
  }
}

export function createDropzone({
  title,
  hint,
  accept,
  multiple = true,
  allowedExtensions = [],
  onFiles,
  onInvalidFiles,
}) {
  installWindowDragGuard();

  const wrapper = document.createElement('div');
  wrapper.className = 'dropzone';
  wrapper.setAttribute('tabindex', '0');
  wrapper.setAttribute('role', 'button');
  wrapper.setAttribute('aria-label', `${title}. ${hint}`);

  wrapper.innerHTML = `
    <svg class="dropzone-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
      <path d="M12 16V4m0 0-4 4m4-4 4 4" stroke-linecap="round" stroke-linejoin="round"/>
      <path d="M4 16v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>
    <div class="dropzone-title"></div>
    <div class="dropzone-hint"></div>
    <input class="dropzone-input" type="file" ${multiple ? 'multiple' : ''} ${accept ? `accept="${accept}"` : ''} tabindex="-1" aria-hidden="true">
  `;

  wrapper.querySelector('.dropzone-title').textContent = title;
  wrapper.querySelector('.dropzone-hint').textContent = hint;
  const input = wrapper.querySelector('.dropzone-input');

  function handleCandidateFiles(fileList) {
    const raw = Array.from(fileList || []);
    if (raw.length === 0) return;

    if (!allowedExtensions.length) {
      onFiles(raw);
      return;
    }

    const valid = [];
    const invalid = [];
    for (const file of raw) {
      const lower = file.name.toLowerCase();
      const ok = allowedExtensions.some((ext) => lower.endsWith(ext));
      if (ok) {
        valid.push(file);
      } else {
        invalid.push(file);
      }
    }

    if (invalid.length > 0 && onInvalidFiles) {
      onInvalidFiles(invalid);
    }
    if (valid.length > 0) {
      onFiles(valid);
    }
  }

  wrapper.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      input.click();
    }
  });

  input.addEventListener('change', () => {
    handleCandidateFiles(input.files);
    input.value = '';
  });

  let dragDepth = 0;
  wrapper.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dragDepth += 1;
    wrapper.classList.add('is-dragover');
  });

  wrapper.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = 'copy';
    }
  });

  wrapper.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      wrapper.classList.remove('is-dragover');
    }
  });

  wrapper.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    wrapper.classList.remove('is-dragover');
    handleCandidateFiles(e.dataTransfer?.files);
  });

  return {
    element: wrapper,
    openPicker: () => input.click(),
    setDisabled: (disabled) => {
      input.disabled = disabled;
      wrapper.setAttribute('aria-disabled', String(disabled));
    },
  };
}
