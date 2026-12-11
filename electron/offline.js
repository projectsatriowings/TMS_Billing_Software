(function () {
  const params = new URLSearchParams(window.location.search);
  const targetUrl = params.get('url') || 'https://tbs.atriowings.in/';
  const errorMsg = params.get('error') || '';

  const labelEl = document.getElementById('targetUrlLabel');
  const inputEl = document.getElementById('serverUrl');
  const errEl = document.getElementById('errDetail');
  const reconnectBtn = document.getElementById('reconnectBtn');
  const retryBtn = document.getElementById('retryBtn');

  if (labelEl) labelEl.textContent = targetUrl;
  if (inputEl) inputEl.value = targetUrl;
  if (errEl && errorMsg) {
    errEl.textContent = `Details: ${errorMsg}`;
    errEl.style.display = 'block';
  }

  if (reconnectBtn) {
    reconnectBtn.addEventListener('click', async () => {
      const nextUrl = (inputEl && inputEl.value ? inputEl.value : '').trim();
      if (!nextUrl) return;
      if (window.electronAPI && typeof window.electronAPI.saveServerUrl === 'function') {
        const ok = await window.electronAPI.saveServerUrl(nextUrl);
        if (!ok) return;
      }
      window.location.href = nextUrl;
    });
  }

  if (retryBtn) {
    retryBtn.addEventListener('click', () => {
      window.location.href = targetUrl;
    });
  }
})();

