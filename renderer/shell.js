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
      durationMs: 0,
      result: null,
      exportAvailable: false,
      summaryFailed: false,
      exporting: false,
      view: 'transcript'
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
    return isGeminiProvider() ? ['gemini', 'sherpa'] : ['openai', 'sherpa'];
  }

  function resolveMeetingTranscriptionProvider(settings) {
    if (settings?.meetingTranscriptionProvider === 'sherpa') return 'sherpa';
    if (settings?.provider === 'gemini') return 'gemini';
    return 'openai';
  }

  function meetingProviderLabel(provider) {
    if (provider === 'sherpa') return 'Sherpa local';
    if (provider === 'gemini') return 'Gemini Live';
    return 'OpenAI Realtime';
  }

  function renderMeetingProviderOptions() {
    const select = $('meeting-transcription-provider');
    if (!select) return;
    const options = isGeminiProvider()
      ? [modelOption('gemini', 'Gemini Live'), modelOption('sherpa', 'Sherpa · Local EN')]
      : [modelOption('openai', 'OpenAI Realtime'), modelOption('sherpa', 'Sherpa · Local EN')];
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
    } else {
      $('meeting-disclosure').textContent = 'Audio is streamed to OpenAI Realtime for transcription. The finalized transcript is sent to your configured Pi summary provider.';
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
    state.meeting.view = view === 'summary' ? 'summary' : 'transcript';
    renderMeetingControls();
  }

  function renderMeetingControls() {
    const meeting = state.meeting;
    const busy = ['starting', 'recording', 'stopping', 'summarizing'].includes(meeting.phase);
    const sherpaSelected = meeting.provider === 'sherpa';
    const hasSummary = Boolean(meeting.result || meeting.summaryFailed);
    const tabs = $('meeting-view-tabs');
    const transcriptSection = $('meeting-transcript-section');
    const showTabs = Boolean(tabs && hasSummary);
    const showingSummary = hasSummary && (!showTabs || meeting.view === 'summary');
    $('meeting-panel').hidden = !meeting.open;
    $('meeting-panel').dataset.phase = meeting.phase;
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
    if (tabs) tabs.hidden = !showTabs;
    if ($('meeting-tab-summary')) $('meeting-tab-summary').setAttribute('aria-selected', String(meeting.view === 'summary'));
    if ($('meeting-tab-transcript')) $('meeting-tab-transcript').setAttribute('aria-selected', String(meeting.view !== 'summary'));
    if (transcriptSection) transcriptSection.hidden = showTabs && meeting.view === 'summary';
    $('meeting-summary').hidden = !showingSummary;
    $('meeting-export').hidden = !meeting.exportAvailable;
    $('meeting-export').disabled = meeting.exporting;
  }

  function resetMeetingTranscript() {
    state.meeting.segments.clear();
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
    $('meeting-summary-content').replaceChildren();
    setMeetingAudioLevel(0);
    clearMeetingError();
    resetMeetingTranscript();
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
      const text = document.createElement('span');
      text.className = 'transcript-text';
      item.append(timestamp, text);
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
    renderMeetingProviderOptions();
    updateMeetingDisclosure();
    renderMeetingControls();
    $('provider-select').value = settings.provider;
    clearApiKeyInput();
    renderAuthStatus(settings.provider, settings.auth);
    await loadModelOptions(settings.provider, settings.model);
    $('skill-select').value = settings.skill;
    $('language-input').value = settings.language;
    $('presentation-mode').checked = settings.presentationMode;
    $('voice-confirmation').checked = settings.voiceConfirmation;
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
        skill: $('skill-select').value,
        language: $('language-input').value,
        presentationMode: $('presentation-mode').checked,
        voiceConfirmation: $('voice-confirmation').checked
      };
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

  $('meeting-toggle').addEventListener('click', () => setMeetingPanelOpen(!state.meeting.open));
  $('meeting-transcription-provider').addEventListener('change', () => void saveMeetingTranscriptionProvider());
  $('meeting-model-download').addEventListener('click', () => void downloadMeetingModel());
  $('meeting-hide').addEventListener('click', () => setMeetingPanelOpen(false));
  $('meeting-start').addEventListener('click', startMeetingFromClick);
  $('meeting-stop').addEventListener('click', () => void stopMeeting());
  $('meeting-export').addEventListener('click', () => void exportMeeting());
  $('meeting-tab-summary')?.addEventListener('click', () => setMeetingView('summary'));
  $('meeting-tab-transcript')?.addEventListener('click', () => setMeetingView('transcript'));
  if (typeof api.onMeetingEvent === 'function') api.onMeetingEvent(handleMeetingEvent);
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
  updateMeetingDisclosure();
  renderMeetingControls();
  void loadSettings().then(loadMeetingStatus, loadMeetingStatus);
})();
