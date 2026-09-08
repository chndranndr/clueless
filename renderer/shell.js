(() => {
  const api = window.clueless;
  if (!api) return;

  const $ = (id) => document.getElementById(id);
  const state = {
    sessionId: `session_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    requestId: null,
    settings: null,
    entries: [],
    activeEntry: null,
    state: 'ready',
    clickThrough: false,
    previousState: null
  };

  function escapeHtml(value) {
    return String(value)
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#039;');
  }

  function renderMarkdown(value) {
    const escaped = escapeHtml(value);
    return escaped.replace(/```([\w#+.-]*)\n?([\s\S]*?)```/g, (_match, language, code) =>
      `<pre class="code-block" data-language="${language}"><button class="copy-code" type="button">Copy</button><code>${code.trimEnd()}</code></pre>`
    ).replace(/\n\n/g, '<br><br>').replace(/\n/g, '<br>');
  }

  function setState(next, label) {
    state.state = next;
    $('state-label').textContent = label;
    $('state-label').dataset.state = next;
    $('stop-generation').hidden = !['generating', 'capturing'].includes(next);
  }

  function scrollTimeline() {
    const timeline = $('timeline');
    timeline.scrollTop = timeline.scrollHeight;
  }

  function renderEntry(entry) {
    const node = document.createElement('article');
    node.className = 'timeline-entry';
    node.dataset.requestId = entry.requestId || '';
    const source = document.createElement('div');
    source.className = 'entry-meta';
    source.innerHTML = `<span class="entry-source">${escapeHtml(entry.source || 'assistant')}</span><span class="entry-status">${escapeHtml(entry.status || '')}</span>`;
    const body = document.createElement('div');
    body.className = `entry-body${entry.error ? ' entry-error' : ''}`;
    body.innerHTML = entry.error ? escapeHtml(entry.error) : renderMarkdown(entry.text || '');
    node.append(source, body);
    if (entry.error && entry.retryable) {
      const retry = document.createElement('button');
      retry.className = 'entry-action';
      retry.type = 'button';
      retry.textContent = 'Retry';
      retry.addEventListener('click', () => $('composer').requestSubmit());
      node.append(retry);
    }
    body.querySelectorAll('.copy-code').forEach((button) => {
      button.addEventListener('click', async () => {
        const code = button.parentElement.querySelector('code')?.textContent || '';
        await navigator.clipboard?.writeText(code);
        button.textContent = 'Copied';
        setTimeout(() => { button.textContent = 'Copy'; }, 900);
      });
    });
    return node;
  }

  function redrawTimeline() {
    const timeline = $('timeline');
    timeline.replaceChildren();
    if (!state.entries.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = 'Ask a question or capture the active display.';
      timeline.append(empty);
      return;
    }
    state.entries.forEach((entry) => timeline.append(renderEntry(entry)));
    scrollTimeline();
  }

  function startEntry(requestId, source = 'text') {
    const entry = { requestId, source, status: 'Generating', text: '' };
    state.entries.push(entry);
    state.activeEntry = entry;
    state.requestId = requestId;
    redrawTimeline();
  }

  function handleEvent(event) {
    if (!event || event.sessionId !== state.sessionId) return;
    if (event.type === 'started') {
      startEntry(event.requestId);
      setState('generating', 'Generating…');
    } else if (event.type === 'capture') {
      state.requestId = event.requestId;
      const entry = { requestId: event.requestId, source: 'capture', status: 'Captured', text: '' };
      state.entries.push(entry);
      redrawTimeline();
      setState('capturing', 'Capturing…');
    } else if (event.type === 'delta') {
      if (!state.activeEntry || state.activeEntry.requestId !== event.requestId) startEntry(event.requestId);
      state.activeEntry.text += event.delta || '';
      state.activeEntry.status = 'Streaming';
      redrawTimeline();
    } else if (event.type === 'completed') {
      if (state.activeEntry) state.activeEntry.status = 'Complete';
      state.requestId = null;
      state.previousState = null;
      setState('complete', 'Complete');
      redrawTimeline();
    } else if (event.type === 'cancelled') {
      if (state.activeEntry) state.activeEntry.status = 'Cancelled';
      state.requestId = null;
      state.previousState = null;
      setState('ready', 'Ready');
      redrawTimeline();
    } else if (event.type === 'failed') {
      state.entries.push({ requestId: event.requestId, source: 'assistant', status: 'Error', error: event.error?.message || 'Request failed', retryable: event.error?.retryable });
      state.activeEntry = null;
      state.requestId = null;
      state.previousState = null;
      setState('error', 'Error');
      redrawTimeline();
    }
  }

  function requestId() { return `req_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`; }
  function requestOptions(source, text) {
    return { requestId: requestId(), sessionId: state.sessionId, source, text, contextPolicy: 'recent' };
  }

  function showRequestError(error, requestText = '') {
    state.entries.push({
      requestId: state.requestId || requestId(),
      source: 'assistant',
      status: 'Error',
      error: error?.message || 'Request failed',
      retryable: true
    });
    state.activeEntry = null;
    state.requestId = null;
    state.previousState = null;
    if (requestText) $('prompt-input').value = requestText;
    setState('error', 'Error');
    redrawTimeline();
  }

  function restoreCaptureState() {
    const previous = state.previousState || 'ready';
    state.previousState = null;
    state.requestId = null;
    const label = previous === 'complete' ? 'Complete' : previous === 'error' ? 'Error' : 'Ready';
    setState(previous, label);
  }

  async function submit(text) {
    const value = text.trim();
    if (!value) return;
    $('prompt-input').value = '';
    const request = requestOptions('text', value);
    state.entries.push({ requestId: request.requestId, source: 'user', status: 'Submitted', text: value });
    state.requestId = request.requestId;
    state.previousState = null;
    setState('generating', 'Generating…');
    redrawTimeline();
    try {
      await api.sendPrompt(request);
    } catch (error) {
      showRequestError(error, value);
    }
  }

  async function captureDisplay() {
    const request = { requestId: requestId(), sessionId: state.sessionId };
    state.requestId = request.requestId;
    state.previousState = state.state;
    setState('capturing', 'Capturing…');
    try {
      await api.captureDisplay(request);
    } catch (error) {
      showRequestError(error);
    }
  }

  async function captureArea() {
    const request = { requestId: requestId(), sessionId: state.sessionId };
    state.requestId = request.requestId;
    state.previousState = state.state;
    setState('capturing', 'Selecting…');
    try {
      const result = await api.captureArea(request);
      if (result?.cancelled) restoreCaptureState();
    } catch (error) {
      showRequestError(error);
    }
  }

  function openSettings() {
    $('settings-drawer').hidden = false;
    void loadSettings();
  }

  async function loadSettings() {
    const settings = await api.getSettings();
    state.settings = settings;
    $('provider-select').value = settings.provider;
    $('model-input').value = settings.model;
    $('skill-select').value = settings.skill;
    $('language-input').value = settings.language;
    $('presentation-mode').checked = settings.presentationMode;
    $('voice-confirmation').checked = settings.voiceConfirmation;
    $('skill-label').textContent = settings.skill;
    $('language-label').textContent = settings.language;
    $('auth-status').textContent = settings.auth?.configured
      ? `Authentication: ${settings.auth.source} ${settings.auth.maskedSuffix || ''}`
      : 'Authentication: not configured';
    try {
      const capabilities = await api.getCapabilities();
      $('protection-status').textContent = capabilities.contentProtection?.supported
        ? 'Capture protection available on this system.'
        : 'Capture protection unavailable on this system.';
    } catch {
      $('protection-status').textContent = 'Capability status unavailable.';
    }
  }

  $('composer').addEventListener('submit', (event) => { event.preventDefault(); void submit($('prompt-input').value); });
  $('prompt-input').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); $('composer').requestSubmit(); }
  });
  $('open-composer').addEventListener('click', () => $('prompt-input').focus());
  $('capture-display').addEventListener('click', () => void captureDisplay());
  $('capture-area').addEventListener('click', () => void captureArea());
  $('composer-area').addEventListener('click', () => void captureArea());
  $('stop-generation').addEventListener('click', async () => {
    try {
      if (state.requestId) await api.abort(state.requestId);
    } catch (error) {
      showRequestError(error);
    }
  });
  $('settings-toggle').addEventListener('click', openSettings);
  $('settings-close').addEventListener('click', () => { $('settings-drawer').hidden = true; });
  $('settings-cancel').addEventListener('click', () => { $('settings-drawer').hidden = true; });
  $('clear-session').addEventListener('click', async () => { await api.clearSession(state.sessionId); state.entries = []; state.activeEntry = null; setState('ready', 'Session cleared'); redrawTimeline(); });
  $('clickthrough-toggle').addEventListener('click', async () => {
    try {
      const result = await api.setClickThrough?.(!state.clickThrough);
      state.clickThrough = result?.enabled ?? !state.clickThrough;
      $('clickthrough-toggle').textContent = state.clickThrough ? 'Pass on' : 'Pass';
    } catch (error) {
      showRequestError(error);
    }
  });
  $('pin-toggle').addEventListener('click', async () => {
    try {
      if (!state.settings) await loadSettings();
      state.settings = await api.saveSettings({ alwaysOnTop: !state.settings.alwaysOnTop });
    } catch (error) {
      showRequestError(error);
    }
  });
  $('settings-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      state.settings = await api.saveSettings({
        provider: $('provider-select').value,
        model: $('model-input').value,
        skill: $('skill-select').value,
        language: $('language-input').value,
        presentationMode: $('presentation-mode').checked,
        voiceConfirmation: $('voice-confirmation').checked
      });
      $('skill-label').textContent = state.settings.skill;
      $('language-label').textContent = state.settings.language;
      $('settings-drawer').hidden = true;
    } catch (error) {
      showRequestError(error);
    }
  });

  api.onEvent(handleEvent);
  api.onStateChange((change) => {
    if (change?.state === 'settings') openSettings();
    if (change?.message) setState(change.state || 'ready', change.message);
  });
  api.onShortcut((action) => {
    if (action === 'captureDisplay') void captureDisplay();
    if (action === 'captureArea') void captureArea();
    if (action === 'openSettings') openSettings();
    if (action === 'clickThroughOff') {
      state.clickThrough = false;
      $('clickthrough-toggle').textContent = 'Pass';
    }
  });
  void loadSettings();
})();
