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
    previousState: null,
    meeting: {
      open: false,
      provider: 'openai',
      transcriptionConfigured: null,
      modelInstalled: false,
      modelDownloading: false,
      modelDownloadPercent: 0,
      modelDownloadStatus: '',
      statusChecking: false,
      statusRequest: 0,
      configMessage: 'Checking transcription readiness…',
      phase: 'idle',
      source: 'system-audio',
      meetingId: null,
      attempt: null,
      segments: new Map(),
      translations: new Map(),
      durationMs: 0,
      result: null,
      exportAvailable: false,
      summaryFailed: false,
      exporting: false,
      view: 'transcript',
      decisionMode: 'decision',
      liveTranslation: false,
      liveAssist: true,
      rollingNotes: true,
      assist: null,
      rollingSummary: { keyPoints: [], decisions: [], updatedAt: null },
      glossary: []
    },
    kb: {
      open: false,
      loaded: false,
      enabled: true,
      activeProfileId: null,
      editingProfileId: null,
      profiles: [],
      documents: []
    }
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
    if (entry.watchPageId) node.dataset.watchPageId = entry.watchPageId;
    if (entry.highlighted) node.dataset.highlighted = 'true';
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

  const meetingSampleRate = 24000;

  function formatMeetingDuration(durationMs) {
    const seconds = Math.floor(Math.max(0, Number(durationMs) || 0) / 1000);
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const remainder = seconds % 60;
    return hours
      ? `${hours}:${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`
      : `${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`;
  }

  function formatMeetingTimestamp(timestampMs) {
    const seconds = Math.floor(Math.max(0, Number(timestampMs) || 0) / 1000);
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
  }

  function isGeminiProvider() {
    return state.settings?.provider === 'gemini';
  }

  function availableMeetingProviders() {
    return isGeminiProvider() ? ['gemini', 'sherpa'] : ['openai', 'openai-whisper', 'sherpa'];
  }

  function resolveMeetingTranscriptionProvider(settings) {
    if (settings?.meetingTranscriptionProvider === 'sherpa') return 'sherpa';
    if (settings?.provider === 'gemini') return 'gemini';
    if (settings?.meetingTranscriptionProvider === 'openai-whisper') return 'openai-whisper';
    return 'openai';
  }

  function meetingProviderLabel(provider) {
    if (provider === 'sherpa') return 'Sherpa local';
    if (provider === 'gemini') return 'Gemini Live';
    if (provider === 'openai-whisper') return 'OpenAI Whisper';
    return 'OpenAI Realtime';
  }

  function renderMeetingProviderOptions() {
    const select = $('meeting-transcription-provider');
    if (!select) return;
    const options = isGeminiProvider()
      ? [modelOption('gemini', 'Gemini Live'), modelOption('sherpa', 'Sherpa · Local EN')]
      : [
          modelOption('openai', 'OpenAI Realtime'),
          modelOption('openai-whisper', 'OpenAI Whisper (whisper-1)'),
          modelOption('sherpa', 'Sherpa · Local EN')
        ];
    select.replaceChildren(...options);
    select.value = state.meeting.provider;
  }

  function setMeetingStatus(message) {
    $('meeting-status').textContent = message;
  }
  function updateMeetingDisclosure() {
    if (state.meeting.provider === 'sherpa') {
      $('meeting-disclosure').textContent = 'Sherpa transcription is English-only and runs locally; raw audio stays on this device. The finalized transcript is sent to your configured Pi summary provider.';
    } else if (state.meeting.provider === 'gemini') {
      $('meeting-disclosure').textContent = 'Audio is streamed to Gemini Live for transcription. The finalized transcript is sent to your configured Pi summary provider.';
    } else if (state.meeting.provider === 'openai-whisper') {
      $('meeting-disclosure').textContent = 'Speech segments are sent to OpenAI Whisper (whisper-1) for transcription. The finalized transcript is sent to your configured Pi summary provider.';
    } else {
      $('meeting-disclosure').textContent = 'Audio is streamed to OpenAI Realtime for transcription. The finalized transcript is sent to your configured Pi summary provider.';
    }
    const pipeline = $('meeting-pipeline-status');
    if (pipeline) {
      const sttLabel = state.meeting.provider === 'gemini'
        ? 'Gemini Live (16kHz)'
        : state.meeting.provider === 'sherpa'
          ? 'Sherpa Local (16kHz)'
          : state.meeting.provider === 'openai-whisper'
            ? 'OpenAI Whisper (whisper-1)'
            : 'OpenAI Realtime (24kHz)';
      const routerLabel = isGeminiProvider() ? 'Decisions Router' : 'Heuristic Router';
      pipeline.textContent = `${sttLabel} · ${routerLabel} · Pi Summary`;
    }
  }

  function setMeetingError(error) {
    const message = typeof error === 'string' ? error : error?.message || 'Meeting operation failed.';
    $('meeting-error').textContent = message;
    $('meeting-error').hidden = !message;
  }

  function clearMeetingError() {
    $('meeting-error').textContent = '';
    $('meeting-error').hidden = true;
  }

  function updateMeetingDuration() {
    $('meeting-duration').textContent = formatMeetingDuration(state.meeting.durationMs);
  }

  function setMeetingAudioLevel(percent) {
    const bar = $('meeting-audio-level');
    if (!bar) return;
    const clamped = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
    if (bar.style) bar.style.width = `${clamped}%`;
  }

  function setMeetingView(view) {
    if (view === 'summary' || view === 'notes' || view === 'transcript') {
      state.meeting.view = view;
    } else {
      state.meeting.view = 'transcript';
    }
    renderMeetingControls();
  }

  function renderCopilotToggles() {
    const meeting = state.meeting;
    const toggleMap = [
      ['meeting-toggle-translation', meeting.liveTranslation === true],
      ['meeting-toggle-assist', meeting.liveAssist !== false],
      ['meeting-toggle-rolling', meeting.rollingNotes !== false]
    ];
    for (const [id, pressed] of toggleMap) {
      const button = $(id);
      if (button) button.setAttribute('aria-pressed', String(pressed));
    }
    const modeSelect = $('meeting-decision-mode');
    if (modeSelect) {
      const provider = state.settings?.provider;
      const decisionLabel = provider === 'gemini'
        ? 'Router: Decisions API (gemini-decision-2)'
        : provider === 'openai'
          ? 'Router: Decisions API (gpt-6-luna)'
          : 'Router: Decisions API';
      if (modeSelect.options?.[0]) modeSelect.options[0].textContent = decisionLabel;
      modeSelect.value = meeting.decisionMode === 'llm' ? 'llm' : 'decision';
    }
  }

  async function saveMeetingDecisionMode() {
    const modeSelect = $('meeting-decision-mode');
    if (!modeSelect) return;
    const requested = modeSelect.value === 'llm' ? 'llm' : 'decision';
    const previous = state.meeting.decisionMode;
    if (requested === previous) return;
    state.meeting.decisionMode = requested;
    renderCopilotToggles();
    if (typeof api.saveSettings !== 'function') return;
    try {
      const updated = await api.saveSettings({ meetingDecisionMode: requested });
      if (updated && typeof updated === 'object') {
        state.settings = { ...state.settings, ...updated };
        if (updated.meetingDecisionMode === 'llm' || updated.meetingDecisionMode === 'decision') {
          state.meeting.decisionMode = updated.meetingDecisionMode;
        }
      }
      renderCopilotToggles();
    } catch (error) {
      state.meeting.decisionMode = previous;
      renderCopilotToggles();
      setMeetingError(error);
    }
  }

  async function toggleCopilotSetting(stateKey, settingKey) {
    const meeting = state.meeting;
    const previous = meeting[stateKey];
    const next = !previous;
    meeting[stateKey] = next;
    renderCopilotToggles();
    if (typeof api.saveSettings !== 'function') return;
    try {
      const updated = await api.saveSettings({ [settingKey]: next });
      if (updated && typeof updated === 'object') {
        state.settings = { ...state.settings, ...updated };
        if (typeof updated[settingKey] === 'boolean') meeting[stateKey] = updated[settingKey];
      }
      renderCopilotToggles();
    } catch (error) {
      meeting[stateKey] = previous;
      renderCopilotToggles();
      setMeetingError(error);
    }
  }

  function renderLiveAssist() {
    const card = $('meeting-assist-card');
    if (!card) return;
    const assist = state.meeting.assist;
    if (!assist || assist.dismissed) {
      card.hidden = true;
      return;
    }
    card.hidden = false;
    const badge = $('meeting-assist-badge');
    if (badge) {
      const conf = Number.isFinite(Number(assist.confidence)) ? ` · ${Math.round(Number(assist.confidence))}%` : '';
      badge.textContent = assist.streaming ? `ANALYZING QUESTION${conf}` : `QUESTION DETECTED${conf}`;
    }
    const category = $('meeting-assist-category');
    if (category) category.textContent = assist.category || 'technical';
    const question = $('meeting-assist-question');
    if (question) {
      const translatedQ = assist.segmentId ? state.meeting.translations.get(assist.segmentId) : '';
      question.textContent = translatedQ
        ? `${assist.question || ''} (EN: ${translatedQ})`
        : (assist.question || '');
    }

    const pointsList = $('meeting-assist-points');
    const streamEl = $('meeting-assist-stream');
    if (pointsList && streamEl) {
      pointsList.replaceChildren();
      if (Array.isArray(assist.talkingPoints) && assist.talkingPoints.length > 0) {
        pointsList.hidden = false;
        streamEl.hidden = true;
        streamEl.textContent = '';
        const translations = Array.isArray(assist.talkingPointTranslations) ? assist.talkingPointTranslations : [];
        for (let index = 0; index < assist.talkingPoints.length; index += 1) {
          const point = assist.talkingPoints[index];
          const translated = typeof translations[index] === 'string' ? translations[index].trim() : '';
          const li = document.createElement('li');
          if (translated) {
            const primary = document.createElement('span');
            primary.className = 'assist-point-text';
            primary.textContent = point;
            const enWrap = document.createElement('div');
            enWrap.className = 'assist-point-translation';
            const enBadge = document.createElement('span');
            enBadge.className = 'transcript-en-badge';
            enBadge.textContent = 'EN';
            const enText = document.createElement('span');
            enText.className = 'assist-point-en-text';
            enText.textContent = translated;
            enWrap.append(enBadge, enText);
            li.append(primary, enWrap);
          } else {
            li.textContent = point;
          }
          pointsList.append(li);
        }
      } else {
        pointsList.hidden = true;
        streamEl.hidden = false;
        streamEl.textContent = assist.streamText || 'Drafting talking points…';
      }
    }
  }

  async function copyLiveAssist() {
    const assist = state.meeting.assist;
    if (!assist) return;
    const text = Array.isArray(assist.talkingPoints) && assist.talkingPoints.length
      ? assist.talkingPoints.map((point) => `- ${point}`).join('\n')
      : (assist.streamText || '');
    if (!text) return;
    try {
      await navigator.clipboard?.writeText?.(text);
      const btn = $('meeting-assist-copy');
      if (btn) {
        btn.textContent = 'Copied';
        setTimeout(() => { btn.textContent = 'Copy'; }, 900);
      }
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  }

  function dismissLiveAssist() {
    if (state.meeting.assist) {
      state.meeting.assist.dismissed = true;
      renderLiveAssist();
    }
  }

  function renderRollingSummary() {
    const summary = state.meeting.rollingSummary;
    const empty = $('meeting-rolling-empty');
    const kpGroup = $('meeting-rolling-keypoints-group');
    const kpList = $('meeting-rolling-keypoints');
    const decGroup = $('meeting-rolling-decisions-group');
    const decList = $('meeting-rolling-decisions');
    const updated = $('meeting-rolling-updated');

    const keyPoints = Array.isArray(summary?.keyPoints) ? summary.keyPoints : [];
    const decisions = Array.isArray(summary?.decisions) ? summary.decisions : [];
    const hasContent = keyPoints.length > 0 || decisions.length > 0;

    if (empty) empty.hidden = hasContent;
    if (kpGroup && kpList) {
      kpGroup.hidden = keyPoints.length === 0;
      kpList.replaceChildren();
      for (const item of keyPoints) {
        const li = document.createElement('li');
        li.textContent = item;
        kpList.append(li);
      }
    }
    if (decGroup && decList) {
      decGroup.hidden = decisions.length === 0;
      decList.replaceChildren();
      for (const item of decisions) {
        const li = document.createElement('li');
        li.textContent = item;
        decList.append(li);
      }
    }
    if (updated) {
      if (!summary?.updatedAt) {
        updated.textContent = 'Waiting';
      } else {
        const elapsedSec = Math.max(0, Math.round((Date.now() - summary.updatedAt) / 1000));
        updated.textContent = elapsedSec < 5 ? 'Updated just now' : `Updated ${elapsedSec}s ago`;
      }
    }
  }

  function renderRollingGlossary() {
    const entries = Array.isArray(state.meeting.glossary) ? state.meeting.glossary : [];
    const count = $('meeting-glossary-count');
    const empty = $('meeting-glossary-empty');
    const list = $('meeting-glossary-list');
    if (count) count.textContent = String(entries.length);
    if (empty) empty.hidden = entries.length > 0;
    if (!list) return;
    list.hidden = entries.length === 0;
    list.replaceChildren();
    for (const entry of entries) {
      const row = document.createElement('div');
      row.className = 'glossary-row';
      const term = document.createElement('dt');
      term.className = 'glossary-term';
      term.textContent = entry.term || '';
      const def = document.createElement('dd');
      def.className = 'glossary-def';
      def.textContent = entry.definition || '';
      row.append(term, def);
      list.append(row);
    }
  }

  function renderMeetingControls() {
    const meeting = state.meeting;
    const busy = ['starting', 'recording', 'stopping', 'summarizing'].includes(meeting.phase);
    const sherpaSelected = meeting.provider === 'sherpa';
    const hasSummary = Boolean(meeting.result || meeting.summaryFailed);
    const tabs = $('meeting-view-tabs');
    const workspace = $('meeting-workspace');
    const transcriptSection = $('meeting-transcript-section');
    const showingSummary = hasSummary && meeting.view === 'summary';
    $('meeting-panel').hidden = !meeting.open;
    $('meeting-panel').dataset.phase = meeting.phase;
    $('meeting-panel').dataset.hasSummary = String(hasSummary);
    $('meeting-status').dataset.phase = meeting.phase;
    $('meeting-toggle').setAttribute('aria-expanded', String(meeting.open));
    $('meeting-toggle').setAttribute('aria-label', meeting.open ? 'Hide Meeting mode' : 'Show Meeting mode');
    $('meeting-toggle').title = meeting.open ? 'Hide Meeting mode' : 'Show Meeting mode';
    $('meeting-toggle').disabled = busy && meeting.open;
    $('meeting-hide').disabled = busy;
    $('meeting-source').disabled = busy;
    $('meeting-transcription-provider').value = meeting.provider;
    $('meeting-transcription-provider').disabled = busy || meeting.modelDownloading;
    $('meeting-start').hidden = meeting.phase === 'recording';
    $('meeting-start').disabled = meeting.transcriptionConfigured !== true || meeting.statusChecking || meeting.modelDownloading || busy;
    $('meeting-stop').hidden = meeting.phase !== 'recording';
    $('meeting-stop').disabled = meeting.phase !== 'recording';
    if ($('meeting-audio-meter')) $('meeting-audio-meter').hidden = meeting.phase !== 'recording';
    $('meeting-config-note').textContent = meeting.configMessage;
    $('meeting-config-note').hidden = !meeting.configMessage;
    $('meeting-model-install').hidden = !sherpaSelected || (meeting.modelInstalled && !meeting.modelDownloading);
    $('meeting-model-download').hidden = !sherpaSelected || meeting.modelInstalled;
    $('meeting-model-download').disabled = busy || meeting.modelDownloading || meeting.statusChecking;
    $('meeting-model-progress').hidden = !meeting.modelDownloading;
    $('meeting-model-progress').value = meeting.modelDownloadPercent;
    $('meeting-model-status').textContent = meeting.modelDownloadStatus;
    if (tabs) tabs.hidden = false;
    if ($('meeting-tab-summary')) {
      $('meeting-tab-summary').hidden = !hasSummary;
      $('meeting-tab-summary').setAttribute('aria-selected', String(meeting.view === 'summary'));
    }
    if ($('meeting-tab-transcript')) $('meeting-tab-transcript').setAttribute('aria-selected', String(meeting.view === 'transcript'));
    if ($('meeting-tab-notes')) $('meeting-tab-notes').setAttribute('aria-selected', String(meeting.view === 'notes'));
    if ($('meeting-body')) $('meeting-body').dataset.activeView = meeting.view;
    if (workspace) workspace.hidden = showingSummary;
    if (transcriptSection) transcriptSection.hidden = showingSummary;
    $('meeting-summary').hidden = !showingSummary;
    $('meeting-export').hidden = !meeting.exportAvailable;
    $('meeting-export').disabled = meeting.exporting;
    renderCopilotToggles();
  }

  function resetMeetingTranscript() {
    state.meeting.segments.clear();
    state.meeting.translations.clear();
    const transcript = $('meeting-transcript');
    transcript.replaceChildren();
    const empty = document.createElement('li');
    empty.className = 'meeting-empty';
    empty.textContent = 'Transcript will appear here.';
    transcript.append(empty);
  }

  function resetMeetingView() {
    const meeting = state.meeting;
    meeting.meetingId = null;
    meeting.durationMs = 0;
    meeting.result = null;
    meeting.exportAvailable = false;
    meeting.summaryFailed = false;
    meeting.exporting = false;
    meeting.view = 'transcript';
    meeting.assist = null;
    meeting.rollingSummary = { keyPoints: [], decisions: [], updatedAt: null };
    meeting.glossary = [];
    $('meeting-summary-content').replaceChildren();
    setMeetingAudioLevel(0);
    clearMeetingError();
    resetMeetingTranscript();
    renderLiveAssist();
    renderRollingSummary();
    renderRollingGlossary();
    updateMeetingDuration();
  }

  function setMeetingPanelOpen(open) {
    const meeting = state.meeting;
    const busy = ['starting', 'recording', 'stopping', 'summarizing'].includes(meeting.phase);
    if (!open && busy) return;
    meeting.open = open;
    renderMeetingControls();
    if (open) ($('meeting-source').disabled ? $('meeting-hide') : $('meeting-source')).focus();
    else $('meeting-toggle').focus();
  }

  function meetingBridgeAvailable() {
    return [
      'getMeetingStatus',
      'startMeeting',
      'beginMeetingCapture',
      'appendMeetingAudio',
      'stopMeeting',
      'cancelMeeting',
      'exportMeeting',
      'downloadSherpaModel',
      'saveSettings'
    ].every((method) => typeof api[method] === 'function') && typeof api.onMeetingEvent === 'function';
  }

  async function loadMeetingStatus() {
    const meeting = state.meeting;
    const provider = meeting.provider;
    const request = ++meeting.statusRequest;
    meeting.statusChecking = true;
    meeting.transcriptionConfigured = false;
    meeting.configMessage = 'Checking transcription readiness…';
    setMeetingStatus('Checking transcription readiness…');
    renderMeetingControls();
    try {
      if (!meetingBridgeAvailable()) throw new Error('Meeting controls are unavailable.');
      const status = await api.getMeetingStatus();
      if (request !== meeting.statusRequest || provider !== meeting.provider) return;
      meeting.modelInstalled = provider === 'sherpa' && status?.modelInstalled === true;
      meeting.modelDownloadStatus = meeting.modelInstalled ? 'Local English model installed and verified.' : '';
      meeting.transcriptionConfigured = status?.transcriptionConfigured === true;
      meeting.configMessage = provider === 'sherpa'
        ? meeting.modelInstalled
          ? ''
          : 'Sherpa is English-only. Download the local model before starting; no automatic download or provider fallback occurs.'
        : provider === 'gemini'
          ? meeting.transcriptionConfigured
            ? ''
            : 'Gemini Live requires a Gemini API key in Pi authentication settings.'
          : provider === 'openai-whisper'
            ? meeting.transcriptionConfigured
              ? ''
              : 'OpenAI Whisper requires an OpenAI API key in Pi authentication settings; Pi Codex OAuth alone is not sufficient.'
            : meeting.transcriptionConfigured
              ? ''
              : 'OpenAI Realtime requires an OpenAI API key in Pi authentication settings; Pi Codex OAuth alone is not sufficient.';
      setMeetingStatus(meeting.transcriptionConfigured ? 'Ready to record' : provider === 'sherpa' ? 'Model required' : 'Not configured');
    } catch {
      if (request !== meeting.statusRequest || provider !== meeting.provider) return;
      if (provider === 'sherpa') meeting.modelInstalled = false;
      meeting.transcriptionConfigured = false;
      meeting.configMessage = provider === 'sherpa'
        ? `Local English model status could not be checked. Retry the check or choose ${isGeminiProvider() ? 'Gemini Live' : 'OpenAI Realtime'}.`
        : provider === 'gemini'
          ? 'Gemini API-key authentication status could not be checked. Configure a Gemini API key before starting.'
          : 'OpenAI API-key authentication status could not be checked. Configure it before starting; Pi Codex OAuth alone is not sufficient.';
      setMeetingStatus('Unavailable');
    } finally {
      if (request === meeting.statusRequest && provider === meeting.provider) {
        meeting.statusChecking = false;
        renderMeetingControls();
      }
    }
  }

  async function saveMeetingTranscriptionProvider() {
    const meeting = state.meeting;
    const requested = $('meeting-transcription-provider').value;
    if (!availableMeetingProviders().includes(requested) || requested === meeting.provider) return;
    if (['starting', 'recording', 'stopping', 'summarizing'].includes(meeting.phase) || meeting.modelDownloading) {
      $('meeting-transcription-provider').value = meeting.provider;
      return;
    }
    const previous = meeting.provider;
    const previousConfigured = meeting.transcriptionConfigured;
    const previousMessage = meeting.configMessage;
    meeting.provider = requested;
    meeting.statusChecking = true;
    meeting.transcriptionConfigured = false;
    meeting.configMessage = 'Checking transcription readiness…';
    updateMeetingDisclosure();
    clearMeetingError();
    renderMeetingControls();
    try {
      const updated = await api.saveSettings({ meetingTranscriptionProvider: requested });
      state.settings = { ...state.settings, ...updated };
      meeting.provider = resolveMeetingTranscriptionProvider(state.settings);
      renderMeetingProviderOptions();
      updateMeetingDisclosure();
      await loadMeetingStatus();
    } catch (error) {
      meeting.provider = previous;
      meeting.transcriptionConfigured = previousConfigured;
      meeting.statusChecking = false;
      meeting.configMessage = previousMessage;
      $('meeting-transcription-provider').value = previous;
      updateMeetingDisclosure();
      setMeetingError(error);
      renderMeetingControls();
    }
  }

  async function downloadMeetingModel() {
    const meeting = state.meeting;
    if (meeting.provider !== 'sherpa' || meeting.modelInstalled || meeting.modelDownloading || meeting.statusChecking) return;
    meeting.modelDownloading = true;
    meeting.modelDownloadPercent = 0;
    meeting.modelDownloadStatus = 'Preparing the local English model download…';
    clearMeetingError();
    renderMeetingControls();
    try {
      const result = await api.downloadSherpaModel();
      meeting.modelInstalled = result?.installed === true;
      meeting.transcriptionConfigured = meeting.modelInstalled;
      meeting.configMessage = meeting.modelInstalled ? '' : 'The local English model was not verified. Retry the download.';
      meeting.modelDownloadStatus = meeting.modelInstalled ? 'Local English model downloaded and verified.' : '';
      setMeetingStatus(meeting.modelInstalled ? 'Ready to record' : 'Model required');
    } catch (error) {
      meeting.modelInstalled = false;
      meeting.transcriptionConfigured = false;
      meeting.configMessage = `Local model download failed. Retry or choose ${isGeminiProvider() ? 'Gemini Live' : 'OpenAI Realtime'}.`;
      meeting.modelDownloadStatus = 'Download failed; you can retry.';
      setMeetingError(error);
    } finally {
      meeting.modelDownloading = false;
      renderMeetingControls();
    }
  }

  function reportMeetingCaptureDiagnostic(diagnostic) {
    try {
      const result = api.reportMeetingCaptureDiagnostic?.(diagnostic);
      if (result && typeof result.catch === 'function') void result.catch(() => {});
    } catch {}
  }

  function reportMeetingCaptureFailure(source, error) {
    try {
      const errorName = typeof error?.name === 'string' ? error.name.slice(0, 64) : 'Error';
      const message = typeof error?.message === 'string' ? error.message : 'Capture request failed';
      reportMeetingCaptureDiagnostic({
        stage: 'request-failed',
        source,
        errorName,
        errorMessage: message.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 240)
      });
    } catch {}
  }

  function diagnosticSource(source) {
    return source === 'system-audio' || source === 'microphone' ? source : 'invalid';
  }

  function requestMeetingStream(source) {
    if (source === 'microphone') return navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    return navigator.mediaDevices.getDisplayMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false
      },
      video: true
    });
  }

  function stopMeetingStream(stream) {
    for (const track of stream?.getTracks?.() || []) {
      try { track.stop(); } catch {}
    }
  }

  async function cancelMeetingId(meetingId) {
    if (!meetingId) return;
    try { await api.cancelMeeting({ meetingId }); } catch {}
  }

  async function releaseMeetingCapture(attempt) {
    attempt.captureReady = false;
    setMeetingAudioLevel(0);
    const stream = attempt.stream;
    const context = attempt.context;
    const sourceNode = attempt.sourceNode;
    const processorNode = attempt.processorNode;
    const muteNode = attempt.muteNode;
    const endedHandler = attempt.trackEndedHandler;
    attempt.stream = null;
    attempt.context = null;
    attempt.sourceNode = null;
    attempt.processorNode = null;
    attempt.muteNode = null;
    attempt.trackEndedHandler = null;
    if (stream) {
      for (const track of stream.getTracks()) {
        if (endedHandler) track.removeEventListener('ended', endedHandler);
        try { track.stop(); } catch {}
      }
    }
    if (processorNode) {
      processorNode.onaudioprocess = null;
      try { processorNode.disconnect(); } catch {}
    }
    try { sourceNode?.disconnect(); } catch {}
    try { muteNode?.disconnect(); } catch {}
    if (context && context.state !== 'closed') {
      try { await context.close(); } catch {}
    }
  }

  function meetingPcmValue(sample) {
    const clipped = Math.max(-1, Math.min(1, Number.isFinite(sample) ? sample : 0));
    return clipped < 0 ? Math.round(clipped * 32768) : Math.round(clipped * 32767);
  }

  function resampleMeetingAudio(inputBuffer, attempt) {
    const length = inputBuffer.length;
    const channelCount = inputBuffer.numberOfChannels;
    if (!length || !channelCount) return null;
    const channels = [];
    for (let index = 0; index < channelCount; index += 1) channels.push(inputBuffer.getChannelData(index));
    const monoAt = (frame) => {
      let total = 0;
      for (const channel of channels) total += channel[frame];
      return total / channels.length;
    };
    const step = attempt.sampleRate / meetingSampleRate;
    const output = new Uint8Array((Math.ceil(length / step) + 2) * 2);
    const view = new DataView(output.buffer);
    let position = attempt.resamplePosition;
    let sampleCount = 0;
    while (position < length) {
      const base = Math.floor(position);
      if (base + 1 >= length) break;
      const fraction = position - base;
      const left = base < 0 ? attempt.previousMono : monoAt(base);
      const right = base < 0 ? monoAt(0) : monoAt(base + 1);
      if (left === null || left === undefined) {
        position += step;
        continue;
      }
      view.setInt16(sampleCount * 2, meetingPcmValue(left + (right - left) * fraction), true);
      sampleCount += 1;
      position += step;
    }
    attempt.resamplePosition = position - length;
    attempt.previousMono = monoAt(length - 1);
    return sampleCount ? output.subarray(0, sampleCount * 2) : null;
  }

  function sendMeetingAudio(attempt, pcm) {
    if (!pcm?.byteLength || attempt.cancelled || !attempt.meetingId) return;
    attempt.outputSamples += pcm.byteLength / 2;
    const meeting = state.meeting;
    if (meeting.attempt === attempt) {
      meeting.durationMs = Math.floor(attempt.outputSamples * 1000 / meetingSampleRate);
      updateMeetingDuration();
    }
    let pending;
    try {
      pending = Promise.resolve(api.appendMeetingAudio({ meetingId: attempt.meetingId, pcm }));
    } catch (error) {
      attempt.audioError = error;
      if (meeting.attempt === attempt && meeting.phase === 'recording') void failMeeting(error, attempt, { cancel: true });
      return;
    }
    attempt.pendingAppends.add(pending);
    pending.catch((error) => {
      attempt.audioError = error;
      if (meeting.attempt === attempt && meeting.phase === 'recording') void failMeeting(error, attempt, { cancel: true });
    }).finally(() => attempt.pendingAppends.delete(pending));
  }

  function flushMeetingResampler(attempt) {
    const step = attempt.sampleRate / meetingSampleRate;
    if (attempt.previousMono === null || attempt.resamplePosition >= 0 || attempt.cancelled) return;
    const output = new Uint8Array((Math.ceil(1 / step) + 1) * 2);
    const view = new DataView(output.buffer);
    let position = attempt.resamplePosition;
    let sampleCount = 0;
    while (position < 0) {
      view.setInt16(sampleCount * 2, meetingPcmValue(attempt.previousMono), true);
      sampleCount += 1;
      position += step;
    }
    attempt.resamplePosition = position;
    sendMeetingAudio(attempt, output.subarray(0, sampleCount * 2));
  }

  function createMeetingAudioPipeline(attempt) {
    const stream = attempt.stream;
    for (const track of stream.getVideoTracks()) {
      track.stop();
      stream.removeTrack(track);
    }
    const audioTracks = stream.getAudioTracks();
    if (!audioTracks.length) throw new Error('The selected source did not provide audio. Choose a source with audio and try again.');
    const context = attempt.context;
    if (!context) throw attempt.contextError || new Error('Audio capture is not available in this app.');
    attempt.sampleRate = context.sampleRate;
    attempt.resamplePosition = 0;
    attempt.previousMono = null;
    attempt.outputSamples = 0;
    attempt.sourceNode = context.createMediaStreamSource(stream);
    attempt.processorNode = context.createScriptProcessor(4096, 2, 1);
    attempt.muteNode = context.createGain();
    attempt.muteNode.gain.value = 0;
    attempt.trackEndedHandler = () => {
      attempt.sourceEnded = true;
      if (state.meeting.attempt === attempt && !attempt.cancelled) {
        void failMeeting(new Error('The selected audio source ended.'), attempt, { cancel: true });
      }
    };
    for (const track of audioTracks) {
      if (track.readyState === 'ended') throw new Error('The selected audio source ended before recording began.');
      track.addEventListener('ended', attempt.trackEndedHandler);
    }
    attempt.processorNode.onaudioprocess = (event) => {
      if (!attempt.captureReady || attempt.cancelled || state.meeting.attempt !== attempt || state.meeting.phase !== 'recording') return;
      try {
        const channel = event.inputBuffer.numberOfChannels ? event.inputBuffer.getChannelData(0) : null;
        if (channel?.length) {
          let sumSquares = 0;
          for (let index = 0; index < channel.length; index += 8) {
            const sample = channel[index];
            sumSquares += sample * sample;
          }
          const rms = Math.sqrt(sumSquares / Math.max(1, Math.ceil(channel.length / 8)));
          setMeetingAudioLevel(Math.min(100, rms * 350));
        }
        const pcm = resampleMeetingAudio(event.inputBuffer, attempt);
        if (pcm) sendMeetingAudio(attempt, pcm);
      } catch (error) {
        void failMeeting(error, attempt, { cancel: true });
      }
    };
    attempt.sourceNode.connect(attempt.processorNode);
    attempt.processorNode.connect(attempt.muteNode);
    attempt.muteNode.connect(context.destination);
  }

  async function failMeeting(error, attempt, options = {}) {
    if (attempt.failTask) return attempt.failTask;
    attempt.failTask = (async () => {
      attempt.cancelled = true;
      attempt.captureReady = false;
      const meeting = state.meeting;
      if (meeting.attempt === attempt) {
        meeting.phase = 'failed';
        setMeetingStatus('Meeting failed');
        setMeetingError(error);
        renderMeetingControls();
      }
      await releaseMeetingCapture(attempt);
      if (attempt.streamPromise) {
        void attempt.streamPromise.then((stream) => {
          if (attempt.stream !== stream) stopMeetingStream(stream);
        }, () => {});
      }
      if (options.cancel !== false) {
        if (attempt.meetingId) await cancelMeetingId(attempt.meetingId);
        else if (attempt.startPromise) {
          void attempt.startPromise.then((session) => cancelMeetingId(session?.meetingId), () => {});
        }
      }
      if (meeting.attempt === attempt) renderMeetingControls();
    })();
    return attempt.failTask;
  }

  async function prepareMeeting(attempt) {
    const meeting = state.meeting;
    try {
      const [session, stream] = await Promise.all([attempt.startPromise, attempt.streamPromise]);
      if (meeting.attempt !== attempt || attempt.cancelled) {
        stopMeetingStream(stream);
        if (!attempt.cancelled) await cancelMeetingId(session?.meetingId);
        return;
      }
      if (!session?.meetingId) throw new Error('Meeting capture could not be started.');
      attempt.meetingId = session.meetingId;
      meeting.meetingId = session.meetingId;
      attempt.stream = stream;
      const resumeError = await attempt.contextResume;
      if (attempt.contextError || resumeError) throw attempt.contextError || resumeError;
      if (!attempt.context) throw new Error('Audio capture is not available in this app.');
      if (attempt.context.state !== 'running') {
        await attempt.context.resume();
        if (attempt.context.state !== 'running') throw new Error('Audio processing could not be started.');
      }
      createMeetingAudioPipeline(attempt);
      if (attempt.sourceEnded) throw new Error('The selected audio source ended before recording began.');
      await api.beginMeetingCapture({ meetingId: attempt.meetingId });
      if (meeting.attempt !== attempt || attempt.cancelled) return;
      attempt.captureReady = true;
      meeting.phase = 'recording';
      setMeetingStatus(`Recording · ${attempt.source === 'system-audio' ? 'System Audio' : 'Microphone'} · ${meetingProviderLabel(meeting.provider)}`);
      renderMeetingControls();
    } catch (error) {
      void failMeeting(error, attempt, { cancel: true });
    }
  }

  function startMeetingFromClick() {
    const meeting = state.meeting;
    const selectedSource = $('meeting-source').value;
    const source = diagnosticSource(selectedSource);
    reportMeetingCaptureDiagnostic({ stage: 'start-click', source });
    if (meeting.transcriptionConfigured !== true) {
      reportMeetingCaptureDiagnostic({ stage: 'blocked', source, reason: 'transcription-unconfigured' });
      return;
    }
    if (['starting', 'recording', 'stopping', 'summarizing'].includes(meeting.phase)) {
      reportMeetingCaptureDiagnostic({ stage: 'blocked', source, reason: 'meeting-active' });
      return;
    }
    if (source === 'invalid') {
      reportMeetingCaptureDiagnostic({ stage: 'blocked', source, reason: 'invalid-source' });
      return;
    }

    reportMeetingCaptureDiagnostic({ stage: 'request-start', source });
    let streamPromise;
    try { streamPromise = requestMeetingStream(selectedSource); } catch (error) { streamPromise = Promise.reject(error); }
    streamPromise = Promise.resolve(streamPromise).catch((error) => {
      reportMeetingCaptureFailure(source, error);
      throw error;
    });
    let audioContext = null;
    let contextError = null;
    let contextResume = Promise.resolve(null);
    try {
      const AudioContextConstructor = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextConstructor) throw new Error('Audio capture is not available in this app.');
      audioContext = new AudioContextConstructor();
      contextResume = audioContext.resume().then(() => null, (error) => error);
    } catch (error) {
      contextError = error;
    }
    let startPromise;
    try { startPromise = api.startMeeting({ source }); } catch (error) { startPromise = Promise.reject(error); }

    resetMeetingView();
    const attempt = {
      source,
      stream: null,
      streamPromise: Promise.resolve(streamPromise),
      startPromise: Promise.resolve(startPromise),
      meetingId: null,
      context: audioContext,
      contextResume,
      contextError,
      sourceNode: null,
      processorNode: null,
      muteNode: null,
      trackEndedHandler: null,
      captureReady: false,
      cancelled: false,
      sourceEnded: false,
      sampleRate: 0,
      resamplePosition: 0,
      previousMono: null,
      outputSamples: 0,
      pendingAppends: new Set(),
      audioError: null,
      stopRequested: false,
      failTask: null
    };
    meeting.attempt = attempt;
    void attempt.startPromise.then((session) => {
      if (meeting.attempt !== attempt || attempt.cancelled || !session?.meetingId) return;
      attempt.meetingId = session.meetingId;
      meeting.meetingId = session.meetingId;
    }, () => {});
    meeting.source = source;
    meeting.phase = 'starting';
    setMeetingStatus('Requesting audio permission…');
    renderMeetingControls();
    void prepareMeeting(attempt);
  }

  function applySegmentTranslation(item, translationText) {
    if (!item || !translationText) return;
    const container = item.querySelector?.('.transcript-translation');
    const enText = item.querySelector?.('.transcript-en-text');
    if (container && enText) {
      enText.textContent = translationText;
      container.hidden = false;
      item.dataset.translated = 'true';
    }
  }

  function renderMeetingTranslation(event) {
    if (event?.segmentId === undefined || event?.segmentId === null) return;
    const segmentId = String(event.segmentId);
    const translated = typeof event.text === 'string' ? event.text.trim() : '';
    if (!translated) return;
    state.meeting.translations.set(segmentId, translated);
    const item = state.meeting.segments.get(segmentId);
    if (item) applySegmentTranslation(item, translated);
  }

  function renderMeetingTranscript(event) {
    if (event.segmentId === undefined || event.segmentId === null) return;
    const meeting = state.meeting;
    const segmentId = String(event.segmentId);
    let item = meeting.segments.get(segmentId);
    if (!item) {
      const transcript = $('meeting-transcript');
      transcript.querySelector('.meeting-empty')?.remove();
      item = document.createElement('li');
      const timestamp = document.createElement('time');
      timestamp.className = 'transcript-timestamp';
      const content = document.createElement('div');
      content.className = 'transcript-content';
      const text = document.createElement('span');
      text.className = 'transcript-text';
      const translation = document.createElement('div');
      translation.className = 'transcript-translation';
      translation.hidden = true;
      const enBadge = document.createElement('span');
      enBadge.className = 'transcript-en-badge';
      enBadge.textContent = 'EN';
      const enText = document.createElement('span');
      enText.className = 'transcript-en-text';
      translation.append(enBadge, enText);
      content.append(text, translation);
      item.append(timestamp, content);
      meeting.segments.set(segmentId, item);
      transcript.append(item);
    }
    const timestampMs = Number(event.timestampMs);
    const timestamp = item.querySelector('.transcript-timestamp');
    timestamp.textContent = formatMeetingTimestamp(Number.isFinite(timestampMs) ? timestampMs : 0);
    timestamp.setAttribute('aria-label', `${timestamp.textContent} into the meeting`);
    item.dataset.timestampMs = String(Number.isFinite(timestampMs) ? timestampMs : 0);
    item.dataset.final = String(event.final === true);
    item.querySelector('.transcript-text').textContent = typeof event.text === 'string' ? event.text : '';
    const knownTranslation = (typeof event.translationEn === 'string' && event.translationEn.trim())
      || meeting.translations.get(segmentId)
      || '';
    if (knownTranslation) {
      meeting.translations.set(segmentId, knownTranslation);
      applySegmentTranslation(item, knownTranslation);
    }
    const transcript = $('meeting-transcript');
    if (transcript && typeof transcript.scrollHeight === 'number') {
      transcript.scrollTop = transcript.scrollHeight;
    }
  }

  function summaryItemText(value) {
    if (typeof value === 'string' || typeof value === 'number') return String(value);
    if (!value || typeof value !== 'object') return '';
    const text = value.text ?? value.task ?? value.action ?? value.description ?? value.title ?? value.question ?? value.decision;
    if (typeof text !== 'string' && typeof text !== 'number') return '';
    const owner = typeof value.owner === 'string' ? ` — ${value.owner}` : '';
    return `${text}${owner}`;
  }

  function appendMeetingSummaryField(content, label, value) {
    const values = Array.isArray(value) ? value : [value];
    const items = values.map(summaryItemText).filter(Boolean);
    if (!items.length) return false;
    const section = document.createElement('section');
    const heading = document.createElement('h4');
    heading.textContent = label;
    section.append(heading);
    if (Array.isArray(value)) {
      const list = document.createElement('ul');
      list.className = 'meeting-summary-list';
      for (const text of items) {
        const item = document.createElement('li');
        item.textContent = text;
        list.append(item);
      }
      section.append(list);
    } else {
      const paragraph = document.createElement('p');
      paragraph.textContent = items[0];
      section.append(paragraph);
    }
    content.append(section);
    return true;
  }

  function renderMeetingSummary(result) {
    const content = $('meeting-summary-content');
    content.replaceChildren();
    const summary = result?.summary;
    if (typeof summary === 'string') {
      appendMeetingSummaryField(content, 'Summary', summary);
      return;
    }
    if (!summary || typeof summary !== 'object') {
      const empty = document.createElement('p');
      empty.textContent = state.meeting.summaryFailed
        ? 'The transcript was finalized, but a summary could not be generated. You can still export the transcript.'
        : 'No structured summary was returned.';
      content.append(empty);
      return;
    }
    let rendered = false;
    const fields = [
      ['Summary', ['overview', 'summary']],
      ['Key points', ['keyPoints', 'key_points']],
      ['Decisions', ['decisions']],
      ['Action items', ['actionItems', 'action_items']]
    ];
    for (const [label, keys] of fields) {
      const key = keys.find((candidate) => summary[candidate] !== undefined && summary[candidate] !== null);
      if (key) rendered = appendMeetingSummaryField(content, label, summary[key]) || rendered;
    }
    if (!rendered) {
      const empty = document.createElement('p');
      empty.textContent = state.meeting.summaryFailed
        ? 'The transcript was finalized, but a summary could not be generated. You can still export the transcript.'
        : 'No structured summary was returned.';
      content.append(empty);
    }
  }

  function completeMeeting(result, attempt) {
    const meeting = state.meeting;
    if (meeting.attempt !== attempt || meeting.phase === 'failed') return;
    meeting.result = result || meeting.result;
    meeting.exportAvailable = true;
    meeting.summaryFailed = false;
    if (Number.isFinite(Number(meeting.result?.durationMs))) {
      meeting.durationMs = Math.max(meeting.durationMs, Number(meeting.result.durationMs));
      updateMeetingDuration();
    }
    if (!meeting.segments.size && Array.isArray(meeting.result?.transcript)) {
      for (const segment of meeting.result.transcript) renderMeetingTranscript({ ...segment, final: true });
    }
    if (Array.isArray(meeting.result?.glossary) && meeting.result.glossary.length && !meeting.glossary.length) {
      meeting.glossary = meeting.result.glossary.map((entry) => ({ ...entry }));
      renderRollingGlossary();
    }
    if (meeting.result?.rollingSummary && !meeting.rollingSummary?.updatedAt) {
      meeting.rollingSummary = {
        keyPoints: Array.isArray(meeting.result.rollingSummary.keyPoints) ? [...meeting.result.rollingSummary.keyPoints] : [],
        decisions: Array.isArray(meeting.result.rollingSummary.decisions) ? [...meeting.result.rollingSummary.decisions] : [],
        updatedAt: meeting.result.rollingSummary.updatedAt || Date.now()
      };
      renderRollingSummary();
    }
    renderMeetingSummary(meeting.result);
    meeting.view = 'summary';
    meeting.phase = 'completed';
    setMeetingStatus('Summary ready');
    renderMeetingControls();
  }

  function handleMeetingEvent(event) {
    const meeting = state.meeting;
    if (event?.type === 'model-download-progress') {
      if (meeting.provider !== 'sherpa') return;
      const totalBytes = Math.max(1, Number(event.totalBytes) || 1);
      const receivedBytes = Math.max(0, Number(event.receivedBytes) || 0);
      meeting.modelDownloading = true;
      meeting.modelDownloadPercent = Math.min(100, Math.floor(receivedBytes * 100 / totalBytes));
      meeting.modelDownloadStatus = `Downloading local English model… ${meeting.modelDownloadPercent}% (${(receivedBytes / 1e6).toFixed(1)} / ${(totalBytes / 1e6).toFixed(1)} MB)`;
      renderMeetingControls();
      return;
    }
    if (!event || !meeting.meetingId || event.meetingId !== meeting.meetingId) return;
    if (event.type === 'recording') {
      if (meeting.phase === 'recording') {
        setMeetingStatus(`Recording · ${meeting.source === 'system-audio' ? 'System Audio' : 'Microphone'} · ${meetingProviderLabel(meeting.provider)}`);
      }
    } else if (event.type === 'transcript') {
      renderMeetingTranscript(event);
    } else if (event.type === 'translation') {
      renderMeetingTranslation(event);
      if (meeting.assist && event.segmentId && meeting.assist.segmentId === event.segmentId) {
        renderLiveAssist();
      }
    } else if (event.type === 'assist-started') {
      meeting.assist = {
        assistId: event.assistId || '',
        segmentId: event.segmentId || '',
        question: event.question || '',
        category: event.category || 'technical',
        confidence: event.confidence,
        streamText: '',
        talkingPoints: [],
        talkingPointTranslations: [],
        streaming: true,
        dismissed: false
      };
      renderLiveAssist();
    } else if (event.type === 'assist-delta') {
      if (meeting.assist && (!event.assistId || meeting.assist.assistId === event.assistId)) {
        meeting.assist.streamText += event.delta || '';
        renderLiveAssist();
      }
    } else if (event.type === 'assist-completed') {
      if (!meeting.assist || !event.assistId || meeting.assist.assistId === event.assistId) {
        const wasDismissed = Boolean(meeting.assist?.assistId === event.assistId && meeting.assist?.dismissed);
        meeting.assist = {
          assistId: event.assistId || meeting.assist?.assistId || '',
          segmentId: event.segmentId || meeting.assist?.segmentId || '',
          question: event.question || meeting.assist?.question || '',
          category: event.category || meeting.assist?.category || 'technical',
          confidence: event.confidence ?? meeting.assist?.confidence,
          streamText: event.text || meeting.assist?.streamText || '',
          talkingPoints: Array.isArray(event.talkingPoints) ? [...event.talkingPoints] : [],
          talkingPointTranslations: Array.isArray(event.talkingPointTranslations) ? [...event.talkingPointTranslations] : [],
          streaming: false,
          dismissed: wasDismissed
        };
        renderLiveAssist();
      }
    } else if (event.type === 'assist-failed') {
      if (!meeting.assist || !event.assistId || meeting.assist.assistId === event.assistId) {
        const wasDismissed = Boolean(meeting.assist?.assistId === event.assistId && meeting.assist?.dismissed);
        meeting.assist = {
          assistId: event.assistId || meeting.assist?.assistId || '',
          question: event.question || meeting.assist?.question || '',
          category: event.category || meeting.assist?.category || 'technical',
          confidence: event.confidence ?? meeting.assist?.confidence,
          streamText: event.message || 'Could not generate talking points.',
          talkingPoints: [],
          streaming: false,
          dismissed: wasDismissed
        };
        renderLiveAssist();
      }
    } else if (event.type === 'rolling-summary') {
      meeting.rollingSummary = {
        keyPoints: Array.isArray(event.keyPoints) ? [...event.keyPoints] : [],
        decisions: Array.isArray(event.decisions) ? [...event.decisions] : [],
        updatedAt: Number.isFinite(Number(event.updatedAt)) ? Number(event.updatedAt) : Date.now()
      };
      renderRollingSummary();
    } else if (event.type === 'rolling-glossary') {
      meeting.glossary = Array.isArray(event.entries) ? event.entries.map((entry) => ({ ...entry })) : [];
      renderRollingGlossary();
    } else if (event.type === 'progress') {
      const durationMs = Number(event.durationMs);
      if (Number.isFinite(durationMs)) {
        meeting.durationMs = Math.max(meeting.durationMs, durationMs);
        updateMeetingDuration();
      }
    } else if (event.type === 'summarizing') {
      meeting.phase = 'summarizing';
      setMeetingStatus('Finalizing summary…');
      renderMeetingControls();
    } else if (event.type === 'completed') {
      completeMeeting(event.meeting, meeting.attempt);
    } else if (event.type === 'failed') {
      const attempt = meeting.attempt;
      if (!attempt) return;
      const message = event.error?.message || 'Meeting transcription failed.';
      if (attempt.stopRequested) {
        meeting.exportAvailable = event.persisted === true;
        meeting.summaryFailed = meeting.exportAvailable;
        if (meeting.summaryFailed) meeting.view = 'summary';
        renderMeetingSummary(null);
        renderMeetingControls();
      }
      void failMeeting(new Error(message), attempt, { cancel: !attempt.stopRequested });
    }
  }

  async function stopMeeting() {
    const meeting = state.meeting;
    const attempt = meeting.attempt;
    if (!attempt?.meetingId || meeting.phase !== 'recording') return;
    meeting.phase = 'stopping';
    setMeetingStatus('Stopping capture…');
    renderMeetingControls();
    await releaseMeetingCapture(attempt);
    flushMeetingResampler(attempt);
    await Promise.allSettled([...attempt.pendingAppends]);
    if (meeting.attempt !== attempt || attempt.cancelled || meeting.phase === 'failed') return;
    if (attempt.audioError) {
      await failMeeting(attempt.audioError, attempt, { cancel: true });
      return;
    }
    attempt.stopRequested = true;
    meeting.phase = 'summarizing';
    setMeetingStatus('Finalizing summary…');
    renderMeetingControls();
    try {
      const response = await api.stopMeeting({ meetingId: attempt.meetingId });
      if (meeting.attempt !== attempt || meeting.phase === 'failed') return;
      const result = response?.meeting || meeting.result;
      if (!result) throw new Error('Meeting could not be finalized.');
      completeMeeting(result, attempt);
    } catch (error) {
      if (meeting.attempt === attempt && meeting.phase !== 'failed') {
        await failMeeting(error, attempt, { cancel: false });
      }
    }
  }

  async function exportMeeting() {
    const meeting = state.meeting;
    if (!meeting.meetingId || !meeting.exportAvailable || meeting.exporting) return;
    meeting.exporting = true;
    clearMeetingError();
    renderMeetingControls();
    try {
      const result = await api.exportMeeting({ meetingId: meeting.meetingId });
      if (result?.cancelled) setMeetingStatus('Export cancelled');
      else if (result?.saved) setMeetingStatus('Markdown exported');
      else setMeetingError('Markdown was not saved. Try exporting again.');
    } catch (error) {
      setMeetingError(error);
    } finally {
      meeting.exporting = false;
      renderMeetingControls();
    }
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
    void loadKnowledgeBase();
  }
  async function quitApplication() {
    try {
      await api.quit();
    } catch (error) {
      showRequestError(error);
    }
  }

  function modelOption(value, label) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    return option;
  }

  async function loadModelOptions(provider, selectedModel) {
    const select = $('model-select');
    const note = $('model-note');
    let catalog = null;
    try {
      catalog = await api.getModels({ provider });
    } catch {
      catalog = null;
    }
    const models = catalog?.models || [];
    const options = [modelOption('default', catalog?.resolvedDefaultModel ? `Default (${catalog.resolvedDefaultModel})` : 'Default')];
    for (const model of models) {
      options.push(modelOption(model.id, model.name === model.id ? model.id : `${model.name} (${model.id})`));
    }
    select.replaceChildren(...options);
    const listed = selectedModel === 'default' || models.some((model) => model.id === selectedModel);
    select.value = listed ? selectedModel : 'default';
    note.hidden = listed;
    note.textContent = listed
      ? ''
      : catalog?.available
        ? `Model ${selectedModel} is not available for ${provider}. Pick one of the listed models.`
        : `Available ${provider} models could not be listed. The provider default is selected.`;
  }

  const PROVIDER_API_KEY_META = {
    gemini: {
      label: 'Gemini API key',
      placeholder: 'Paste Gemini API key (AIza…)',
      note: 'Uses Google Gemini API via Pi (~/.pi/agent/auth.json or GEMINI_API_KEY / GOOGLE_API_KEY).'
    },
    openai: {
      label: 'OpenAI API key',
      placeholder: 'Paste OpenAI API key (sk-…)',
      note: 'Stored in Pi\'s local auth store (~/.pi/agent/auth.json or OPENAI_API_KEY).'
    },
    deepseek: {
      label: 'DeepSeek API key',
      placeholder: 'Paste DeepSeek API key',
      note: 'Stored in Pi\'s local auth store (~/.pi/agent/auth.json or DEEPSEEK_API_KEY).'
    }
  };

  function clearApiKeyInput() {
    const input = $('provider-api-key');
    if (input) input.value = '';
  }

  function renderAuthStatus(provider, auth) {
    $('auth-status').textContent = auth?.configured
      ? `Authentication: ${auth.source}${auth.maskedSuffix ? ` ${auth.maskedSuffix}` : ''}`
      : 'Authentication: not configured';
    const controls = $('api-key-controls');
    const meta = PROVIDER_API_KEY_META[provider];
    if (!controls) return;
    controls.hidden = !meta;
    if (!meta) return;
    if ($('provider-api-key-label')) $('provider-api-key-label').textContent = meta.label;
    if ($('provider-api-key')) $('provider-api-key').placeholder = meta.placeholder;
    if ($('api-key-note')) $('api-key-note').textContent = meta.note;
    if ($('clear-api-key')) $('clear-api-key').hidden = auth?.stored !== true;
  }

  async function loadProviderAuth(provider, fallbackAuth = null) {
    if (typeof api.getProviderAuth === 'function') {
      try {
        const result = await api.getProviderAuth({ provider });
        renderAuthStatus(provider, result?.auth || fallbackAuth);
        return;
      } catch {
        // Fall back to last known auth status if the provider query fails.
      }
    }
    renderAuthStatus(provider, fallbackAuth);
  }

  async function saveSelectedApiKey() {
    const provider = $('provider-select').value;
    const input = $('provider-api-key');
    const apiKey = input?.value?.trim() || '';
    if (!PROVIDER_API_KEY_META[provider] || !apiKey || typeof api.saveProviderApiKey !== 'function') return false;
    const result = await api.saveProviderApiKey({ provider, apiKey });
    clearApiKeyInput();
    renderAuthStatus(provider, result?.auth);
    await loadModelOptions(provider, $('model-select').value);
    if (provider === 'openai' || provider === 'gemini') void loadMeetingStatus();
    return true;
  }

  async function clearSelectedApiKey() {
    const provider = $('provider-select').value;
    if (!PROVIDER_API_KEY_META[provider] || typeof api.clearProviderApiKey !== 'function') return false;
    const result = await api.clearProviderApiKey({ provider });
    clearApiKeyInput();
    renderAuthStatus(provider, result?.auth);
    await loadModelOptions(provider, $('model-select').value);
    if (provider === 'openai' || provider === 'gemini') void loadMeetingStatus();
    return true;
  }

  async function loadSettings() {
    const settings = await api.getSettings();
    state.settings = settings;
    state.meeting.provider = resolveMeetingTranscriptionProvider(settings);
    state.meeting.decisionMode = settings.meetingDecisionMode === 'llm' ? 'llm' : 'decision';
    if (typeof settings.meetingLiveTranslation === 'boolean') state.meeting.liveTranslation = settings.meetingLiveTranslation;
    if (typeof settings.meetingLiveAssist === 'boolean') state.meeting.liveAssist = settings.meetingLiveAssist;
    if (typeof settings.meetingRollingNotes === 'boolean') state.meeting.rollingNotes = settings.meetingRollingNotes;
    renderMeetingProviderOptions();
    updateMeetingDisclosure();
    renderMeetingControls();
    $('provider-select').value = settings.provider;
    clearApiKeyInput();
    renderAuthStatus(settings.provider, settings.auth);
    await loadModelOptions(settings.provider, settings.model);
    if ($('reasoning-select')) $('reasoning-select').value = settings.reasoningLevel || 'default';
    $('skill-select').value = settings.skill;
    $('language-input').value = settings.language;
    $('presentation-mode').checked = settings.presentationMode;
    $('voice-confirmation').checked = settings.voiceConfirmation;
    if ($('settings-kb-general')) $('settings-kb-general').checked = settings.knowledgeBaseGeneral !== false;
    $('skill-label').textContent = settings.skill;
    $('language-label').textContent = settings.language;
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
  $('provider-select').addEventListener('change', () => {
    const provider = $('provider-select').value;
    clearApiKeyInput();
    void loadProviderAuth(provider);
    void loadModelOptions(provider, $('model-select').value);
  });
  $('save-api-key')?.addEventListener('click', async () => {
    try {
      await saveSelectedApiKey();
    } catch (error) {
      showRequestError(error);
    }
  });
  $('clear-api-key')?.addEventListener('click', async () => {
    try {
      await clearSelectedApiKey();
    } catch (error) {
      showRequestError(error);
    }
  });
  $('settings-close').addEventListener('click', () => {
    clearApiKeyInput();
    $('settings-drawer').hidden = true;
  });
  $('settings-cancel').addEventListener('click', () => {
    clearApiKeyInput();
    $('settings-drawer').hidden = true;
  });
  $('settings-exit').addEventListener('click', () => void quitApplication());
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
      if ($('provider-api-key')?.value?.trim()) {
        await saveSelectedApiKey();
      }
      const nextProvider = $('provider-select').value;
      const meetingBusy = ['starting', 'recording', 'stopping', 'summarizing'].includes(state.meeting.phase);
      const patch = {
        provider: nextProvider,
        model: $('model-select').value,
        reasoningLevel: $('reasoning-select')?.value || 'default',
        skill: $('skill-select').value,
        language: $('language-input').value,
        presentationMode: $('presentation-mode').checked,
        voiceConfirmation: $('voice-confirmation').checked
      };
      if ($('settings-kb-general')) {
        patch.knowledgeBaseGeneral = $('settings-kb-general').checked;
      }
      if (!meetingBusy) {
        if (nextProvider === 'gemini' && state.meeting.provider !== 'sherpa') {
          patch.meetingTranscriptionProvider = 'gemini';
        } else if (nextProvider !== 'gemini' && state.meeting.provider === 'gemini') {
          patch.meetingTranscriptionProvider = 'openai';
        }
      }
      state.settings = await api.saveSettings(patch);
      if (!meetingBusy) {
        const nextMeetingProvider = resolveMeetingTranscriptionProvider(state.settings);
        const providerChanged = nextMeetingProvider !== state.meeting.provider;
        state.meeting.provider = nextMeetingProvider;
        renderMeetingProviderOptions();
        updateMeetingDisclosure();
        renderMeetingControls();
        if (providerChanged) void loadMeetingStatus();
      }
      $('skill-label').textContent = state.settings.skill;
      $('language-label').textContent = state.settings.language;
      $('settings-drawer').hidden = true;
    } catch (error) {
      showRequestError(error);
    }
  });

  function kbBridgeAvailable() {
    return typeof api.getKnowledgeBase === 'function'
      && typeof api.saveKnowledgeProfile === 'function';
  }

  function setKbError(error) {
    const node = $('kb-error');
    if (!node) return;
    const raw = typeof error === 'string' ? error : error?.message || 'Knowledge Base action failed.';
    const message = raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '');
    node.textContent = message;
    node.hidden = !message;
  }

  function setKbStatus(message) {
    const node = $('kb-status');
    if (node) node.textContent = message || '';
  }

  function formatKbBytes(bytes) {
    const value = Math.max(0, Number(bytes) || 0);
    return value >= 1024 ? `${(value / 1024).toFixed(1)} KB` : `${value} B`;
  }

  function applyKbState(kbState) {
    if (!kbState || typeof kbState !== 'object') return;
    state.kb.loaded = true;
    state.kb.enabled = kbState.enabled !== false;
    state.kb.activeProfileId = kbState.activeProfileId || null;
    state.kb.profiles = Array.isArray(kbState.profiles) ? kbState.profiles : [];
    state.kb.documents = Array.isArray(kbState.documents) ? kbState.documents : [];
    if (state.kb.editingProfileId && !state.kb.profiles.some((p) => p.id === state.kb.editingProfileId)) {
      state.kb.editingProfileId = state.kb.activeProfileId;
    } else if (state.kb.editingProfileId === null && state.kb.activeProfileId) {
      state.kb.editingProfileId = state.kb.activeProfileId;
    }
    renderKnowledgeBase();
  }

  function renderKnowledgeBase() {
    const kb = state.kb;
    const activeProfile = kb.profiles.find((p) => p.id === kb.activeProfileId) || null;
    const chip = $('meeting-kb-toggle');
    if (chip) {
      const docCount = activeProfile?.documentIds?.length || 0;
      const chipActive = Boolean(kb.enabled && activeProfile);
      chip.dataset.active = String(chipActive);
      chip.setAttribute('aria-expanded', String(kb.open));
      chip.textContent = chipActive
        ? `KB: ${activeProfile.name}${docCount ? ` · ${docCount} ${docCount === 1 ? 'doc' : 'docs'}` : ''}`
        : 'KB: Off';
    }

    const settingsSummary = $('settings-kb-summary');
    if (settingsSummary) {
      if (!kb.enabled) {
        settingsSummary.textContent = 'Off';
      } else if (!activeProfile) {
        settingsSummary.textContent = 'Enabled · No active profile';
      } else {
        const docCount = activeProfile.documentIds?.length || 0;
        const docText = docCount ? ` · ${docCount} ${docCount === 1 ? 'doc' : 'docs'}` : '';
        settingsSummary.textContent = `Active: ${activeProfile.name}${docText}`;
      }
    }

    const drawer = $('kb-drawer');
    if (!drawer) return;
    drawer.hidden = !kb.open;
    if ($('kb-enabled')) $('kb-enabled').checked = kb.enabled;

    const select = $('kb-profile-select');
    if (select) {
      const options = kb.profiles.length
        ? kb.profiles.map((profile) => modelOption(profile.id, profile.name))
        : [modelOption('', 'No profiles yet')];
      select.replaceChildren(...options);
      select.value = kb.editingProfileId || '';
      select.disabled = !kb.profiles.length;
    }

    const editing = kb.profiles.find((p) => p.id === kb.editingProfileId) || null;
    if ($('kb-delete-profile')) $('kb-delete-profile').hidden = !editing;
    if ($('kb-profile-name')) $('kb-profile-name').value = editing?.name || '';
    if ($('kb-profile-role')) $('kb-profile-role').value = editing?.role || '';
    if ($('kb-profile-context')) $('kb-profile-context').value = editing?.context || '';
    if ($('kb-profile-style')) $('kb-profile-style').value = editing?.responseStyle || '';

    const docsSection = $('kb-docs-section');
    const docList = $('kb-doc-list');
    if (docsSection && docList) {
      docsSection.hidden = !editing;
      docList.replaceChildren();
      if (editing) {
        const docsById = new Map(kb.documents.map((doc) => [doc.id, doc]));
        const profileDocs = editing.documentIds.map((id) => docsById.get(id)).filter(Boolean);
        if (!profileDocs.length) {
          const empty = document.createElement('li');
          empty.className = 'capability-note';
          empty.textContent = 'No documents or notes attached to this profile yet.';
          docList.append(empty);
        } else {
          for (const doc of profileDocs) {
            const item = document.createElement('li');
            item.className = 'kb-doc-item';
            const meta = document.createElement('span');
            meta.className = 'kb-doc-meta';
            meta.textContent = doc.title;
            const size = document.createElement('span');
            size.className = 'kb-doc-size';
            size.textContent = formatKbBytes(doc.sizeBytes);
            const remove = document.createElement('button');
            remove.className = 'icon-button';
            remove.type = 'button';
            remove.textContent = 'Remove';
            remove.addEventListener('click', () => void deleteKnowledgeDoc(editing.id, doc.id));
            item.append(meta, size, remove);
            docList.append(item);
          }
        }
      }
    }
  }

  async function loadKnowledgeBase() {
    if (!kbBridgeAvailable()) return;
    try {
      const kbState = await api.getKnowledgeBase();
      applyKbState(kbState);
    } catch {
      // Knowledge Base chip stays Off if unavailable.
    }
  }

  function openKnowledgeBase() {
    state.kb.open = true;
    setKbError('');
    setKbStatus('');
    renderKnowledgeBase();
    void loadKnowledgeBase();
  }

  function closeKnowledgeBase() {
    state.kb.open = false;
    setKbError('');
    renderKnowledgeBase();
  }

  async function toggleKnowledgeEnabled() {
    if (!kbBridgeAvailable()) return;
    setKbError('');
    try {
      const next = await api.setKnowledgeEnabled({ enabled: Boolean($('kb-enabled')?.checked) });
      applyKbState(next);
    } catch (error) {
      setKbError(error);
      renderKnowledgeBase();
    }
  }

  async function selectKnowledgeProfile() {
    const profileId = $('kb-profile-select')?.value || '';
    if (!profileId || !kbBridgeAvailable()) return;
    setKbError('');
    state.kb.editingProfileId = profileId;
    try {
      const next = await api.setActiveKnowledgeProfile({ profileId });
      applyKbState(next);
    } catch (error) {
      setKbError(error);
    }
  }

  function startNewKnowledgeProfile() {
    state.kb.editingProfileId = '';
    setKbError('');
    setKbStatus('Creating a new profile…');
    renderKnowledgeBase();
    $('kb-profile-name')?.focus?.();
  }

  async function saveKnowledgeProfile(event) {
    event?.preventDefault?.();
    if (!kbBridgeAvailable()) return;
    setKbError('');
    const payload = {
      name: $('kb-profile-name')?.value || '',
      role: $('kb-profile-role')?.value || '',
      context: $('kb-profile-context')?.value || '',
      responseStyle: $('kb-profile-style')?.value || ''
    };
    if (state.kb.editingProfileId) payload.id = state.kb.editingProfileId;
    try {
      const result = await api.saveKnowledgeProfile(payload);
      state.kb.editingProfileId = result?.profileId || state.kb.editingProfileId;
      applyKbState(result?.state);
      setKbStatus('Profile saved.');
    } catch (error) {
      setKbError(error);
    }
  }

  async function deleteKnowledgeProfile() {
    const profileId = state.kb.editingProfileId;
    if (!profileId || !kbBridgeAvailable()) return;
    setKbError('');
    try {
      const next = await api.deleteKnowledgeProfile({ profileId });
      state.kb.editingProfileId = next?.activeProfileId || null;
      applyKbState(next);
      setKbStatus('Profile deleted.');
    } catch (error) {
      setKbError(error);
    }
  }

  async function importKnowledgeFile() {
    const profileId = state.kb.editingProfileId;
    if (!profileId || typeof api.importKnowledgeFile !== 'function') return;
    setKbError('');
    try {
      const result = await api.importKnowledgeFile({ profileId });
      if (result?.state) applyKbState(result.state);
      if (!result?.cancelled) setKbStatus('Document imported.');
    } catch (error) {
      setKbError(error);
    }
  }

  async function addKnowledgeNote(event) {
    event?.preventDefault?.();
    const profileId = state.kb.editingProfileId;
    if (!profileId || typeof api.addKnowledgeNote !== 'function') return;
    setKbError('');
    try {
      const result = await api.addKnowledgeNote({
        profileId,
        title: $('kb-note-title')?.value || '',
        content: $('kb-note-content')?.value || ''
      });
      if ($('kb-note-title')) $('kb-note-title').value = '';
      if ($('kb-note-content')) $('kb-note-content').value = '';
      if (result?.state) applyKbState(result.state);
      setKbStatus('Note added.');
    } catch (error) {
      setKbError(error);
    }
  }

  async function deleteKnowledgeDoc(profileId, docId) {
    if (!profileId || !docId || typeof api.deleteKnowledgeDoc !== 'function') return;
    setKbError('');
    try {
      const next = await api.deleteKnowledgeDoc({ profileId, docId });
      applyKbState(next);
      setKbStatus('Document removed.');
    } catch (error) {
      setKbError(error);
    }
  }

  // Watch Mode state & UI
  const watchState = {
    open: false,
    status: 'idle',
    analyzedCount: 0,
    sessionCap: 30,
    lastBadge: ''
  };

  function clearWatchHighlights() {
    for (const entry of state.entries) {
      if (entry.highlighted) entry.highlighted = false;
    }
  }

  function setWatchError(message) {
    const el = $('watch-error');
    if (!el) return;
    const text = message instanceof Error ? message.message : String(message || '');
    el.textContent = text;
    el.hidden = !text;
  }

  function setWatchBadge(label, kind = '') {
    const el = $('watch-badge');
    if (!el) return;
    watchState.lastBadge = label || '';
    el.textContent = label || '';
    el.dataset.kind = kind;
    el.hidden = !label;
  }

  function renderWatchControls() {
    const panel = $('watch-panel');
    const toggle = $('watch-toggle');
    if (panel) panel.hidden = !watchState.open;
    if (toggle) {
      toggle.setAttribute('aria-expanded', String(watchState.open));
      toggle.setAttribute('aria-label', watchState.open ? 'Hide Watch mode' : 'Show Watch mode');
    }
    const statusEl = $('watch-status');
    const labels = {
      idle: 'Idle',
      watching: 'Watching',
      stabilizing: 'Stabilizing…',
      checking: 'Checking…',
      analyzing: 'Analyzing…',
      paused: 'Paused'
    };
    if (statusEl) statusEl.textContent = labels[watchState.status] || watchState.status;
    const counter = $('watch-counter');
    if (counter) counter.textContent = `${watchState.analyzedCount}/${watchState.sessionCap}`;
    const active = watchState.status !== 'idle';
    const startDisplay = $('watch-start-display');
    const startArea = $('watch-start-area');
    const pauseBtn = $('watch-pause');
    const stopBtn = $('watch-stop');
    if (startDisplay) startDisplay.hidden = active;
    if (startArea) startArea.hidden = active;
    if (pauseBtn) {
      pauseBtn.hidden = !active;
      pauseBtn.textContent = watchState.status === 'paused' ? 'Resume' : 'Pause';
    }
    if (stopBtn) stopBtn.hidden = !active;
    const customInput = $('watch-custom-prompt');
    if (customInput) customInput.hidden = $('watch-preset')?.value !== 'custom';
  }

  function setWatchPanelOpen(open) {
    watchState.open = Boolean(open);
    if (watchState.open && state.meeting.open) setMeetingPanelOpen(false);
    renderWatchControls();
  }

  async function startWatchMode(mode) {
    if (typeof api.startWatch !== 'function') return;
    setWatchError('');
    setWatchBadge('');
    try {
      const next = await api.startWatch({
        mode,
        preset: $('watch-preset')?.value || 'auto',
        router: $('watch-router')?.value || 'decisions',
        customPrompt: $('watch-custom-prompt')?.value || ''
      });
      watchState.status = next?.state || 'watching';
      watchState.analyzedCount = next?.analyzedCount ?? 0;
      watchState.sessionCap = next?.sessionCap ?? 30;
      renderWatchControls();
    } catch (error) {
      if (error?.code !== 'CAPTURE_CANCELLED') setWatchError(error);
    }
  }

  async function toggleWatchPause() {
    if (typeof api.toggleWatchPause !== 'function') return;
    setWatchError('');
    try {
      const next = await api.toggleWatchPause();
      watchState.status = next?.state || watchState.status;
      renderWatchControls();
    } catch (error) {
      setWatchError(error);
    }
  }

  async function stopWatchMode() {
    if (typeof api.stopWatch !== 'function') return;
    setWatchError('');
    try {
      const next = await api.stopWatch();
      watchState.status = next?.state || 'idle';
      watchState.analyzedCount = next?.analyzedCount ?? 0;
      setWatchBadge('');
      renderWatchControls();
    } catch (error) {
      setWatchError(error);
    }
  }

  async function updateWatchOptionsFromUi() {
    renderWatchControls();
    if (typeof api.updateWatchOptions !== 'function') return;
    try {
      await api.updateWatchOptions({
        preset: $('watch-preset')?.value || 'auto',
        router: $('watch-router')?.value || 'decisions',
        customPrompt: $('watch-custom-prompt')?.value || ''
      });
    } catch (error) {
      setWatchError(error);
    }
  }

  function handleWatchEvent(event) {
    if (!event || typeof event !== 'object') return;
    if (typeof event.analyzedCount === 'number') watchState.analyzedCount = event.analyzedCount;
    if (typeof event.sessionCap === 'number') watchState.sessionCap = event.sessionCap;
    if (event.type === 'started' || event.type === 'resumed') {
      watchState.status = 'watching';
    } else if (event.type === 'paused') {
      watchState.status = 'paused';
    } else if (event.type === 'stopped') {
      watchState.status = 'idle';
      setWatchBadge('');
    } else if (event.type === 'state' && event.state) {
      watchState.status = event.state;
      if (event.lastStatus === 'skipped-typing') setWatchBadge('Typing skipped', 'muted');
    } else if (event.type === 'analysis-started') {
      watchState.status = 'analyzing';
      clearWatchHighlights();
      const label = event.mode === 'continuation'
        ? 'Continuation'
        : event.mode === 'error-hint'
          ? 'Error Hint'
          : (event.source === 'dhash' ? 'dHash' : 'New');
      const kind = event.mode === 'error-hint' ? 'warn' : 'info';
      setWatchBadge(label, kind);
      state.entries.push({
        requestId: event.requestId || '',
        source: 'watch',
        status: label,
        text: '',
        watchLabel: label,
        watchPageId: null,
        watchStreaming: true,
        highlighted: false
      });
      redrawTimeline();
    } else if (event.type === 'delta') {
      const target = state.entries.find((e) => e.source === 'watch' && e.requestId && e.requestId === event.requestId)
        || [...state.entries].reverse().find((e) => e.source === 'watch' && e.watchStreaming);
      if (target) {
        target.text += event.delta || '';
        redrawTimeline();
      }
    } else if (event.type === 'completed') {
      const target = state.entries.find((e) => e.source === 'watch' && e.requestId && e.requestId === event.requestId)
        || [...state.entries].reverse().find((e) => e.source === 'watch' && e.watchStreaming);
      if (target) {
        const label = target.watchLabel || 'Watch';
        target.watchPageId = event.pageId || target.watchPageId || null;
        target.text = event.explanation || target.text;
        target.status = target.watchPageId ? `${label} · ${target.watchPageId}` : label;
        target.watchStreaming = false;
      } else if (event.explanation) {
        const label = event.mode === 'continuation' ? 'Continuation' : event.mode === 'error-hint' ? 'Error Hint' : 'New';
        state.entries.push({
          requestId: event.requestId || '',
          source: 'watch',
          status: event.pageId ? `${label} · ${event.pageId}` : label,
          text: event.explanation,
          watchLabel: label,
          watchPageId: event.pageId || null,
          watchStreaming: false,
          highlighted: false
        });
      }
      redrawTimeline();
    } else if (event.type === 'cache-hit') {
      clearWatchHighlights();
      let existing = event.pageId ? state.entries.find((e) => e.watchPageId === event.pageId) : null;
      if (existing) {
        existing.highlighted = true;
      } else if (event.explanation) {
        existing = {
          requestId: '',
          source: 'watch',
          status: event.pageId ? `Cached · ${event.pageId}` : 'Cached',
          text: event.explanation,
          watchLabel: 'Cached',
          watchPageId: event.pageId || null,
          watchStreaming: false,
          highlighted: true
        };
        state.entries.push(existing);
      }
      setWatchBadge('Cached', 'cached');
      redrawTimeline();
      const timeline = $('timeline');
      const highlightedNode = timeline?.querySelector?.('.timeline-entry[data-highlighted="true"]');
      if (highlightedNode && typeof highlightedNode.scrollIntoView === 'function') {
        highlightedNode.scrollIntoView({ block: 'nearest' });
      }
    } else if (event.type === 'cap-reached') {
      watchState.status = 'paused';
      setWatchBadge('Cap reached', 'warn');
    } else if (event.type === 'error') {
      setWatchError(event.message || 'Watch Mode error.');
    }
    renderWatchControls();
  }

  $('watch-toggle')?.addEventListener('click', () => setWatchPanelOpen(!watchState.open));
  $('watch-hide')?.addEventListener('click', () => setWatchPanelOpen(false));
  $('watch-start-display')?.addEventListener('click', () => void startWatchMode('display'));
  $('watch-start-area')?.addEventListener('click', () => void startWatchMode('area'));
  $('watch-pause')?.addEventListener('click', () => void toggleWatchPause());
  $('watch-stop')?.addEventListener('click', () => void stopWatchMode());
  $('watch-preset')?.addEventListener('change', () => void updateWatchOptionsFromUi());
  $('watch-router')?.addEventListener('change', () => void updateWatchOptionsFromUi());
  $('watch-custom-prompt')?.addEventListener('change', () => void updateWatchOptionsFromUi());
  if (typeof api.onWatchEvent === 'function') api.onWatchEvent(handleWatchEvent);

  $('meeting-toggle').addEventListener('click', () => setMeetingPanelOpen(!state.meeting.open));
  $('meeting-kb-toggle')?.addEventListener('click', () => (state.kb.open ? closeKnowledgeBase() : openKnowledgeBase()));
  $('settings-kb-manage')?.addEventListener('click', openKnowledgeBase);
  $('kb-close')?.addEventListener('click', closeKnowledgeBase);
  $('kb-enabled')?.addEventListener('change', () => void toggleKnowledgeEnabled());
  $('kb-profile-select')?.addEventListener('change', () => void selectKnowledgeProfile());
  $('kb-new-profile')?.addEventListener('click', startNewKnowledgeProfile);
  $('kb-delete-profile')?.addEventListener('click', () => void deleteKnowledgeProfile());
  $('kb-profile-form')?.addEventListener('submit', (event) => void saveKnowledgeProfile(event));
  $('kb-import-file')?.addEventListener('click', () => void importKnowledgeFile());
  $('kb-note-form')?.addEventListener('submit', (event) => void addKnowledgeNote(event));
  $('meeting-transcription-provider').addEventListener('change', () => void saveMeetingTranscriptionProvider());
  $('meeting-model-download').addEventListener('click', () => void downloadMeetingModel());
  $('meeting-hide').addEventListener('click', () => setMeetingPanelOpen(false));
  $('meeting-start').addEventListener('click', startMeetingFromClick);
  $('meeting-stop').addEventListener('click', () => void stopMeeting());
  $('meeting-export').addEventListener('click', () => void exportMeeting());
  $('meeting-tab-summary')?.addEventListener('click', () => setMeetingView('summary'));
  $('meeting-tab-transcript')?.addEventListener('click', () => setMeetingView('transcript'));
  $('meeting-tab-notes')?.addEventListener('click', () => setMeetingView('notes'));
  $('meeting-toggle-translation')?.addEventListener('click', () => void toggleCopilotSetting('liveTranslation', 'meetingLiveTranslation'));
  $('meeting-toggle-assist')?.addEventListener('click', () => void toggleCopilotSetting('liveAssist', 'meetingLiveAssist'));
  $('meeting-toggle-rolling')?.addEventListener('click', () => void toggleCopilotSetting('rollingNotes', 'meetingRollingNotes'));
  $('meeting-decision-mode')?.addEventListener('change', () => void saveMeetingDecisionMode());
  $('meeting-assist-copy')?.addEventListener('click', () => void copyLiveAssist());
  $('meeting-assist-dismiss')?.addEventListener('click', dismissLiveAssist);
  if (typeof api.onMeetingEvent === 'function') api.onMeetingEvent(handleMeetingEvent);
  api.onEvent(handleEvent);
  api.onStateChange((change) => {
    if (change?.state === 'settings') openSettings();
    if (change?.message) setState(change.state || 'ready', change.message);
  });
  api.onShortcut((action) => {
    if (action === 'captureDisplay') void captureDisplay();
    if (action === 'captureArea') void captureArea();
    if (action === 'toggleWatch') {
      if (watchState.status === 'idle') setWatchPanelOpen(true);
      else void toggleWatchPause();
    }
    if (action === 'openSettings') openSettings();
    if (action === 'clickThroughOff') {
      state.clickThrough = false;
      $('clickthrough-toggle').textContent = 'Pass';
    }
  });
  updateMeetingDisclosure();
  renderMeetingControls();
  renderLiveAssist();
  renderRollingSummary();
  renderRollingGlossary();
  renderKnowledgeBase();
  renderWatchControls();
  void loadSettings().then(loadMeetingStatus, loadMeetingStatus);
  void loadKnowledgeBase();
})();
