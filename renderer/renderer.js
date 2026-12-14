/* cue renderer — UI state, mic capture, IPC, streaming render. */
(function () {
  const { icon } = window.ICONS;
  const cue = window.cue; // exposed by preload
  const $ = (s) => document.querySelector(s);
  const isWindows = cue.platform === 'win32';
  const isMac = cue.platform === 'darwin';

  // Exiting must work before settings or provider setup has completed.
  const quitButton = $('#quit-btn');
  quitButton.addEventListener('click', () => cue.quit());
  quitButton.title = isMac ? '彻底退出 Cue (⌘⇧X)' : '彻底退出 Cue (Ctrl+Shift+X)';

  // ---- paint icons -------------------------------------------------------
  $('#logo-btn').innerHTML = icon('badge-question-mark', { size: 16 });
  $('#tb-settings-btn').innerHTML = icon('settings', { size: 16 });
  $('.tb-hide .chev').innerHTML = icon('chevron-down', { size: 14 });
  $('#opacity-btn .ic').innerHTML = icon('eclipse', { size: 14 });
  $('#quit-btn').innerHTML = icon('x', { size: 14 });
  document.querySelector('.act[data-mode="assist"] .ic').innerHTML = icon('monitor', { size: 16 });
  document.querySelector('.act[data-mode="say"] .ic').innerHTML = icon('wand-sparkles', { size: 16 });
  const lcIcon = document.querySelector('.act[data-mode="leetcode"] .ic');
  if (lcIcon) lcIcon.innerHTML = icon('sparkles', { size: 16 });
  document.querySelector('.act[data-mode="recap"] .ic').innerHTML = icon('refresh-cw', { size: 16 });
  $('#smart-toggle .ic').innerHTML = icon('zap', { size: 14 });
  $('#more-btn').innerHTML = icon('more-horizontal', { size: 18 });
  $('#send-btn').innerHTML = icon('play', { size: 15 });
  const clearIC = document.querySelector('#clear-transcript-btn .ic');
  if (clearIC) clearIC.innerHTML = icon('trash-2', { size: 15 });

  function setSessionButton(active) {
    const btn = $('#stop-btn');
    const ic = btn.querySelector('.ic');
    const label = btn.querySelector('.tb-stop-label');
    btn.classList.toggle('active', active);
    if (ic) ic.innerHTML = active
      ? icon('square', { size: 14 })
      : icon('play', { size: 14, filled: false });
    if (label) label.textContent = active ? '停止监听' : '开始监听';
    const title = active ? '停止语音监听' : '开始语音监听';
    btn.title = title;
    btn.setAttribute('aria-label', title);
  }
  setSessionButton(false);

  // ---- state -------------------------------------------------------------
  let settings = null;
  let whisperOverview = null;
  let busy = false;
  let aiEl = null;       // current streaming <div class="ai-text">
  let caretEl = null;
  let responseCount = 0;
  const MAX_RESPONSES = 20;

  const messages = $('#messages');

  function esc(s) { return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

  // minimal, safe markdown: fenced code, bullets, inline code, bold, paragraphs
  function renderMarkdown(text) {
    const lines = text.split('\n');
    let html = '', inCode = false, inList = false, buf = [];
    const flushP = () => { if (buf.length) { html += '<p>' + inline(buf.join(' ')) + '</p>'; buf = []; } };
    const inline = (s) => esc(s)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    for (const raw of lines) {
      const line = raw;
      if (/^```/.test(line.trim())) {
        if (!inCode) { flushP(); if (inList) { html += '</ul>'; inList = false; } html += '<pre><code>'; inCode = true; }
        else { html += '</code></pre>'; inCode = false; }
        continue;
      }
      if (inCode) { html += esc(line) + '\n'; continue; }
      if (/^\s*[-*]\s+/.test(line)) { flushP(); if (!inList) { html += '<ul>'; inList = true; } html += '<li>' + inline(line.replace(/^\s*[-*]\s+/, '')) + '</li>'; continue; }
      if (line.trim() === '') { flushP(); if (inList) { html += '</ul>'; inList = false; } continue; }
      buf.push(line.trim());
    }
    flushP(); if (inList) html += '</ul>'; if (inCode) html += '</code></pre>';
    return html;
  }

  function clearMessages() { messages.innerHTML = ''; aiEl = null; caretEl = null; }

  function addUserBubble(text) {
    const b = document.createElement('div');
    b.className = 'user-bubble';
    b.textContent = text;
    messages.appendChild(b);
  }

  function startAi(small) {
    aiEl = document.createElement('div');
    aiEl.className = 'ai-text' + (small ? ' small' : '');
    aiEl.dataset.raw = '';
    caretEl = document.createElement('span');
    caretEl.className = 'ai-caret';
    aiEl.appendChild(caretEl);
    messages.appendChild(aiEl);
  }

  // "Thinking…" while a reasoning model thinks and no answer text has come
  // yet. Only this placeholder shows, never the reasoning itself. The first
  // answer token replaces it (appendToken), and so does the final message
  // (finalizeAi re-renders the bubble from its text).
  function showThinking() {
    if (!aiEl || aiEl.dataset.raw) return;
    if (aiEl.querySelector('.ai-thinking')) return;
    const el = document.createElement('span');
    el.className = 'ai-thinking';
    el.textContent = 'Thinking…';
    if (caretEl && caretEl.parentNode === aiEl) aiEl.insertBefore(el, caretEl);
    else aiEl.appendChild(el);
    scrollAnswerToEnd();
  }

  function clearThinking() {
    const el = aiEl && aiEl.querySelector('.ai-thinking');
    if (el) el.remove();
  }

  function appendToken(t) {
    if (!aiEl) startAi(false);
    clearThinking();
    aiEl.dataset.raw += t;
    const span = document.createElement('span');
    span.className = 'w';
    span.textContent = t;
    // Guard: caretEl must be a child of aiEl
    if (caretEl && caretEl.parentNode === aiEl) {
      aiEl.insertBefore(span, caretEl);
    } else {
      aiEl.appendChild(span);
    }
    scrollAnswerToEnd();
  }

  function finalizeAi() {
    if (!aiEl) return;
    const raw = aiEl.dataset.raw || '';
    aiEl.innerHTML = renderMarkdown(raw);
    aiEl = null; caretEl = null;
    scrollAnswerToEnd(); // the final text (or the honest message) can be taller
  }

  // ---- follow the answer ---------------------------------------------------
  // #messages is at most 50vh tall. A long answer, or the honest message that
  // takes the place of an empty one, grows past its bottom edge (0.2.11 smoke
  // test: the end stayed hidden). While an answer comes in, keep its end in
  // view, but only while the view is at the end: a scroll that leaves the
  // last FOLLOW_SLACK_PX by any means (wheel, scrollbar drag, PageUp, a
  // trackpad) stops following, and a scroll back to the end starts it again.
  // cue's own scrolls are told apart by the position they set. llm:start
  // turns following on.
  let followAnswer = false;
  let followFrame = 0;
  let ownScrollTop = -1;
  const FOLLOW_SLACK_PX = 40;
  function atAnswerEnd() {
    return messages.scrollHeight - messages.scrollTop - messages.clientHeight <= FOLLOW_SLACK_PX;
  }
  function scrollMessagesToEnd() {
    const end = Math.max(0, messages.scrollHeight - messages.clientHeight);
    ownScrollTop = end;
    messages.scrollTop = end;
    ownScrollTop = messages.scrollTop; // what the browser kept (it can round)
  }
  function scrollAnswerToEnd() {
    if (!followAnswer || followFrame) return;
    // One scroll per frame, after the DOM has the new text.
    followFrame = requestAnimationFrame(() => {
      followFrame = 0;
      if (followAnswer) scrollMessagesToEnd();
    });
  }
  messages.addEventListener('scroll', () => {
    if (Math.abs(messages.scrollTop - ownScrollTop) <= 2) return; // cue's own scroll
    ownScrollTop = -1;
    followAnswer = atAnswerEnd();
  }, { passive: true });

  let busyFailsafe = null;
  function setBusy(v) {
    busy = v;
    $('#send-btn').classList.toggle('busy', v);
    clearTimeout(busyFailsafe);
    if (v) armBusyFailsafe();
  }

  // Failsafe: main has a 25s stream watchdog that always sends llm:done/llm:error, but if a
  // terminal event is ever lost the whole UI stays frozen — self-clear after a generous window.
  // The window counts from the last sign of life (thinking or answer text), so a long answer
  // that is still streaming is never cleared under it.
  function armBusyFailsafe() {
    clearTimeout(busyFailsafe);
    busyFailsafe = setTimeout(() => { busy = false; $('#send-btn').classList.toggle('busy', false); }, 40000);
  }

  function onAnswerActivity() {
    if (busy) armBusyFailsafe();
  }

  // ---- transcript helpers ------------------------------------------------
  // NOTE: The old transcript-list element was renamed to ts-list.
  // These helpers are now deprecated but kept for compatibility.
  // The main sidebar uses appendTranscriptHistoryTurn() instead.
  let transcriptInterimEl = null;

  // FIX #1: Updated to use ts-list instead of non-existent transcript-list

  function clearTranscriptInterim() {
    if (transcriptInterimEl) {
      transcriptInterimEl.remove();
      transcriptInterimEl = null;
    }
  }

  // ---- toast helper ------------------------------------------------------
  // FIX #7: Toast queue system — ensures latest toast wins cleanly without stacking
  let toastTimer = null;
  let toastFadeTimer = null;
  function showToast(message, ms) {
    let el = document.getElementById('toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'toast';
      document.getElementById('panel-wrap').appendChild(el);
    }
    // Clear any pending timers to prevent overlap
    clearTimeout(toastTimer);
    clearTimeout(toastFadeTimer);
    // Immediately update content (no stacking)
    el.textContent = message;
    el.classList.add('show');
    toastTimer = setTimeout(() => {
      el.classList.remove('show');
    }, ms);
  }

  // ---- actions -----------------------------------------------------------
  function runMode(mode, text) {
    if (busy) return;
    setBusy(true);
    cue.ask({ mode, text: text || '' });
  }

  document.querySelectorAll('.act').forEach((btn) => {
    btn.addEventListener('click', () => runMode(btn.dataset.mode, ''));
  });

  const input = $('#input');
  const placeholder = $('#placeholder');
  const composer = $('#composer');

  // ========== SMART AUTO-FILL SYSTEM ==========
  // Track whether the current input text came from STT auto-fill (Them channel)
  let inputFromSTT = false;
  let sttFillTimer = null;
  let questionFinalizeTimer = null;
  let softClearTimer = null;
  let userSpeechStart = null;

  // Question history for undo (Ctrl+Z)
  const questionHistory = [];
  const MAX_QUESTION_HISTORY = 10;

  // ---- Question completeness detection ----
  function isLikelyCompleteQuestion(text) {
    const trimmed = (text || '').trim();
    if (!trimmed) return false;
    const hasCjk = /[\u4e00-\u9fff]/.test(trimmed);

    // Must be substantial (Chinese questions can be as short as 4-5 chars, e.g. "为什么离职？")
    if (trimmed.length < (hasCjk ? 4 : 12)) return false;

    // High confidence: ends with ASCII or full-width Chinese question mark
    if (/[?？]$/.test(trimmed)) return true;

    if (hasCjk) {
      if (/(?:怎么|如何|为什么|为何|区别|原理|讲一下|说一下|介绍一下|谈谈|聊一下|什么|哪些|吗|呢|么|是不是|有没有)/.test(trimmed) && trimmed.length >= 6) {
        return true;
      }
    }

    // High confidence: behavioral interview patterns (these are complete even without ?)
    const behavioralPatterns = [
      /tell me about a time/i,
      /give me an example/i,
      /describe a (situation|time|project|challenge)/i,
      /walk me through/i,
      /can you (tell|describe|explain|share)/i,
      /what (was|were|is|are) your/i,
      /how (did|do|would) you/i,
      /why (did|do|are|should)/i,
      /what (did|do|would) you/i,
      /tell me about yourself/i,
      /tell me about your/i,
      /what.{1,30}(biggest|greatest|most|hardest|proudest)/i,
      /have you ever/i
    ];
    if (behavioralPatterns.some(p => p.test(trimmed))) return true;

    // Medium confidence: question starters with substantial content
    const questionStarters = /^(what|how|why|when|where|who|which|tell|describe|explain|can|could|would|should|have|did|do|is|are|was|were)/i;
    if (questionStarters.test(trimmed) && trimmed.length > 25) return true;

    // Medium confidence: ends with common question endings
    if (/(about that|for us|to us|with you|for you|about it|to share|you handle|you approach|your experience|your background)\s*$/i.test(trimmed)) return true;

    return false;
  }

  // ---- Get question confidence level ----
  function getQuestionConfidence(text) {
    const trimmed = (text || '').trim();
    const hasCjk = /[\u4e00-\u9fff]/.test(trimmed);
    if (trimmed.length < (hasCjk ? 4 : 8)) return 'low';
    if (/[?？]$/.test(trimmed)) return 'high';
    if (isLikelyCompleteQuestion(trimmed)) return 'medium';
    if (trimmed.length > (hasCjk ? 12 : 20)) return 'accumulating';
    return 'low';
  }

  // ---- Update visual state based on question readiness ----
  // FIX #8: Batch class updates to avoid flicker
  function updateQuestionReadyState() {
    const text = input.value;
    const confidence = getQuestionConfidence(text);
    
    // Batch the class changes to minimize repaints
    const shouldBeReady = confidence === 'high' || confidence === 'medium';
    const shouldBeAccumulating = confidence === 'accumulating';
    
    // Only update if state actually changed
    const isReady = composer.classList.contains('stt-ready');
    const isAccumulating = composer.classList.contains('stt-accumulating');
    
    if (shouldBeReady !== isReady || shouldBeAccumulating !== isAccumulating) {
      composer.classList.remove('stt-ready', 'stt-accumulating');
      if (shouldBeReady) {
        composer.classList.add('stt-ready');
      } else if (shouldBeAccumulating) {
        composer.classList.add('stt-accumulating');
      }
    }
    
    updateSendButtonState(); // FIX #9: Keep send button in sync
  }
  
  // FIX #9: Send button visual "ready" state
  function updateSendButtonState() {
    const sendBtn = document.getElementById('send-btn');
    if (!sendBtn) return;
    
    const hasText = input.value.trim().length > 0;
    const isReady = composer.classList.contains('stt-ready');
    
    sendBtn.classList.toggle('ready', hasText && isReady);
    sendBtn.classList.toggle('has-text', hasText);
  }

  // ---- Save question to history for undo ----
  function saveToQuestionHistory(text) {
    if (!text || text.trim().length < 5) return;
    
    // Don't save duplicates
    const last = questionHistory[questionHistory.length - 1];
    if (last && last.text === text.trim()) return;
    
    questionHistory.push({
      text: text.trim(),
      timestamp: Date.now()
    });
    
    // Keep only recent history
    while (questionHistory.length > MAX_QUESTION_HISTORY) {
      questionHistory.shift();
    }
  }

  // ---- Restore last question from history (Ctrl+Z) ----
  function restoreLastQuestion() {
    const last = questionHistory.pop();
    if (last) {
      input.value = last.text;
      inputFromSTT = true;
      lastSTTValue = last.text; // FIX #8: Track restored value for edit detection
      composer.classList.add('stt-filling');
      updateQuestionReadyState();
      syncPlaceholder();
      showToast('已恢复刚才的提问', 1500);
      return true;
    }
    showToast('没有可恢复的提问', 1500);
    return false;
  }

  // ---- Auto-fill the input box with transcribed speech from interviewer ----
  function autoFillInputFromSTT(text) {
    // If user has manually typed something different, don't overwrite
    if (!inputFromSTT && input.value.trim().length > 0) return;

    // Cancel any pending soft-clear (interviewer is still talking)
    clearTimeout(softClearTimer);
    composer.classList.remove('stt-dimmed');

    const current = input.value.trim();
    const newText = current ? current + ' ' + text : text;
    input.value = newText;
    inputFromSTT = true;
    lastSTTValue = newText; // FIX #6: Track the STT value for edit detection
    syncPlaceholder();

    // Show filling state
    composer.classList.add('stt-filling');
    updateQuestionReadyState();
    updateSendButtonState(); // FIX #9: Update send button state

    // Reset the idle timer — after 2s of silence, check if question is complete
    clearTimeout(questionFinalizeTimer);
    questionFinalizeTimer = setTimeout(() => {
      if (isLikelyCompleteQuestion(input.value)) {
        composer.classList.add('stt-ready');
        updateSendButtonState(); // FIX #9: Update send button when ready
        // Subtle notification that question is ready
        showToast('按回车键立即生成回答', 2500);
      }
    }, 1800);

    // After 8s of no new words, save to history and keep stable
    clearTimeout(sttFillTimer);
    sttFillTimer = setTimeout(() => {
      saveToQuestionHistory(input.value);
      composer.classList.remove('stt-filling');
      // Keep stt-ready if applicable
      updateQuestionReadyState();
      updateSendButtonState(); // FIX #9
    }, 8000);
  }

  // ---- Soft clear: don't immediately wipe question when user speaks ----
  function softClearSTTFill() {
    // When the user speaks (You channel), don't immediately clear
    // Instead, dim the input and wait — they might just be acknowledging
    if (!inputFromSTT) return;
    
    // FIX #3: Reset userSpeechStart at the beginning before setting new timestamp
    // This ensures we always track from fresh when a new soft-clear cycle begins
    const now = Date.now();
    if (!userSpeechStart) {
      userSpeechStart = now;
    }

    // Dim the input to show it's in "pending clear" state
    composer.classList.add('stt-dimmed');
    
    // Clear the finalization timer (user is responding)
    clearTimeout(questionFinalizeTimer);

    // Re-armed on every 'you' final, so this fires ~800ms after the user stops.
    // The 2s test below is measured from the FIRST final of this cycle, so a brief
    // acknowledgement ("mm-hm") leaves the question on screen while a sustained
    // answer clears it. Firing at 2.5s instead would make that test always true.
    clearTimeout(softClearTimer);
    softClearTimer = setTimeout(() => {
      const speechDuration = userSpeechStart ? Date.now() - userSpeechStart : 0;
      if (speechDuration > 2000) {
        // User has been speaking for a while — they're answering, clear the box
        saveToQuestionHistory(input.value);
        input.value = '';
        inputFromSTT = false;
        composer.classList.remove('stt-filling', 'stt-dimmed', 'stt-ready', 'stt-accumulating');
        syncPlaceholder();
        updateSendButtonState(); // FIX #9: Update send button state
        userSpeechStart = null;
      }
    }, 800);
  }

  // ---- Hard clear (called when user explicitly clears or types) ----
  // FIX #10: Add option to show toast when clearing
  function hardClearSTTFill(showUndoHint = false) {
    const hadContent = input.value.trim().length > 0;
    saveToQuestionHistory(input.value);
    input.value = '';
    inputFromSTT = false;
    lastSTTValue = ''; // FIX #6: Clear the tracked STT value
    userSpeechStart = null;
    composer.classList.remove('stt-filling', 'stt-dimmed', 'stt-ready', 'stt-accumulating');
    clearTimeout(softClearTimer);
    clearTimeout(questionFinalizeTimer);
    clearTimeout(sttFillTimer);
    clearInputInterim(); // FIX #5: Clear interim when clearing input
    syncPlaceholder();
    updateSendButtonState(); // FIX #9
    
    // FIX #10: Show undo hint when explicitly cleared
    if (showUndoHint && hadContent) {
      const undoHint = isWindows ? '按 Ctrl+Z 撤销' : '按 ⌘Z 撤销';
      showToast(`已清空 · ${undoHint}`, 2000);
    }
  }

  // ---- Reset soft-clear state (interviewer spoke again) ----
  // FIX #16: Reset userSpeechStart properly when cancelSoftClear is called
  function cancelSoftClear() {
    userSpeechStart = null; // Reset timestamp so next soft-clear starts fresh
    clearTimeout(softClearTimer);
    composer.classList.remove('stt-dimmed');
  }

  function syncPlaceholder() {
    placeholder.classList.toggle('hidden', input.value.length > 0 || document.activeElement === input);
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 140) + 'px';
  }
  
  // FIX #6: Track last STT value to detect substantial edits vs minor corrections
  let lastSTTValue = '';
  
  input.addEventListener('input', () => {
    const currentValue = input.value;
    
    // FIX #5: Clear interim text when user starts typing
    clearInputInterim();
    
    // FIX #6: Only detach from STT mode if edit is substantial
    // Minor corrections (typo fixes, small additions) should keep STT mode
    if (inputFromSTT && lastSTTValue) {
      const lengthDiff = Math.abs(currentValue.length - lastSTTValue.length);
      const isCleared = currentValue.trim().length === 0;
      const isSubstantialChange = lengthDiff > lastSTTValue.length * 0.3 || isCleared;
      
      if (isSubstantialChange) {
        // User made a major change — detach from STT mode
        saveToQuestionHistory(lastSTTValue);
        inputFromSTT = false;
        lastSTTValue = '';
        composer.classList.remove('stt-filling', 'stt-dimmed', 'stt-ready', 'stt-accumulating');
        clearTimeout(softClearTimer);
        clearTimeout(questionFinalizeTimer);
      }
      // Minor edits: keep inputFromSTT = true, just update visual state
    } else if (!inputFromSTT) {
      // User typing from scratch — standard behavior
      composer.classList.remove('stt-filling', 'stt-dimmed', 'stt-ready', 'stt-accumulating');
    }
    
    syncPlaceholder();
    updateSendButtonState(); // FIX #9: Update send button on input change
  });
  input.addEventListener('focus', () => { composer.classList.add('focused'); placeholder.classList.add('hidden'); });
  input.addEventListener('blur', () => { composer.classList.remove('focused'); syncPlaceholder(); });
  $('#input-area').addEventListener('click', () => input.focus());

  function send() {
    const text = input.value.trim();
    if (!text) { runMode('assist', ''); return; }
    const wasFromSTT = inputFromSTT;
    
    // Save to history before clearing (in case user wants to redo)
    saveToQuestionHistory(text);
    
    input.value = '';
    inputFromSTT = false;
    lastSTTValue = ''; // FIX #6: Clear tracked STT value
    userSpeechStart = null;
    composer.classList.remove('stt-filling', 'stt-dimmed', 'stt-ready', 'stt-accumulating');
    clearTimeout(softClearTimer);
    clearTimeout(questionFinalizeTimer);
    clearTimeout(sttFillTimer);
    syncPlaceholder();
    updateSendButtonState(); // FIX #9
    
    // If text came from STT (interviewer question), use answerThis mode
    // Otherwise use ask mode (user typed their own question)
    runMode(wasFromSTT ? 'answerThis' : 'ask', text);
  }
  $('#send-btn').addEventListener('click', send);
  input.addEventListener('keydown', (e) => {
    // Ctrl+Z / Cmd+Z: restore last question if input is empty
    if ((e.metaKey || e.ctrlKey) && e.key === 'z' && !input.value.trim()) {
      e.preventDefault();
      restoreLastQuestion();
      return;
    }
    // Escape: clear the input (with undo hint)
    if (e.key === 'Escape' && input.value.trim()) {
      e.preventDefault();
      hardClearSTTFill(true); // FIX #10: Show undo hint
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey) { e.preventDefault(); send(); }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      runMode(e.shiftKey ? 'assist' : 'say', '');
    }
  });
  
  // FIX #13: Global keyboard shortcut for force-answer (Ctrl+Shift+A / Cmd+Shift+A)
  document.addEventListener('keydown', (e) => {
    // Ctrl+Shift+A / Cmd+Shift+A: Force answer current question immediately
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      if (input.value.trim()) {
        send();
      } else if (inputFromSTT || composer.classList.contains('stt-filling')) {
        // Even if question seems incomplete, force send
        send();
      } else {
        showToast('当前输入框暂无问题', 1500);
      }
    }
  });
  
  // FIX #4: Add tooltip with keyboard shortcuts to send button
  const sendBtn = document.getElementById('send-btn');
  if (sendBtn) {
    const forceKey = isWindows ? 'Ctrl+Shift+A' : '⌘⇧A';
    sendBtn.title = `发送 · 按 ${forceKey} 强制立即作答`;
  }

  // Smart toggle
  const smartBtn = $('#smart-toggle');
  smartBtn.addEventListener('click', async () => {
    settings.smart = !settings.smart;
    smartBtn.classList.toggle('on', settings.smart);
    await cue.settingsSet({ smart: settings.smart });
  });

  // Hide / collapse
  let reopenSidebarOnExpand = false;
  function toggleHide() {
    const collapsed = $('#panel-wrap').classList.toggle('collapsed');
    const btn = $('#hide-btn');
    btn.classList.toggle('collapsed', collapsed);
    const label = btn.querySelector('.tb-hide-label');
    const text = collapsed ? '展开' : '收起';
    if (label) label.textContent = text;
    btn.title = text;
    btn.setAttribute('aria-label', text);
    if (collapsed) {
      reopenSidebarOnExpand = sidebarOpen;
      if (sidebarOpen) hideSidebar();
    } else if (reopenSidebarOnExpand) {
      showSidebar();
    }
  }
  $('#hide-btn').addEventListener('click', toggleHide);
  cue.on('hide:toggle', toggleHide);
  let passthroughLocked = false;
  function applyPassthroughUI(locked, announce = true) {
    passthroughLocked = !!locked;
    const panel = $('#panel');
    const panelWrap = $('#panel-wrap');
    const sidebar = $('#transcript-sidebar');
    const ptBtn = $('#passthrough-btn');
    if (panel) panel.classList.toggle('passthrough-locked', passthroughLocked);
    if (panelWrap) panelWrap.classList.toggle('passthrough-locked', passthroughLocked);
    if (sidebar) sidebar.classList.toggle('passthrough-locked', passthroughLocked);
    if (ptBtn) {
      ptBtn.classList.toggle('active', passthroughLocked);
      const lbl = ptBtn.querySelector('.tb-pt-label');
      if (lbl) lbl.textContent = passthroughLocked ? '🖱️ 穿透:开' : '🖱️ 穿透';
    }
    if (announce) {
      showStatus(passthroughLocked
        ? '已开启答案面板鼠标穿透：可直接透过答案卡点击底层会议/题库（点顶栏「🖱️穿透:开」或按 Ctrl/Cmd+Shift+I 恢复）'
        : '已恢复答案面板鼠标点击交互');
    }
  }
  const ptToolbarBtn = $('#passthrough-btn');
  if (ptToolbarBtn) {
    ptToolbarBtn.addEventListener('click', async () => {
      if (cue.passthroughToggle) {
        await cue.passthroughToggle();
      } else {
        applyPassthroughUI(!passthroughLocked, true);
      }
    });
  }
  cue.on('passthrough:state', (st) => {
    const locked = !!(st && st.locked);
    applyPassthroughUI(locked, true);
    // Sync click-through cache with main process immediately so hovering #toolbar never deadlocks
    ignoring = null;
    if (typeof lastPointerX === 'number' && typeof lastPointerY === 'number') {
      syncClickThroughAt(lastPointerX, lastPointerY);
    } else {
      setIgnore(locked);
    }
  });
  cue.on('listening:toggle', () => {
    const stopBtn = $('#stop-btn');
    if (stopBtn) stopBtn.click();
  });

  const OPACITY_MIN = 0.2;
  function clampOpacity(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return 1;
    return Math.min(1, Math.max(OPACITY_MIN, Math.round(n * 100) / 100));
  }
  function opacityToPercent(value) { return Math.round(clampOpacity(value) * 100); }
  function persistOpacitySoon() {
    clearTimeout(persistOpacitySoon.timer);
    persistOpacitySoon.timer = setTimeout(() => {
      if (!settings) return;
      cue.settingsSet({ opacity: settings.opacity }).then((next) => { if (next) settings = next; }).catch(() => {});
    }, 400);
  }
  function applyOpacity(value, persist) {
    const opacity = clampOpacity(value);
    const percent = opacityToPercent(opacity);
    if (settings) settings.opacity = opacity;
    document.documentElement.style.setProperty('--cue-opacity', String(opacity));
    const tb = $('#tb-opacity-slider');
    const tbVal = $('#tb-opacity-value');
    const s = $('#s-opacity-slider');
    const sVal = $('#s-opacity-value');
    if (tb) tb.value = String(percent);
    if (tbVal) tbVal.textContent = percent + '%';
    if (s) s.value = String(percent);
    if (sVal) sVal.textContent = percent + '%';
    if (persist) persistOpacitySoon();
  }
  function toggleOpacityPopover(force) {
    const pop = $('#opacity-popover');
    const btn = $('#opacity-btn');
    if (!pop || !btn) return;
    const open = force != null ? force : pop.classList.contains('hidden');
    pop.classList.toggle('hidden', !open);
    btn.classList.toggle('on', open);
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    document.getElementById('app').classList.toggle('opacity-open', open);
  }
  $('#opacity-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    toggleOpacityPopover();
  });
  document.addEventListener('click', (e) => {
    const wrap = document.querySelector('.tb-opacity-wrap');
    if (wrap && !wrap.contains(e.target)) toggleOpacityPopover(false);
  });
  ['tb-opacity-slider', 's-opacity-slider'].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('input', () => applyOpacity(Number(el.value) / 100, true));
    el.addEventListener('change', () => applyOpacity(Number(el.value) / 100, true));
  });

  // Stop = start/stop listening. Kick off system-audio capture straight from the click so
  // the user-gesture is fresh for getDisplayMedia (loopback capture needs it).
  let captureToggling = false;
  $('#stop-btn').addEventListener('click', async () => {
    if (captureToggling) return;
    captureToggling = true;
    try {
      const turningOn = !$('#stop-btn').classList.contains('active');
      if (turningOn) {
        // startSystemAudio may fail (user cancels, no permission) — that's OK,
        // mic will still work and capture will toggle regardless
        try { await startSystemAudio(); } catch (_) { /* handled inside startSystemAudio */ }
      }
      const active = await cue.captureToggle();
      if (turningOn && !active) stopSystemAudio();
    } finally {
      captureToggling = false;
    }
  });

  // Transcript toggle removed — sidebar now auto-opens with listening

  // Clear transcript
  const clearTranscriptBtn = document.getElementById('clear-transcript-btn');
  if (clearTranscriptBtn) {
    clearTranscriptBtn.addEventListener('click', async () => {
      await cue.clearTranscript();
      // Also clear the floating interim bar
      if (interimEl) { interimEl.textContent = ''; interimEl.classList.remove('show'); }
      transcriptInterimEl = null;
      clearTranscriptSidebar();
      // Only a question auto-filled from the transcript goes; anything the user typed stays.
      if (inputFromSTT) hardClearSTTFill();
      showToast('已清空当前语音转写记录。', 2500);
    });
  }

  // ---- capture: mic (renderer side) — uses AudioWorklet (modern, off-main-thread) ----
  let audioCtx = null, micStream = null, micWorklet = null;
  // Generation counter: startMic() awaits getUserMedia, so a second call (or a
  // stopMic()) can land mid-flight. Each start bumps the generation and bails
  // if it is no longer current, otherwise two capture pipelines end up feeding
  // the "you" channel at once — every slice of speech arrives twice, which the
  // transcriber can't make sense of — and the orphaned one keeps the mic hot.
  let micGen = 0;
  async function startMic() {
    if (micStream) return;
    const gen = ++micGen;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
          sampleRate: 16000
        }
      });
      if (gen !== micGen || micStream) {
        // Superseded while we were waiting: another start won, or a stop came in.
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      micStream = stream;
      // getUserMedia can resolve with a stream that has no usable audio track
      // (e.g. a virtual/placeholder device, or a device that was unplugged
      // between permission grant and capture start). Fail loudly here instead
      // of silently wiring up an AudioWorklet to nothing — that produces the
      // "cue never hears me, no error shown" symptom with no diagnostic at all.
      const [track] = micStream.getAudioTracks();
      if (!track) {
        micStream.getTracks().forEach((t) => t.stop());
        micStream = null;
        showStatus('未检测到可用的麦克风音轨，请在系统声音设置中确认默认输入设备正常后重试。');
        return;
      }
      cue.log('mic stream started: track=' + (track.label || '(no label — permission may be stale)') + ' muted=' + track.muted);
      audioCtx = new AudioContext({ sampleRate: 16000 });

      // Use AudioWorklet for low-latency, off-main-thread processing
      try {
        await audioCtx.audioWorklet.addModule('audio-worklet-processor.js');
        if (gen !== micGen || !audioCtx || !micStream) return;
        const source = audioCtx.createMediaStreamSource(micStream);
        micWorklet = new AudioWorkletNode(audioCtx, 'cue-audio-processor');
        micWorklet.port.onmessage = (e) => {
          cue.micPcm(e.data);
        };
        source.connect(micWorklet);
        // Don't connect to destination — we just capture, don't play
        cue.log('mic AudioWorklet processor attached');
      } catch (workletErr) {
        if (gen !== micGen || !audioCtx || !micStream) return;
        // Fallback to ScriptProcessor if AudioWorklet fails (shouldn't happen in Electron 33+)
        cue.log('AudioWorklet failed, falling back to ScriptProcessor: ' + workletErr.message);
        const micNode = audioCtx.createMediaStreamSource(micStream);
        const micProc = audioCtx.createScriptProcessor(4096, 1, 1);
        const sink = audioCtx.createGain(); sink.gain.value = 0;
        micNode.connect(micProc); micProc.connect(sink); sink.connect(audioCtx.destination);
        micProc.onaudioprocess = (e) => {
          const f = e.inputBuffer.getChannelData(0);
          const out = new Int16Array(f.length);
          for (let i = 0; i < f.length; i++) { const s = Math.max(-1, Math.min(1, f[i])); out[i] = s < 0 ? s * 0x8000 : s * 0x7fff; }
          cue.micPcm(out.buffer);
        };
        micWorklet = { _legacy: true, proc: micProc, node: micNode, sink };
      }
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      const name = err && err.name;
      cue.log('mic error: ' + name + ' — ' + message);
      // getUserMedia's DOMException.name is the reliable signal here — the
      // .message text varies by Chromium version and isn't meant for users.
      // Distinguishing "no device" from "denied" from "in use elsewhere"
      // turns one generic dead end into three different next actions.
      if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        showStatus('未检测到麦克风设备，请接入耳机/麦克风或在系统声音设置中指定默认输入设备后重试。');
      } else if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
        showStatus(isWindows
          ? '麦克风权限被拒绝：请前往 Windows「设置 → 隐私和安全性 → 麦克风」允许本应用访问后重试。'
          : '麦克风权限被拒绝：请前往 macOS「系统设置 → 隐私与安全性 → 麦克风」勾选本应用后重试。');
      } else if (name === 'NotReadableError' || name === 'TrackStartError') {
        showStatus('麦克风启动失败：可能被其他程序独占占用，请关闭独占麦克风的软件后重试。');
      } else {
        showStatus('麦克风采集启动失败，请检查系统麦克风权限与设备连接后重试。');
      }
    }
  }
  function stopMic() {
    micGen++; // invalidate any startMic() still waiting on getUserMedia
    if (micWorklet) {
      if (micWorklet._legacy) {
        micWorklet.proc.disconnect(); micWorklet.proc.onaudioprocess = null;
        micWorklet.node.disconnect(); micWorklet.sink.disconnect();
      } else {
        micWorklet.disconnect();
      }
      micWorklet = null;
    }
    if (audioCtx) { audioCtx.close(); audioCtx = null; }
    if (micStream) { micStream.getTracks().forEach((t) => t.stop()); micStream = null; }
  }

  // ---- capture: system/meeting audio (getDisplayMedia loopback, in cue's process) ----
  let sysStream = null, sysCtx = null, sysWorklet = null, sysStarting = false, sysGen = 0;
  async function startSystemAudio() {
    // Called both from the stop-btn click (fresh user gesture for getDisplayMedia) and from the
    // capture:state handler. getDisplayMedia is async, so `if (sysStream) return` alone loses the
    // race and can open a second loopback stream that is then orphaned.
    if (sysStream || sysStarting) return;
    // macOS: asking for meeting audio means asking for a display-capture session, and
    // that session puts the OS screen-recording indicator on the menu bar for the whole
    // call. Default to staying invisible; the user opts in in Settings > Audio.
    if (isMac && !(settings && settings.meetingAudio)) {
      cue.log('system audio: meeting audio is off on macOS -- no display-capture session opened');
      showStatus('当前已关闭「系统声音内录」以保持 macOS 菜单栏零录屏指示标；如需转写面试官声音，请在「设置 › 语音与监听」中开启系统回环内录。');
      return;
    }
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
      cue.log('system audio unavailable: getDisplayMedia not supported');
      showStatus('当前系统版本不支持会议系统声音回环内录。');
      return;
    }
    sysStarting = true;
    const gen = ++sysGen;
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
      if (gen !== sysGen || sysStream) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }

      stream.getVideoTracks().forEach((t) => t.stop()); // we only want the audio
      const tracks = stream.getAudioTracks();
      if (!tracks.length) {
        cue.log('system audio: no loopback track on this platform');
        stream.getTracks().forEach((t) => t.stop());
        showStatus(cue.platform === 'win32'
          ? '未检测到系统声音回环音轨：请确认系统音频设备未开启独占模式。'
          : '未捕获到系统回环音轨（macOS 系统内录需 macOS 14.4+），麦克风与截屏答题仍可正常使用。');
        return;
      }
      sysStream = stream;
      sysCtx = new AudioContext({ sampleRate: 16000 });

      // Use AudioWorklet for system audio too
      try {
        await sysCtx.audioWorklet.addModule('audio-worklet-processor.js');
        if (gen !== sysGen || !sysCtx || !sysStream) return;
        const source = sysCtx.createMediaStreamSource(new MediaStream(tracks));
        sysWorklet = new AudioWorkletNode(sysCtx, 'cue-audio-processor');
        sysWorklet.port.onmessage = (e) => {
          cue.systemPcm(e.data);
        };
        source.connect(sysWorklet);
        cue.log('system audio: AudioWorklet capturing loopback');
      } catch (workletErr) {
        if (gen !== sysGen || !sysCtx || !sysStream) return;
        // Fallback to ScriptProcessor
        cue.log('system audio AudioWorklet failed, using ScriptProcessor: ' + workletErr.message);
        const sysNode = sysCtx.createMediaStreamSource(new MediaStream(tracks));
        const sysProc = sysCtx.createScriptProcessor(4096, 1, 1);
        const sink = sysCtx.createGain(); sink.gain.value = 0;
        sysNode.connect(sysProc); sysProc.connect(sink); sink.connect(sysCtx.destination);
        sysProc.onaudioprocess = (e) => {
          const f = e.inputBuffer.getChannelData(0);
          const out = new Int16Array(f.length);
          for (let i = 0; i < f.length; i++) { const s = Math.max(-1, Math.min(1, f[i])); out[i] = s < 0 ? s * 0x8000 : s * 0x7fff; }
          cue.systemPcm(out.buffer);
        };
        sysWorklet = { _legacy: true, proc: sysProc, node: sysNode, sink };
      }
    } catch (err) {
      if (gen !== sysGen) return;
      const message = err && err.message ? err.message : String(err);
      cue.log('system audio error: ' + message);
      showStatus('系统声音内录启动失败，请确认已授予屏幕与系统音频录制权限后重试。');
    } finally {
      sysStarting = false;
    }
  }
  function stopSystemAudio() {
    sysGen++;
    if (sysWorklet) {
      if (sysWorklet._legacy) {
        sysWorklet.proc.disconnect(); sysWorklet.proc.onaudioprocess = null;
        sysWorklet.node.disconnect(); sysWorklet.sink.disconnect();
      } else {
        sysWorklet.disconnect();
      }
      sysWorklet = null;
    }
    if (sysCtx) { sysCtx.close(); sysCtx = null; }
    if (sysStream) { sysStream.getTracks().forEach((t) => t.stop()); sysStream = null; }
  }

  // ---- STT / VAD status helpers ------------------------------------------
  // Live dot states: 'off' | 'idle' | 'speaking' | 'transcribing'
  function setLiveDotState(dotState) {
    const dot = document.getElementById('live-dot');
    if (!dot) return;
    dot.classList.remove('off', 'idle', 'speaking', 'transcribing');
    dot.classList.add(dotState);
    const labels = {
      off:          '未开启监听',
      idle:         '监听中 — 当前环境静音',
      speaking:     '检测到人声输入',
      transcribing: '正在实时转写…'
    };
    dot.title = labels[dotState] || '';
  }

  let sttState = 'disconnected';

  const STT_LABELS = {
    disconnected: '语音转写已关闭',
    connecting: '正在启动语音转写…',
    loading: '正在启动语音转写…',
    streaming: '语音转写运行中',
    batch: '语音转写运行中',
    local: '语音转写运行中',
    stopping: '正在停止语音转写…',
    error: '语音转写异常'
  };

  function setSttState(state) {
    sttState = state;
    const label = document.getElementById('stt-status');
    if (!label) return;
    label.textContent = STT_LABELS[state];
    label.className = 'stt-status stt-' + state;
  }

  function updateSttStatus({ active, streaming } = {}) {
    if (active === false) setSttState('disconnected');
    else if (active === true) setSttState(streaming ? 'connecting' : 'batch');
  }

  // ---- transcript history sidebar (hidden by default, manual toggle) ----
  let tsSidebarInterimEl = null;
  let sidebarOpen = false;
  // Track last committed row per channel — all chunks from same speaker go in one row
  const tsLastRow = { you: null, them: null };
  const tsRowTimer = { you: null, them: null };
  const TS_SENTENCE_GAP_MS = 10000; // 10s silence = new row

  const SIDEBAR_GAP = 12; // matches the 12px offset in .transcript-sidebar

  function placeSidebar(sidebar) {
    const panel = $('#panel').getBoundingClientRect();
    const needed = sidebar.offsetWidth + SIDEBAR_GAP;
    const areaLeft = screen.availLeft;
    const areaRight = screen.availLeft + screen.availWidth;
    const fitsRight = window.screenX + panel.right + needed <= areaRight;
    const fitsLeft = window.screenX + panel.left - needed >= areaLeft;
    const onLeft = !fitsRight && fitsLeft;
    if (sidebar.classList.contains('left') === onLeft) return;
    // Switch sides without animating, so the open transition starts from the new side's tucked position.
    sidebar.classList.add('ts-instant');
    sidebar.classList.toggle('left', onLeft);
    void sidebar.offsetWidth;
    sidebar.classList.remove('ts-instant');
  }

  function showSidebar() {
    const sidebar = document.getElementById('transcript-sidebar');
    const historyBtn = document.getElementById('history-btn');
    if (sidebar) {
      placeSidebar(sidebar);
      sidebar.classList.add('open');
    }
    if (historyBtn) historyBtn.classList.add('active');
    sidebarOpen = true;
  }

  function hideSidebar() {
    const sidebar = document.getElementById('transcript-sidebar');
    const historyBtn = document.getElementById('history-btn');
    if (sidebar) sidebar.classList.remove('open');
    if (historyBtn) historyBtn.classList.remove('active');
    sidebarOpen = false;
  }

  function toggleSidebar() {
    if (sidebarOpen) {
      hideSidebar();
    } else {
      showSidebar();
      // FIX #7: Scroll to bottom when opening sidebar
      const list = document.getElementById('ts-list');
      if (list) {
        requestAnimationFrame(() => {
          list.scrollTop = list.scrollHeight;
        });
      }
    }
  }

  // History button toggle
  const historyBtn = document.getElementById('history-btn');
  if (historyBtn) {
    historyBtn.querySelector('.ic').innerHTML = icon('message-square-text', { size: 14 });
    historyBtn.addEventListener('click', toggleSidebar);
  }

  // Close sidebar button
  const closeSidebarBtn = document.getElementById('close-sidebar-btn');
  if (closeSidebarBtn) {
    closeSidebarBtn.addEventListener('click', hideSidebar);
  }

  function appendTranscriptHistoryTurn(channel, text, isInterim) {
    const list = document.getElementById('ts-list');
    if (!list) return;

    // Remove placeholder on first real turn
    const ph = list.querySelector('.ts-placeholder');
    if (ph) ph.remove();

    if (isInterim) {
      // Update the single floating interim row
      if (!tsSidebarInterimEl) {
        tsSidebarInterimEl = document.createElement('div');
        tsSidebarInterimEl.className = 'ts-turn ts-' + channel + ' ts-interim-row';
        const chLabel = document.createElement('span');
        chLabel.className = 'ts-channel';
        chLabel.textContent = channel === 'them' ? 'Them' : 'You';
        const txt = document.createElement('span');
        txt.className = 'ts-text ts-interim';
        tsSidebarInterimEl.appendChild(chLabel);
        tsSidebarInterimEl.appendChild(txt);
        list.appendChild(tsSidebarInterimEl);
      }
      tsSidebarInterimEl.querySelector('.ts-text').textContent = text;
    } else {
      // Remove interim row
      if (tsSidebarInterimEl) { tsSidebarInterimEl.remove(); tsSidebarInterimEl = null; }

      const existingRow = tsLastRow[channel];
      const useExisting = existingRow && existingRow.isConnected;

      if (useExisting) {
        // Append to existing row — accumulates sentence fragments
        const txt = existingRow.querySelector('.ts-text');
        if (txt) {
          txt.textContent = txt.textContent ? txt.textContent + ' ' + text : text;
        }
      } else {
        // Start a new row — clicking any transcript row triggers targeted single-question answering
        const row = document.createElement('div');
        row.className = 'ts-turn ts-' + channel;
        row.style.cursor = 'pointer';
        row.title = '点击针对此句立即生成回答';

        const chLabel = document.createElement('span');
        chLabel.className = 'ts-channel';
        chLabel.textContent = channel === 'them' ? '对方' : '我';

        const txt = document.createElement('span');
        txt.className = 'ts-text';
        txt.textContent = text;

        row.appendChild(chLabel);
        row.appendChild(txt);
        row.addEventListener('click', () => {
          const q = (txt.textContent || '').trim();
          if (q) cue.ask({ mode: 'answerThis', text: q });
        });
        list.appendChild(row);
        // Cap sidebar DOM rows to prevent unbounded memory/layout growth in long interviews
        const MAX_TS_ROWS = 200;
        const rows = list.querySelectorAll('.ts-turn:not(.ts-interim-row)');
        if (rows.length > MAX_TS_ROWS) {
          for (let i = 0; i < rows.length - MAX_TS_ROWS; i++) rows[i].remove();
        }
        tsLastRow[channel] = row;
      }

      // Reset silence timer
      clearTimeout(tsRowTimer[channel]);
      tsRowTimer[channel] = setTimeout(() => { tsLastRow[channel] = null; }, TS_SENTENCE_GAP_MS);

      // When THIS channel speaks, reset the OTHER channel's row
      const other = channel === 'you' ? 'them' : 'you';
      clearTimeout(tsRowTimer[other]);
      tsLastRow[other] = null;

      list.scrollTop = list.scrollHeight;
    }
  }

  function clearTranscriptSidebar() {
    const list = document.getElementById('ts-list');
    if (list) list.innerHTML = '<div class="ts-placeholder">点击顶部「开始监听」后，面试官与你的发言将实时显示在这里。</div>';
    tsSidebarInterimEl = null;
    tsLastRow.you = null; tsLastRow.them = null;
    clearTimeout(tsRowTimer.you); clearTimeout(tsRowTimer.them);
  }

  // ---- events from main --------------------------------------------------
  cue.on('capture:state', ({ active, streaming, mode }) => {
    setLiveDotState(active ? 'idle' : 'off');
    setSessionButton(active);
    // FIX #4: Add .listening class to composer when capture is active
    composer.classList.toggle('listening', active);
    // startSystemAudio() is called directly from the stop-button click handler
    // so that the getDisplayMedia request has a fresh user gesture.
    // Here we only start the mic (no gesture required) and stop everything on deactivate.
    if (active) {
      startMic();
      // Don't auto-open sidebar — user can toggle it manually
    } else {
      stopMic();
      stopSystemAudio();
      // FIX #2: Clear interim element when capture stops
      if (interimEl) {
        interimEl.textContent = '';
        interimEl.classList.remove('show');
      }
      // Don't auto-close sidebar — let user keep it open if they want
    }
    if (active && mode === 'local') setSttState('local');
    else updateSttStatus({ active, streaming });
  });

  // ---- real-time transcript display (interim + final) ----
  let interimEl = null;
  function getOrCreateInterimEl() {
    if (!interimEl) {
      interimEl = document.createElement('div');
      interimEl.className = 'interim-transcript';
      // Insert into panel-main (the left column), before the action row
      const panelMain = document.getElementById('panel-main');
      const actionRow = document.getElementById('action-row');
      if (panelMain && actionRow && actionRow.parentNode === panelMain) {
        panelMain.insertBefore(interimEl, actionRow);
      } else if (panelMain) {
        panelMain.appendChild(interimEl);
      } else {
        document.getElementById('panel').appendChild(interimEl);
      }
    }
    return interimEl;
  }
  // FIX #12: Show interim text in input box (grayed/italic) before final arrives
  let inputInterimEl = null;
  function showInterimInInput(text) {
    if (!inputInterimEl) {
      inputInterimEl = document.createElement('span');
      inputInterimEl.className = 'input-interim';
      // FIX #2: Insert into composer (not input-area) for correct positioning
      composer.appendChild(inputInterimEl);
    }
    inputInterimEl.textContent = text;
    inputInterimEl.style.display = text ? 'block' : 'none';
  }
  function clearInputInterim() {
    if (inputInterimEl) {
      inputInterimEl.textContent = '';
      inputInterimEl.style.display = 'none';
    }
  }
  
  cue.on('stt:interim', ({ channel, text }) => {
    setLiveDotState('transcribing');
    const el = getOrCreateInterimEl();
    const label = channel === 'them' ? 'Them' : 'You';
    el.textContent = `${label}: ${text}`;
    el.classList.add('show');
    appendTranscriptHistoryTurn(channel, text, true); // update sidebar interim
    
    // FIX #12: Show interviewer's interim speech in input area
    if (channel === 'them' && !input.value.trim()) {
      showInterimInInput(text);
    }
  });
  cue.on('stt:final', ({ channel, text }) => {
    setLiveDotState('idle');
    // Clear interim when we get a final
    if (interimEl) { interimEl.textContent = ''; interimEl.classList.remove('show'); }
    clearTranscriptInterim();
    clearInputInterim(); // FIX #12: Clear interim text from input area
    // sidebar: the final turn is added via the 'transcript' event below
  });
  cue.on('stt:status', ({ channel, status, provider }) => {
    cue.log(`[stt] ${provider || channel || 'unknown'} ${status}`);
    if (provider === 'local') {
      const localStates = {
        loading: 'loading',
        ready: 'local',
        transcribing: 'local',
        stopping: 'stopping',
        off: 'disconnected',
        error: 'error'
      };
      if (localStates[status]) setSttState(localStates[status]);
      if (status === 'loading') setSessionButton(true);
      if (status === 'off' || status === 'error') setSessionButton(false);
      if (status === 'loading' || status === 'transcribing' || status === 'stopping') setLiveDotState('transcribing');
      if (status === 'ready') setLiveDotState('idle');
      if (status === 'off') setLiveDotState('off');
      return;
    }
    if (status === 'connected') setSttState('streaming');
  });
  cue.on('vad:state', ({ channel, speaking }) => {
    setLiveDotState(speaking ? 'speaking' : 'idle');
  });
  cue.on('slides:update', ({ count, last }) => {
    if (!count) return;
    const title = last && last.caption ? last.caption.split('\n')[0].slice(0, 80) : 'Slide ' + count;
    showToast(`已感知第 ${count} 页画面切换 · ${title}`, 3000);
  });
  cue.on('llm:start', ({ userBubble, small, category }) => {
    responseCount++;
    if (responseCount > MAX_RESPONSES) {
      const oldest = messages.querySelector('.response-group');
      if (oldest) oldest.remove();
      responseCount = MAX_RESPONSES;
    }
    const group = document.createElement('div');
    group.className = 'response-group';
    const sep = document.createElement('div');
    sep.className = 'response-sep';
    sep.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    group.appendChild(sep);
    if (userBubble) {
      const b = document.createElement('div');
      b.className = 'user-bubble';
      b.textContent = userBubble;
      group.appendChild(b);
    }
    if (category) {
      const pill = document.createElement('div');
      pill.className = 'category-pill';
      pill.textContent = category.charAt(0).toUpperCase() + category.slice(1);
      group.appendChild(pill);
    }
    aiEl = document.createElement('div');
    aiEl.className = 'ai-text' + (small ? ' small' : '');
    aiEl.dataset.raw = '';
    caretEl = document.createElement('span');
    caretEl.className = 'ai-caret';
    aiEl.appendChild(caretEl);
    group.appendChild(aiEl);
    messages.appendChild(group);
    followAnswer = true; // the tokens keep the end of this answer in view
    // Scroll #messages directly rather than calling sep.scrollIntoView(): that
    // scrolls *every* scrollable ancestor, and once the panel is tall enough it
    // scrolls the document too, aligning the separator to the top of the window
    // and pushing #toolbar out of view. html/body are overflow:hidden, so there
    // is no scrollbar or wheel gesture to undo it — the Stop/Hide/Quit controls
    // just never come back. The new answer starts at the end of the area (its
    // separator is at the top whenever the area has room), in one step: the
    // steps of a smooth scroll would read as the person scrolling away.
    scrollMessagesToEnd();
    setBusy(true);
  });
  cue.on('llm:thinking', () => {
    showThinking();
    onAnswerActivity(); // a long think is not a lost answer: keep the failsafe away
  });
  cue.on('llm:token', ({ text }) => {
    appendToken(text);
    onAnswerActivity(); // nor is a long answer that is still streaming
  });
  cue.on('llm:done', () => { finalizeAi(); setBusy(false); });
  cue.on('llm:error', ({ message }) => {
    if (!aiEl) startAi(true);
    aiEl.dataset.raw = message; finalizeAi(); setBusy(false);
  });
  cue.on('transcript', ({ channel, text }) => {
    if (!text || text.trim().length < 2 || /^[?!.,;:\-…]+$/.test(text.trim())) return;
    appendTranscriptHistoryTurn(channel, text, false);
    // Auto-fill the input box with Them (interviewer) speech
    if (channel === 'them') {
      cancelSoftClear(); // Interviewer is speaking, cancel any pending clear
      autoFillInputFromSTT(text);
    } else {
      // User spoke — soft clear (don't immediately wipe, wait to see if they're really answering)
      softClearSTTFill();
    }
  });
  // Transcript of a meeting resumed at launch: sidebar rows only — no
  // auto-fill of the input box, which is for live speech.
  cue.on('transcript:restore', ({ turns }) => {
    for (const t of turns || []) {
      if (!t || !t.text || t.text.trim().length < 2) continue;
      appendTranscriptHistoryTurn(t.channel, t.text, false);
    }
  });
  let statusTimer = null;
  function showStatus(message, button) {
    let el = document.getElementById('cue-status');
    if (!el) {
      el = document.createElement('div');
      el.id = 'cue-status';
      // Insert into panel-main before the action row
      const panelMain = document.getElementById('panel-main');
      const actionRow = document.getElementById('action-row');
      if (panelMain && actionRow && actionRow.parentNode === panelMain) {
        panelMain.insertBefore(el, actionRow);
      } else if (panelMain) {
        panelMain.appendChild(el);
      } else {
        document.getElementById('panel').appendChild(el);
      }
    }
    el.textContent = message;
    const buttons = (Array.isArray(button) ? button : [button]).filter(Boolean);
    buttons.forEach((b) => el.appendChild(b));
    // What the toast asks for, so a later state can tell it is stale.
    el.dataset.actions = buttons.map((b) => b.dataset.kind || '').join(' ');
    el.classList.add('show');
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => el.classList.remove('show'), buttons.length ? 30000 : 11000);
  }
  cue.on('status', ({ message }) => {
    cue.log('[status] ' + message);
    showStatus(message);
    if (sttState !== 'disconnected') {
      const lower = String(message || '').toLowerCase();
      if (lower.includes('error') || lower.includes('异常') || lower.includes('失败') || lower.includes('暂停')) setSttState('error');
    }
  });

  // ---- prep status & smart tooltip helpers -------------------------------


  // ---- AI rules: live char counter + soft cap ---------------------------
  function updateAiRulesCounter() {
    const el = document.getElementById('ai-rules');
    const counter = document.getElementById('ai-rules-count');
    if (!el || !counter) return;
    const n = el.value.length;
    const cap = 2000;
    counter.textContent = String(n);
    counter.classList.toggle('over', n >= cap);
    counter.parentElement.classList.toggle('s-counter-warn', n >= cap - 100);
  }
  const aiRulesEl = document.getElementById('ai-rules');
  if (aiRulesEl) aiRulesEl.addEventListener('input', updateAiRulesCounter);
  function updateSmartTooltip() {
    if (!settings) return;
    const m = settings.models[settings.provider] || { fast: '', smart: '' };
    const fast = (m.fast || '').trim();
    const smart = (m.smart || '').trim();
    const btn = document.getElementById('smart-toggle');
    if (!btn) return;
    const same = fast.toLowerCase() === smart.toLowerCase();
    btn.classList.toggle('hidden', same);
    if (same) return;
    btn.title = '极速档: ' + (fast || '默认极速模型') + ' · 深度档: ' + (smart || '默认深度模型') + '（推理更深）';
  }

  // ---- microphone permission banner --------------------------------------
  function showMicPermissionBanner() {
    let banner = document.getElementById('mic-perm-banner');
    if (banner) { banner.classList.add('show'); return; }
    banner = document.createElement('div');
    banner.id = 'mic-perm-banner';
    banner.className = 'show';
    banner.innerHTML =
      '<div class="mic-perm-text">' +
        '<strong>🎙️ Microphone access required</strong><br>' +
        '需要麦克风权限以在面试中识别语音对话，请在系统设置中授权后重试。' +
      '</div>' +
      '<div class="mic-perm-actions"></div>';
    const actions = banner.querySelector('.mic-perm-actions');
    if (cue.platform === 'darwin') {
      const openBtn = document.createElement('button');
      openBtn.textContent = '打开麦克风系统设置';
      openBtn.addEventListener('click', () => cue.openPane('x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone'));
      actions.appendChild(openBtn);
    }
    const dismissBtn = document.createElement('button');
    dismissBtn.textContent = '关闭提示';
    dismissBtn.className = 'dismiss';
    dismissBtn.addEventListener('click', () => banner.classList.remove('show'));
    actions.appendChild(dismissBtn);
    const panel = document.getElementById('panel');
    panel.insertBefore(banner, document.getElementById('action-row'));
  }

  // ---- settings ----------------------------------------------------------
  const scrim = $('#settings-scrim');
  function showSettingsTab(name) {
    document.querySelectorAll('.s-tab').forEach((t) => t.classList.toggle('on', t.dataset.tab === name));
    document.querySelectorAll('.s-tab-pane').forEach((p) => p.classList.toggle('hidden', p.dataset.pane !== name));
  }
  // Settings always opens on the first tab (publik), with the own-key section
  // closed unless this build has no publik at all.
  const PROVIDER_LABELS = {
    cerebras: 'Cerebras', openai: 'OpenAI', anthropic: 'Anthropic', gemini: 'Gemini',
    deepgram: 'Deepgram', custom: 'Custom (中转)', ollama: 'Ollama (本地)', groq: 'Groq',
    minimax: 'MiniMax', deepseek: 'DeepSeek', azure: 'Azure AI Foundry'
  };

  function openSettings() {
    fillSettings();
    showSettingsTab('keys');
    const byo = $('#byo-section');
    if (byo) byo.open = true;
    scrim.classList.remove('hidden');
    refreshWhisperModels();
  }

  let closingSettings = false;
  async function closeSettings() {
    if (closingSettings) return;
    closingSettings = true;
    try {
      if (await saveSettings()) scrim.classList.add('hidden');
    } finally {
      closingSettings = false;
    }
  }
  $('#more-btn').addEventListener('click', openSettings);
  $('#tb-settings-btn').addEventListener('click', openSettings);
  $('#s-close').addEventListener('click', () => { void closeSettings(); });
  scrim.addEventListener('click', (e) => { if (e.target === scrim) void closeSettings(); });

  document.querySelectorAll('.s-tab').forEach((tab) => {
    tab.addEventListener('click', async () => {
      if (tab.classList.contains('on')) return;
      if (!(await saveSettings())) return;
      document.querySelectorAll('.s-tab').forEach((t) => t.classList.remove('on'));
      document.querySelectorAll('.s-tab-pane').forEach((p) => p.classList.add('hidden'));
      tab.classList.add('on');
      const pane = document.querySelector(`.s-tab-pane[data-pane="${tab.dataset.tab}"]`);
      if (pane) pane.classList.remove('hidden');
    });
  });

  function updateCustomProviderFields() {
    const provider = settings.provider;
    document.querySelectorAll('[data-key-for]').forEach((el) => {
      el.classList.toggle('hidden', el.dataset.keyFor !== provider);
    });
    $('#custom-endpoint-settings').classList.toggle('hidden', provider !== 'custom');
    const minimaxRegionSettings = $('#minimax-region-settings');
    if (minimaxRegionSettings) minimaxRegionSettings.classList.toggle('hidden', provider !== 'minimax');
    const azureEndpointSettings = $('#azure-endpoint-settings');
    if (azureEndpointSettings) azureEndpointSettings.classList.toggle('hidden', provider !== 'azure');
    const current = $('#byo-current');
    if (current) {
      current.textContent = provider ? `· 当前主引擎：${PROVIDER_LABELS[provider] || provider}` : '';
    }
  }

  // Keys as they were when Settings opened: saveSettings only follows a key
  // the person typed in this visit (see there).
  let keysAtOpen = {};
  function fillSettings() {
    keysAtOpen = { ...(settings.apiKeys || {}) };
    // Keys tab
    document.querySelectorAll('#provider-seg button').forEach((b) => b.classList.toggle('on', b.dataset.provider === settings.provider));
    $('#key-cerebras').value = settings.apiKeys.cerebras || '';
    $('#key-openai').value = settings.apiKeys.openai || '';
    $('#key-anthropic').value = settings.apiKeys.anthropic || '';
    $('#key-groq').value = settings.apiKeys.groq || '';
    $('#key-custom').value = settings.apiKeys.custom || '';
    $('#base-url').value = settings.baseUrl || '';
    updateCustomProviderFields();
    $('#key-gemini').value = settings.apiKeys.gemini || '';
    $('#key-deepgram').value = settings.apiKeys.deepgram || '';
    if ($('#key-dashscope')) $('#key-dashscope').value = settings.apiKeys.dashscope || '';
    if ($('#dashscope-base-url')) $('#dashscope-base-url').value = settings.dashscopeBaseUrl || 'https://dashscope.aliyuncs.com/api/v1';
    if ($('#dashscope-asr-model')) $('#dashscope-asr-model').value = settings.dashscopeAsrModel || 'qwen-audio-3.1-asr-flash';
    $('#key-ollama').value = settings.apiKeys.ollama || '';
    $('#key-minimax').value = settings.apiKeys.minimax || '';
    $('#key-deepseek').value = settings.apiKeys.deepseek || '';
    document.querySelectorAll('#minimax-region-seg button').forEach((b) => b.classList.toggle('on', b.dataset.region === (settings.minimaxRegion || 'global_en')));
    $('#key-azure').value = settings.apiKeys.azure || '';
    $('#azure-endpoint').value = settings.azureEndpoint || '';
    const m = settings.models[settings.provider] || { fast: '', smart: '' };
    $('#model-fast').value = m.fast; $('#model-smart').value = m.smart;
    const ivSel = $('#interview-provider-select');
    if (ivSel) ivSel.value = settings.interviewProvider || 'auto_fastest';
    const ocrChk = $('#exam-ocr-enabled');
    if (ocrChk) ocrChk.checked = settings.examOcrEnabled !== false;
    const examSmartChk = $('#exam-use-smart');
    if (examSmartChk) examSmartChk.checked = settings.examUseSmart !== false;
    $('#s-status').textContent = statusText();
    // Transcription tab
    document.querySelectorAll('#meeting-audio-seg button').forEach((button) => {
      button.classList.toggle('on', (button.dataset.meetingAudio === 'on') === !!settings.meetingAudio);
    });
    const meetingAudioNote = $('#meeting-audio-note');
    if (meetingAudioNote) {
      meetingAudioNote.textContent = isMac
        ? '注意（macOS 特性）：开启系统声音内录需占用 macOS 屏幕采集会话，期间顶部菜单栏会亮起录屏指示点（对方若看你全屏共享可能注意到菜单栏图标）。若你无需共享整个桌面可放心开启；Windows 端无任何指示标。'
        : '开启后将在转写你麦克风的同时，无感内录会议软件中面试官的声音（Windows 系统回环内录不会显示任何录屏图标）。';
    }
    document.querySelectorAll('#stt-provider-seg button').forEach((button) => {
      button.classList.toggle('on', button.dataset.sttProvider === (settings.sttProvider || 'auto'));
    });
    const localWhisper = settings.localWhisper || { modelId: 'base', language: 'auto', threads: 0 };
    $('#whisper-language').value = localWhisper.language || 'auto';
    $('#whisper-threads').value = Number(localWhisper.threads) || 0;
    // Slides tab (inside Transcription pane)
    const slidesCfg = settings.slides || { enabled: false, intervalMs: 3000 };
    const recAudioEl = $('#record-audio-enabled');
    if (recAudioEl) recAudioEl.checked = settings.recordAudio !== false;
    const slidesEnabled = $('#slides-enabled');
    if (slidesEnabled) slidesEnabled.checked = !!slidesCfg.enabled;
    const slidesInterval = $('#slides-interval');
    if (slidesInterval) slidesInterval.value = slidesCfg.intervalMs || 3000;
    // Profile tab
    const resumeEl = $('#resume-text');
    if (resumeEl) resumeEl.value = settings.resumeText || '';
    const jdEl = $('#job-description');
    if (jdEl) jdEl.value = settings.jobDescription || '';
    const starEl = $('#star-stories');
    if (starEl) starEl.value = settings.starStories || '';
    const salEl = $('#salary-target');
    if (salEl) salEl.value = settings.salaryTarget || '';
    const qEl = $('#questions-to-ask');
    if (qEl) qEl.value = settings.questionsToAsk || '';
    // Style tab
    $('#ai-rules').value = settings.aiRules || '';
    updateAiRulesCounter();
    // Appearance tab
    applyOpacity(settings.opacity, false);
  }

  function statusText() {
    const k = settings.apiKeys || {};
    const selectedSttProvider = settings.sttProvider || 'auto';
    const automaticStt = k.deepgram ? 'Deepgram Nova-3' : (k.openai ? 'OpenAI Realtime' : (k.dashscope ? '阿里云百炼 ASR' : (k.groq ? 'Groq Whisper' : (k.gemini ? 'Gemini' : '未配置'))));
    const stt = selectedSttProvider === 'auto' ? automaticStt : (selectedSttProvider === 'local' ? '本地离线 Whisper' : (selectedSttProvider === 'dashscope' ? '阿里云百炼 ASR' : selectedSttProvider));
    const fastIv = (settings.interviewProvider || 'auto_fastest') === 'auto_fastest'
      ? (k.cerebras ? 'Cerebras' : (k.groq ? 'Groq' : (PROVIDER_LABELS[settings.provider] || settings.provider)))
      : (settings.interviewProvider === 'follow_primary' ? (PROVIDER_LABELS[settings.provider] || settings.provider) : (PROVIDER_LABELS[settings.interviewProvider] || settings.interviewProvider));
    const ocrFlag = settings.examOcrEnabled !== false ? '本机OCR+Smart' : '纯视觉';
    return `主引擎: ${PROVIDER_LABELS[settings.provider] || settings.provider} · ⚡面试: ${fastIv} · 🎯做题: ${ocrFlag} · STT: ${stt}`;
  }

  document.querySelectorAll('#provider-seg button').forEach((b) => b.addEventListener('click', () => {
    // Persist in-progress model edits for the previous provider before switching
    if (settings && settings.provider) {
      if (!settings.models[settings.provider]) settings.models[settings.provider] = {};
      settings.models[settings.provider].fast = $('#model-fast').value.trim();
      settings.models[settings.provider].smart = $('#model-smart').value.trim();
    }
    settings.provider = b.dataset.provider;
    document.querySelectorAll('#provider-seg button').forEach((x) => x.classList.toggle('on', x === b));
    updateCustomProviderFields();
    const m = settings.models[settings.provider] || { fast: '', smart: '' };
    $('#model-fast').value = m.fast; $('#model-smart').value = m.smart;
    $('#s-status').textContent = statusText();
    updateSmartTooltip();
  }));
  document.querySelectorAll('#minimax-region-seg button').forEach((b) => b.addEventListener('click', () => {
    settings.minimaxRegion = b.dataset.region;
    document.querySelectorAll('#minimax-region-seg button').forEach((x) => x.classList.toggle('on', x === b));
  }));
  document.querySelectorAll('#meeting-audio-seg button').forEach((button) => button.addEventListener('click', () => {
    settings.meetingAudio = button.dataset.meetingAudio === 'on';
    document.querySelectorAll('#meeting-audio-seg button').forEach((candidate) => {
      candidate.classList.toggle('on', candidate === button);
    });
  }));

  document.querySelectorAll('#stt-provider-seg button').forEach((button) => button.addEventListener('click', () => {
    settings.sttProvider = button.dataset.sttProvider;
    document.querySelectorAll('#stt-provider-seg button').forEach((candidate) => {
      candidate.classList.toggle('on', candidate === button);
    });
    $('#s-status').textContent = statusText();
  }));

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
    const units = ['B', 'KB', 'MB', 'GB'];
    const unitIndex = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    const value = bytes / (1024 ** unitIndex);
    return `${value >= 10 || unitIndex < 2 ? value.toFixed(0) : value.toFixed(1)} ${units[unitIndex]}`;
  }

  function getSelectedWhisperModel() {
    if (!whisperOverview) return null;
    return whisperOverview.models.find((model) => model.id === $('#whisper-model').value) || null;
  }

  function renderWhisperModelState() {
    const model = getSelectedWhisperModel();
    if (!model) return;
    const language = model.englishOnly ? '仅英文' : '中英多语种';
    const recommendation = model.recommended ? ' · 默认推荐' : '';
    const partial = model.partialBytes > 0 && !model.installed
      ? ` · 已缓存 ${formatBytes(model.partialBytes)} 可断点续传`
      : '';
    $('#whisper-model-detail').textContent = `${formatBytes(model.bytes)} · ${language} · ${model.quantization} · ${model.hardwareTier}${recommendation}${partial}`;

    const progressWrap = $('#whisper-progress-wrap');
    const progressPercent = model.bytes > 0 ? Math.floor((model.partialBytes / model.bytes) * 100) : 0;
    progressWrap.classList.toggle('hidden', !model.downloading);
    $('#whisper-progress').value = progressPercent;
    $('#whisper-progress-label').textContent = `${progressPercent}%`;
    $('#whisper-download').disabled = model.installed || model.downloading;
    $('#whisper-download').textContent = model.installed ? '已安装' : (model.partialBytes ? '继续下载' : '下载模型');
    $('#whisper-cancel').classList.toggle('hidden', !model.downloading);
    $('#whisper-import').disabled = model.downloading;
    $('#whisper-delete').disabled = (model.installedBytes === 0 && model.partialBytes === 0) || model.downloading;
  }

  async function refreshWhisperModels() {
    const status = $('#whisper-status');
    try {
      const previousSelection = $('#whisper-model').value || settings.localWhisper?.modelId || 'base';
      whisperOverview = await cue.whisperModels();
      const runtimeBadge = $('#whisper-runtime-status');
      runtimeBadge.classList.toggle('ready', whisperOverview.runtime.available);
      runtimeBadge.classList.toggle('error', !whisperOverview.runtime.available);
      runtimeBadge.textContent = whisperOverview.runtime.available
        ? `已就绪 · v${whisperOverview.runtime.version} · ${whisperOverview.runtime.target}`
        : '未准备运行时';
      runtimeBadge.title = whisperOverview.runtime.message || '';

      const select = $('#whisper-model');
      select.innerHTML = '';
      for (const model of whisperOverview.models) {
        const option = document.createElement('option');
        option.value = model.id;
        option.textContent = `${model.label} — ${formatBytes(model.bytes)}${model.recommended ? ' (推荐)' : ''}${model.installed ? ' ✓' : ''}`;
        select.appendChild(option);
      }
      const selectionExists = whisperOverview.models.some((model) => model.id === previousSelection);
      select.value = selectionExists ? previousSelection : 'base';
      if (!settings.localWhisper) settings.localWhisper = {};
      settings.localWhisper.modelId = select.value;
      status.textContent = whisperOverview.runtime.available
        ? '所有离线模型加载前均经过严格 SHA-256 完整性校验（支持国内 hf-mirror 自动加速回退）。'
        : whisperOverview.runtime.message;
      renderWhisperModelState();
    } catch (error) {
      status.textContent = `无法读取本地语音模型列表：${error.message}`;
    }
  }

  $('#whisper-model').addEventListener('change', () => {
    if (!settings.localWhisper) settings.localWhisper = {};
    settings.localWhisper.modelId = $('#whisper-model').value;
    renderWhisperModelState();
  });

  $('#whisper-download').addEventListener('click', async () => {
    const model = getSelectedWhisperModel();
    if (!model) return;
    model.downloading = true;
    renderWhisperModelState();
    $('#whisper-status').textContent = `正在下载模型 ${model.id}（若直连超时将自动切换国内镜像，支持随时暂停续传）…`;
    try {
      await cue.whisperModelDownload(model.id);
      $('#whisper-status').textContent = `模型 ${model.id} 下载并校验完成，可离线使用。`;
    } catch (error) {
      $('#whisper-status').textContent = error.message.includes('cancelled')
        ? `模型 ${model.id} 下载已暂停，已保留断点进度。`
        : `模型下载失败：${error.message}`;
    } finally {
      await refreshWhisperModels();
    }
  });

  $('#whisper-cancel').addEventListener('click', async () => {
    const model = getSelectedWhisperModel();
    if (model) await cue.whisperModelCancel(model.id);
  });

  $('#whisper-import').addEventListener('click', async () => {
    const model = getSelectedWhisperModel();
    if (!model) return;
    $('#whisper-status').textContent = `正在校验导入的模型 ${model.id}…`;
    try {
      const result = await cue.whisperModelImport(model.id);
      $('#whisper-status').textContent = result.cancelled ? '已取消导入。' : `模型 ${model.id} 导入并校验成功。`;
    } catch (error) {
      $('#whisper-status').textContent = `导入失败：${error.message}`;
    } finally {
      await refreshWhisperModels();
    }
  });

  $('#whisper-delete').addEventListener('click', async () => {
    const model = getSelectedWhisperModel();
    if (!model || !window.confirm(`确定要从本机删除离线语音模型 ${model.id} (${formatBytes(model.bytes)}) 吗？`)) return;
    try {
      await cue.whisperModelDelete(model.id);
      $('#whisper-status').textContent = `已删除模型 ${model.id}。`;
    } catch (error) {
      $('#whisper-status').textContent = `删除失败：${error.message}`;
    } finally {
      await refreshWhisperModels();
    }
  });

  cue.on('whisper:download-progress', (progress) => {
    if (!whisperOverview) return;
    const model = whisperOverview.models.find((candidate) => candidate.id === progress.modelId);
    if (!model) return;
    model.partialBytes = progress.receivedBytes;
    model.downloading = true;
    if ($('#whisper-model').value === progress.modelId) {
      $('#whisper-progress-wrap').classList.remove('hidden');
      $('#whisper-progress').value = progress.percent;
      $('#whisper-progress-label').textContent = `${progress.percent}%`;
      $('#whisper-model-detail').textContent = `已下载 ${formatBytes(progress.receivedBytes)} / ${formatBytes(progress.totalBytes)}`;
    }
  });
  cue.on('whisper:models-changed', () => refreshWhisperModels());

  async function saveSettings() {
    // Keys
    settings.apiKeys.cerebras = $('#key-cerebras').value.trim();
    settings.apiKeys.openai = $('#key-openai').value.trim();
    settings.apiKeys.anthropic = $('#key-anthropic').value.trim();
    settings.apiKeys.groq = $('#key-groq').value.trim();
    settings.apiKeys.custom = $('#key-custom').value.trim();
    settings.baseUrl = $('#base-url').value.trim();
    settings.apiKeys.gemini = $('#key-gemini').value.trim();
    settings.apiKeys.deepgram = $('#key-deepgram').value.trim();
    if ($('#key-dashscope')) settings.apiKeys.dashscope = $('#key-dashscope').value.trim();
    if ($('#dashscope-base-url')) settings.dashscopeBaseUrl = $('#dashscope-base-url').value.trim() || 'https://dashscope.aliyuncs.com/api/v1';
    if ($('#dashscope-asr-model')) settings.dashscopeAsrModel = $('#dashscope-asr-model').value.trim() || 'qwen-audio-3.1-asr-flash';
    settings.apiKeys.ollama = $('#key-ollama').value.trim();
    settings.apiKeys.minimax = $('#key-minimax').value.trim();
    settings.apiKeys.deepseek = $('#key-deepseek').value.trim();
    settings.apiKeys.azure = $('#key-azure').value.trim();
    settings.azureEndpoint = $('#azure-endpoint').value.trim();
    if (!settings.models[settings.provider]) settings.models[settings.provider] = {};
    settings.models[settings.provider].fast = $('#model-fast').value.trim();
    settings.models[settings.provider].smart = $('#model-smart').value.trim();
    if ($('#interview-provider-select')) settings.interviewProvider = $('#interview-provider-select').value || 'auto_fastest';
    if ($('#exam-ocr-enabled')) settings.examOcrEnabled = !!$('#exam-ocr-enabled').checked;
    if ($('#exam-use-smart')) settings.examUseSmart = !!$('#exam-use-smart').checked;
    // If the active provider still has no key, but the user just filled in a
    // key for a different provider (without touching the Provider selector —
    // the flow both bug reports describe), switch to that provider. Without
    // this, `settings.provider` stays on its default ('openai') forever and
    // cue keeps reporting itself unconfigured even though a valid key was
    // saved for the provider the user actually meant to use.
    // The renderer never sees the publik key (apiKeys.publik is always ''),
    // so "the active provider has no key" was always true for publik: every
    // Settings close sent a person who had just picked publik back to an old
    // own key (smoke test 2026-11-02, a 0.2.4 file with an OpenAI key). Two
    // rules now: a connected publik stays selected, and only a key typed in
    // this visit can move the provider.
    if (!settings.apiKeys[settings.provider]) {
      const keyedProviders = ['gemini', 'openai', 'anthropic', 'deepseek', 'groq', 'ollama', 'cerebras', 'minimax', 'azure'];
      const justFilled = keyedProviders.find((p) => settings.apiKeys[p] && settings.apiKeys[p] !== (keysAtOpen[p] || ''));
      if (justFilled) settings.provider = justFilled;
    }
    // Transcription
    if (!settings.localWhisper) settings.localWhisper = {};
    settings.localWhisper.modelId = $('#whisper-model').value || settings.localWhisper.modelId || 'base';
    settings.localWhisper.language = $('#whisper-language').value || 'auto';
    settings.localWhisper.threads = Math.max(0, Math.min(64, Number.parseInt($('#whisper-threads').value, 10) || 0));
    // Slides (opt-in, memory-only)
    if (!settings.slides) settings.slides = {};
    const recAudioEnabledEl = $('#record-audio-enabled');
    if (recAudioEnabledEl) settings.recordAudio = !!recAudioEnabledEl.checked;
    const slidesEnabledEl = $('#slides-enabled');
    const slidesIntervalEl = $('#slides-interval');
    if (slidesEnabledEl) settings.slides.enabled = !!slidesEnabledEl.checked;
    if (slidesIntervalEl) {
      const v = Number.parseInt(slidesIntervalEl.value, 10) || 3000;
      settings.slides.intervalMs = Math.max(1500, Math.min(15000, v));
    }
    // Profile tab
    if ($('#resume-text')) settings.resumeText = $('#resume-text').value.trim();
    if ($('#job-description')) settings.jobDescription = $('#job-description').value.trim();
    if ($('#star-stories')) settings.starStories = $('#star-stories').value.trim();
    if ($('#salary-target')) settings.salaryTarget = $('#salary-target').value.trim();
    if ($('#questions-to-ask')) settings.questionsToAsk = $('#questions-to-ask').value.trim();
    // Style tab
    settings.aiRules = $('#ai-rules').value.trim();
    // Appearance tab
    const opacitySlider = $('#s-opacity-slider');
    if (opacitySlider) settings.opacity = clampOpacity(Number(opacitySlider.value) / 100);
    try {
      settings = await cue.settingsSet(settings);
      keysAtOpen = { ...(settings.apiKeys || {}) };
      $('#s-status').textContent = statusText();
      updateSmartTooltip();
      return true;
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      // Ensure the keys tab is visible so the error in #s-status is actually shown
      const keysTabBtn = document.querySelector('.s-tab[data-tab="keys"]');
      if (keysTabBtn && !keysTabBtn.classList.contains('on')) {
        document.querySelectorAll('.s-tab').forEach((t) => t.classList.toggle('on', t === keysTabBtn));
        document.querySelectorAll('.s-tab-pane').forEach((p) => p.classList.toggle('hidden', p.dataset.pane !== 'keys'));
      }
      $('#s-status').textContent = message;
      if ($('#base-url') && !$('#custom-endpoint-settings').classList.contains('hidden')) $('#base-url').focus();
      return false;
    }
  }

  // ---- example conversation (matches the reference screenshot) ------------
  const importResumeBtn = $('#import-resume-btn');
  if (importResumeBtn && cue.pickProfileDocument) {
    importResumeBtn.addEventListener('click', async () => {
      const statusEl = $('#profile-import-status');
      if (statusEl) statusEl.textContent = '正在读取并解析文档…';
      const res = await cue.pickProfileDocument();
      if (!res || res.canceled) { if (statusEl) statusEl.textContent = ''; return; }
      if (res.error) { if (statusEl) statusEl.textContent = '导入失败：' + res.error; return; }
      if ($('#resume-text')) $('#resume-text').value = res.text || '';
      if (statusEl) statusEl.textContent = `已成功导入 ${res.fileName}（点击右上角「保存并关闭」生效）`;
    });
  }

  function showExample() {
    clearMessages();
    addUserBubble('就绪：支持实时语音面试提词 & 线上测试静默抓屏快答');
    const ai = document.createElement('div');
    ai.className = 'ai-text';
    ai.innerHTML = renderMarkdown('**【实战双模式就绪】**\n- **面试自动秒答（`🤖 自动答:开`）**：监听开启后自动识别面试官提问，命中 **「📝 预演稿」** 0ms 置顶秒弹并即时生成回答（寒暄自动过滤）\n- **线上抓题速答（`Ctrl/⌘ + H`）**：手动触发抓屏**首行立即给答案**，同时后台归档至 **「📋 答卷」**（全程不丢网页焦点）\n- **零鼠标全键盘操控**：`Ctrl/⌘+Shift+I` 鼠标全穿透 ｜ `Ctrl/⌘+Alt+方向键` 免鼠标挪窗 ｜ `Ctrl/⌘+Shift+C` 一键复制纯代码');
    messages.appendChild(ai);
    // Marked so the sign-in prompt can take its place (renderSetupCta).
    messages.querySelectorAll('.user-bubble, .ai-text').forEach((el) => el.classList.add('is-example'));
  }

  // ---- global keys -------------------------------------------------------
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!scrim.classList.contains('hidden')) { void closeSettings(); return; }
      for (const id of ['exam-sheet-scrim', 'recorder-scrim', 'drafts-scrim', 'preflight-scrim']) {
        const el = document.getElementById(id);
        if (el && !el.classList.contains('hidden')) { el.classList.add('hidden'); return; }
      }
    }
    if ((e.metaKey || e.ctrlKey) && e.key === ',') { e.preventDefault(); openSettings(); }
  });

  // Safety net for the same class of bug: html/body are overflow:hidden, so any
  // stray programmatic scroll of the document is invisible to the user and
  // unrecoverable by mouse. Snap it back so the toolbar cannot be stranded.
  window.addEventListener('scroll', () => {
    if (window.scrollY || window.scrollX) window.scrollTo(0, 0);
  }, { passive: true });

  // ---- click-through: only the UI blocks the mouse; empty gaps pass to your screen ----
  let ignoring = null;
  let draggingWindow = false;
  let lastPointerX = null;
  let lastPointerY = null;
  function setIgnore(v) { if (v !== ignoring) { ignoring = v; cue.setIgnoreMouse(v); } }
  function syncClickThroughAt(x, y) {
    const el = document.elementFromPoint(x, y);
    const hitUI = el && el.closest && el.closest('#toolbar, #panel-wrap, #transcript-sidebar, #settings-scrim, #onboard-scrim, #exam-sheet-scrim, #recorder-scrim, #drafts-scrim, #preflight-scrim');
    const overUI = !!(hitUI && !(passthroughLocked && (hitUI.id === 'panel-wrap' || hitUI.id === 'transcript-sidebar')));
    setIgnore(!overUI);
  }
  document.addEventListener('mousemove', (e) => {
    lastPointerX = e.clientX;
    lastPointerY = e.clientY;
    // The window trails the cursor while dragging; going click-through then would drop the release.
    if (draggingWindow) return;
    syncClickThroughAt(e.clientX, e.clientY);
  });
  setIgnore(true); // start fully click-through; hovering the panel re-enables it

  // ---- window drag: press anywhere on the toolbar that isn't a control ----
  const toolbar = $('#toolbar');
  toolbar.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button, input, .tb-opacity-wrap')) return;
    e.preventDefault();
    toolbar.setPointerCapture(e.pointerId);
    draggingWindow = true;
    setIgnore(false);
    toolbar.classList.add('dragging');
    cue.windowDragStart();
  });
  // Fires on release, cancel, or anything else that ends the press.
  toolbar.addEventListener('lostpointercapture', () => {
    if (!draggingWindow) return;
    draggingWindow = false;
    toolbar.classList.remove('dragging');
    cue.windowDragEnd();
  });

  // ---- onboarding / first-run tutorial -----------------------------------
  const obScrim = $('#onboard-scrim');
  const permissionButtons = isWindows
    ? [
        { label: '打开麦克风隐私设置', action: () => cue.openPane('ms-settings:privacy-microphone') },
        { label: '打开屏幕与隐私设置', action: () => cue.openPane('ms-settings:privacy') }
      ]
    : [
        { label: '打开麦克风权限设置', action: () => cue.openPane('x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone') },
        { label: '打开屏幕录制权限设置', action: () => cue.openPane('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture') }
      ];
  const assistShortcut = isWindows ? '<span class="kbd">Ctrl</span><span class="kbd">⇧</span><span class="kbd">↵</span>' : '<span class="kbd">⌘</span><span class="kbd">⇧</span><span class="kbd">↵</span>';
  const sayShortcut = isWindows ? '<span class="kbd">Ctrl</span> <span class="kbd">↵</span>' : '<span class="kbd">⌘</span> <span class="kbd">↵</span>';
  const quitShortcut = isWindows ? '<span class="kbd">Ctrl</span><span class="kbd">⇧</span><span class="kbd">X</span>' : '<span class="kbd">⌘</span><span class="kbd">⇧</span><span class="kbd">X</span>';
  const leetcodeShortcut = isWindows ? '<span class="kbd">Ctrl</span><span class="kbd">H</span>' : '<span class="kbd">⌘</span><span class="kbd">H</span>';
  const OB_STEPS = [
    {
      icon: '👋',
      title: '欢迎使用私有定制版隐身助手',
      body: '本版本已彻底移除第三方登录门禁、计费墙与遥测上报，100% 本地保存配置，支持自有 API Key 与本地离线 Ollama，在常规屏幕共享与录屏中保持隐身。',
      welcome: true
    },
    {
      icon: '🔐',
      title: '授予麦克风与屏幕录制权限',
      body: (isWindows ? 'Windows 下截屏开箱即用，只需允许<strong>麦克风</strong>权限即可开启双声道语音监听。' : 'macOS 首次使用请开启<strong>麦克风</strong>与<strong>屏幕录制</strong>两项权限。'),
      buttons: permissionButtons,
      permissions: true
    },
    {
      icon: '⚙️',
      connectModel: true,
      title: '填入 API 密钥与个人简历',
      body: '在「设置中心」填入任意一家大模型 Key（如 Cerebras、Groq、Gemini、OpenAI、Claude、DeepSeek 或本地 Ollama），并在「简历与岗位」页导入简历以获得定制化面试回答。',
      buttons: [{ label: '打开设置中心', action: () => { finishOnboard(); openSettings(); } }]
    },
    {
      icon: '✨',
      title: '准备就绪 · 核心快捷键',
      body: '<ul><li>' + sayShortcut + ' — <strong>怎么回答</strong>（根据面试官语音生成提纲+话术）</li><li>' + leetcodeShortcut + ' — <strong>抓题速答</strong>（本机离线 OCR + 旗舰大模型静默解题，不丢网页焦点）</li><li>' + assistShortcut + ' — <strong>读屏辅助</strong>（结合当前画面与语音联合推理）</li></ul>点击顶部<strong>开始监听</strong>即可捕获面试对话；按 ' + quitShortcut + ' 彻底退出程序。'
    }
  ];

  let obIndex = 0;
  function renderOnboard() {
    const step = OB_STEPS[obIndex];
    $('#ob-icon').textContent = step.icon;
    $('#ob-title').textContent = step.title;
    $('#ob-body').innerHTML = step.body;
    $('#ob-error').innerHTML = '';
    $('#ob-error').classList.add('hidden');
    $('#ob-after').innerHTML = '';
    $('#ob-after').classList.add('hidden');
    const btns = $('#ob-buttons');
    btns.innerHTML = '';
    (step.buttons || []).forEach((b) => {
      const el = document.createElement('button');
      el.textContent = b.label;
      if (b.primary) el.classList.add('ob-cta');
      if (b.link) el.classList.add('ob-link');
      el.addEventListener('click', b.action);
      btns.appendChild(el);
    });
    const dots = $('#ob-dots');
    dots.innerHTML = '';
    OB_STEPS.forEach((_, i) => {
      const d = document.createElement('span');
      if (i === obIndex) d.className = 'on';
      dots.appendChild(d);
    });
    $('#ob-back').style.visibility = obIndex === 0 ? 'hidden' : 'visible';
    $('#ob-next').textContent = obIndex === OB_STEPS.length - 1 ? '开始使用' : '下一步';
    $('#ob-skip').style.visibility = obIndex === OB_STEPS.length - 1 ? 'hidden' : 'visible';
  }
  function showOnboard() {
    obIndex = 0;
    renderOnboard();
    obScrim.classList.remove('hidden');
    setIgnore(false);
  }
  async function finishOnboard() {
    obScrim.classList.add('hidden');
    if (settings && !settings.onboarded) {
      settings.onboarded = true;
      await cue.settingsSet({ onboarded: true });
    }
  }
  $('#ob-next').addEventListener('click', () => { if (obIndex === OB_STEPS.length - 1) finishOnboard(); else { obIndex++; renderOnboard(); } });
  $('#ob-back').addEventListener('click', () => { if (obIndex > 0) { obIndex--; renderOnboard(); } });
  $('#ob-skip').addEventListener('click', finishOnboard);
  $('#logo-btn').addEventListener('click', showOnboard);
  const reopenOnboardBtn = $('#reopen-onboard-btn');
  if (reopenOnboardBtn) {
    reopenOnboardBtn.addEventListener('click', async () => {
      await closeSettings();
      showOnboard();
    });
  }

  // ---- Exam Sheet & Interview Audio Recorder UI --------------------------
  let examOverview = { stats: { total: 0, solved: 0, pending: 0, analyzing: 0, flagged: 0 }, items: [] };
  let recState = { recording: false, current: null, history: [] };

  function renderExamModal() {
    const st = (examOverview && examOverview.stats) || { total: 0, solved: 0, pending: 0, flagged: 0 };
    const badge = $('#exam-count-badge');
    if (badge) badge.textContent = String(st.total || 0);
    const statsBar = $('#exam-stats-bar');
    if (statsBar) statsBar.textContent = `共记录 ${st.total} 题 ｜ 已解答 ${st.solved} ｜ 待分析 ${st.pending} ｜ ⭐待复核 ${st.flagged}`;
    const grid = $('#exam-card-grid');
    const list = $('#exam-items-list');
    if (!grid || !list) return;
    grid.innerHTML = '';
    list.innerHTML = '';
    const items = (examOverview && examOverview.items) || [];
    if (!items.length) {
      list.innerHTML = '<div class="s-note">当前总答卷为空。线上测试时按 Ctrl/Cmd + H 或点击主面板「抓题速答」，屏幕首行立即出答案并自动汇总到这里。</div>';
      return;
    }
    items.forEach((item) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'exam-chip ' + (item.status === 'solved' ? 'solved' : 'pending') + (item.flagged ? ' flagged' : '');
      chip.textContent = `#${item.seq} ${item.summaryAnswer || '待分析'}${item.flagged ? ' ⭐' : ''}`;
      chip.addEventListener('click', () => {
        const cardEl = document.getElementById('exam-card-' + item.id);
        if (cardEl) cardEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
      grid.appendChild(chip);

      const card = document.createElement('div');
      card.className = 'exam-item-card';
      card.id = 'exam-card-' + item.id;
      const tStr = new Date(item.createdAt).toLocaleTimeString('zh-CN', { hour12: false });
      card.innerHTML = `
        <div class="exam-item-head">
          <div><strong>第 ${item.seq} 题</strong> · <span class="s-hint">${esc(item.questionType || '待分析')} (${tStr})</span> · <strong style="color:#93c5fd;">${esc(item.summaryAnswer || '')}</strong></div>
          <div style="display:flex;gap:5px;">
            <button type="button" class="s-action ex-analyze">${item.status === 'solved' ? '🔄 重新分析' : '⚡ 发起分析'}</button>
            <button type="button" class="s-action ex-flag">${item.flagged ? '⭐ 已标复核' : '☆ 标复核'}</button>
            <button type="button" class="s-action danger ex-del">删除</button>
          </div>
        </div>
        ${item.imageDataUrl ? `<img class="exam-thumb" src="${esc(item.imageDataUrl)}" alt="题目快照" />` : ''}
        ${item.ocrText ? `<details style="margin:4px 0;font-size:11.5px;color:#93c5fd;"><summary style="cursor:pointer;">🔍 本机离线 OCR 精确题干记录 (${esc(item.ocrEngine || 'native')}${item.ocrElapsedMs ? ` · ${item.ocrElapsedMs}ms` : ''})</summary><pre style="white-space:pre-wrap;background:rgba(0,0,0,0.28);padding:6px 8px;border-radius:6px;color:#cbd5e1;max-height:110px;overflow:auto;margin-top:4px;">${esc(item.ocrText)}</pre></details>` : ''}
        <div class="ex-body" style="line-height:1.52;">${item.fullAnalysis ? renderMarkdown(item.fullAnalysis) : '<span class="s-hint">（已静默保存题目截图，点击右上角「⚡ 发起分析」即可主动请求 AI 作答）</span>'}</div>
        <div class="s-field" style="margin-top:4px;"><span>我的作答备注</span><input type="text" class="ex-note" placeholder="记录你实际勾选的答案或易错点…" value="${esc(item.userNote || '')}" /></div>
      `;
      card.querySelector('.ex-analyze').addEventListener('click', async () => {
        $('#exam-sheet-scrim').classList.add('hidden');
        await cue.examAnalyze(item.id);
      });
      card.querySelector('.ex-flag').addEventListener('click', async () => {
        await cue.examUpdateMeta(item.id, { flagged: !item.flagged });
      });
      card.querySelector('.ex-del').addEventListener('click', async () => {
        await cue.examRemove(item.id);
      });
      const noteInput = card.querySelector('.ex-note');
      noteInput.addEventListener('change', async () => {
        suppressExamRerender = true;
        try {
          examOverview = await cue.examUpdateMeta(item.id, { userNote: noteInput.value });
        } finally {
          suppressExamRerender = false;
        }
      });
      list.appendChild(card);
    });
  }

  async function refreshExamOverview() {
    if (!cue.examGet) return;
    const ov = await cue.examGet();
    if (ov) { examOverview = ov; renderExamModal(); }
  }

  function renderRecorderModal() {
    const dot = $('#rec-live-dot');
    const lbl = $('#rec-btn-label');
    const statusTextEl = $('#recorder-status-text');
    const toggleBtn = $('#recorder-toggle-btn');
    const qaList = $('#recorder-qa-list');
    if (dot && lbl) {
      dot.textContent = recState && recState.recording ? '🔴' : '🎙️';
      lbl.textContent = recState && recState.recording && recState.current
        ? `录音中 ${recState.current.durationLabel}`
        : '面试录音';
    }
    if (toggleBtn) toggleBtn.textContent = recState && recState.recording ? '⏹️ 停止并归档本次录音' : '🔴 立即开始录音落盘';
    if (statusTextEl) {
      statusTextEl.textContent = recState && recState.recording && recState.current
        ? `🔴 正在实时写入本地 WAV 录音（时长 ${recState.current.durationLabel} · 已记录 ${recState.current.qaPairs.length} 轮问答）`
        : '待机中：开启顶栏「开始监听」将自动录制双声道 WAV 原声并生成面试问答复盘档案。';
    }
    if (!qaList) return;
    qaList.innerHTML = '';
    const currentQAs = (recState && recState.current && recState.current.qaPairs) || [];
    const history = (recState && recState.history) || [];
    if (!currentQAs.length && !history.length) {
      qaList.innerHTML = '<div class="s-note">暂无录音与面试问答档案。面试开始后点击顶栏「开始监听」，所有语音原声（.wav）、面试官提问、AI 参考回答及你的口头回答都会自动带时间锚点保存在本机。</div>';
      return;
    }
    if (currentQAs.length) {
      currentQAs.slice().reverse().forEach((qa, idx) => {
        const card = document.createElement('div');
        card.className = 'exam-item-card';
        card.innerHTML = `
          <div><strong>[${esc(qa.timeLabel)}] 面试官提问：</strong>${esc(qa.question)}</div>
          <div style="line-height:1.5;">${renderMarkdown(qa.aiAnswer || '')}</div>
          ${qa.candidateSpoken && qa.candidateSpoken.length ? `<div class="s-note"><strong>🙋 我的实际回答转写：</strong>${esc(qa.candidateSpoken.join(' '))}</div>` : ''}
        `;
        qaList.appendChild(card);
      });
    }
    history.forEach((h) => {
      const card = document.createElement('div');
      card.className = 'exam-item-card';
      const dStr = new Date(h.startedAt).toLocaleString('zh-CN', { hour12: false });
      card.innerHTML = `
        <div class="exam-item-head">
          <div><strong>📁 历史面试档案 (${dStr})</strong> · 时长 ${esc(h.durationLabel)} · ${h.qaCount} 轮问答</div>
          <button type="button" class="s-action open-hist-dir">打开所在文件夹</button>
        </div>
      `;
      card.querySelector('.open-hist-dir').addEventListener('click', () => cue.recorderOpenFolder(h.sessionDir));
      qaList.appendChild(card);
    });
  }

  async function refreshRecorderView() {
    if (!cue.recorderState) return;
    const st = await cue.recorderState();
    if (st) { recState = st; renderRecorderModal(); }
  }

  const autoAnsPill = $('#auto-answer-pill');
  if (autoAnsPill) {
    autoAnsPill.addEventListener('click', async () => {
      const nextVal = !(settings && settings.autoAnswer !== false);
      settings = await cue.settingsSet({ autoAnswer: nextVal });
      autoAnsPill.classList.toggle('on', nextVal);
      autoAnsPill.innerHTML = `<span>🤖 自动答:${nextVal ? '开' : '关'}</span>`;
      showStatus(nextVal ? '已开启：检测到面试官提问将自动即时生成回答与匹配预演草稿' : '已关闭自动答：仅在按 Ctrl/Cmd+Enter 时回答');
    });
  }

  // ---- Rehearsal Drafts UI ---------------------------------------------
  let draftsData = [];
  let suppressDraftsRerender = false;
  let suppressExamRerender = false;
  function pinDraftToOverlay(draft, subtitle) {
    if (!draft) return;
    const card = document.createElement('div');
    card.className = 'draft-hit-card';
    card.innerHTML = `
      <div class="draft-hit-badge">📌 ${esc(subtitle || '预演草稿速览')} · 《${esc(draft.title)}》</div>
      ${draft.outline ? `<div style="margin-bottom:4px;"><strong>【1秒提纲】</strong> ${esc(draft.outline)}</div>` : ''}
      <div><strong>【预演定稿】</strong> ${esc(draft.script || '')}</div>
    `;
    messages.appendChild(card);
    // Keep at most 6 pinned draft cards in the overlay DOM
    const draftCards = messages.querySelectorAll('.draft-hit-card');
    if (draftCards.length > 6) {
      for (let i = 0; i < draftCards.length - 6; i++) draftCards[i].remove();
    }
    messages.scrollTop = messages.scrollHeight;
  }

  function renderDraftsModal() {
    const list = $('#drafts-list');
    if (!list) return;
    list.innerHTML = '';
    draftsData.forEach((d) => {
      const card = document.createElement('div');
      card.className = 'exam-item-card';
      card.innerHTML = `
        <div class="exam-item-head">
          <input type="text" class="dr-title" value="${esc(d.title)}" placeholder="草稿标题" style="font-weight:600;flex:1;min-width:160px;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.14);border-radius:6px;padding:4px 8px;color:#fff;" />
          <div style="display:flex;gap:5px;">
            <button type="button" class="s-action dr-pin">👁️ 投送到主屏</button>
            <button type="button" class="s-action dr-save">保存修改</button>
            <button type="button" class="s-action danger dr-del">删除</button>
          </div>
        </div>
        <div class="s-field"><span>触发词</span><input type="text" class="dr-kws" value="${esc((d.keywords || []).join('、'))}" placeholder="逗号分隔，如：自我介绍、背景" /></div>
        <div class="s-field"><span>1秒提纲</span><input type="text" class="dr-outline" value="${esc(d.outline || '')}" placeholder="核心点1 → 核心点2 → 核心点3" /></div>
        <textarea class="dr-script" rows="3" style="width:100%;background:rgba(0,0,0,0.25);border:1px solid rgba(255,255,255,0.12);border-radius:8px;padding:6px 8px;color:#f1f5f9;font-size:12.5px;" placeholder="输入提前打磨好的第一人称口语定稿…">${esc(d.script || '')}</textarea>
      `;
      const collectDraft = () => ({
        id: d.id,
        title: card.querySelector('.dr-title').value,
        keywords: card.querySelector('.dr-kws').value,
        outline: card.querySelector('.dr-outline').value,
        script: card.querySelector('.dr-script').value
      });
      // 输入框失焦自动落盘保存，避免直接点关闭或投屏丢失刚改好的字句（静默保存不销毁当前焦点）
      ['.dr-title', '.dr-kws', '.dr-outline', '.dr-script'].forEach((sel) => {
        card.querySelector(sel).addEventListener('change', async () => {
          suppressDraftsRerender = true;
          try {
            draftsData = await cue.draftsUpsert(collectDraft());
            $('#drafts-status-bar').textContent = `✅ 已自动保存《${card.querySelector('.dr-title').value}》`;
          } finally {
            suppressDraftsRerender = false;
          }
        });
      });
      card.querySelector('.dr-pin').addEventListener('click', async () => {
        const latest = collectDraft();
        draftsData = await cue.draftsUpsert(latest);
        $('#drafts-scrim').classList.add('hidden');
        pinDraftToOverlay(latest, '手动调取预演草稿');
      });
      card.querySelector('.dr-save').addEventListener('click', async () => {
        const latest = collectDraft();
        draftsData = await cue.draftsUpsert(latest);
        renderDraftsModal();
        $('#drafts-status-bar').textContent = `✅ 已保存《${latest.title}》`;
      });
      card.querySelector('.dr-del').addEventListener('click', async () => {
        draftsData = await cue.draftsRemove(d.id);
        renderDraftsModal();
      });
      list.appendChild(card);
    });
  }

  async function refreshDrafts() {
    if (!cue.draftsList) return;
    draftsData = await cue.draftsList();
    renderDraftsModal();
  }

  const draftsOpenBtn = $('#drafts-open-btn');
  if (draftsOpenBtn) draftsOpenBtn.addEventListener('click', async () => { await refreshDrafts(); $('#drafts-scrim').classList.remove('hidden'); setIgnore(false); });
  const draftsResetBtn = $('#drafts-reset-btn');
  if (draftsResetBtn) draftsResetBtn.addEventListener('click', async () => { draftsData = await cue.draftsReset(); renderDraftsModal(); $('#drafts-status-bar').textContent = '↺ 已恢复默认 5 份高频面试预演草稿'; });
  const draftsCloseBtn = $('#drafts-close-btn');
  if (draftsCloseBtn) draftsCloseBtn.addEventListener('click', () => $('#drafts-scrim').classList.add('hidden'));
  const draftsAddBtn = $('#drafts-add-btn');
  if (draftsAddBtn) draftsAddBtn.addEventListener('click', async () => {
    draftsData = await cue.draftsUpsert({ title: '新预演问题草稿', keywords: '关键词1、关键词2', outline: '锚点1 → 锚点2 → 锚点3', script: '我在这块的核心实战经验是…' });
    renderDraftsModal();
  });
  const draftsAiBtn = $('#drafts-ai-gen-btn');
  if (draftsAiBtn) draftsAiBtn.addEventListener('click', async () => {
    $('#drafts-status-bar').textContent = '⏳ 正在结合你的简历与岗位 JD 生成 5 份专属押题预演草稿…';
    draftsAiBtn.disabled = true;
    try {
      const res = await cue.draftsGenerateAi();
      if (res && res.ok) {
        draftsData = res.drafts;
        renderDraftsModal();
        $('#drafts-status-bar').textContent = '✨ 已根据你的简历与 JD 生成 5 份专属预演草稿，可直接微调保存！';
      } else {
        $('#drafts-status-bar').textContent = '生成失败：' + ((res && res.error) || '未知错误');
      }
    } finally {
      draftsAiBtn.disabled = false;
    }
  });
  const draftsExportBtn = $('#drafts-export-btn');
  if (draftsExportBtn) draftsExportBtn.addEventListener('click', async () => {
    const r = await cue.draftsExport();
    if (r && !r.canceled) $('#drafts-status-bar').textContent = '已导出至：' + r.filePath;
  });
  cue.on('draft:matched', (payload) => {
    if (payload && payload.draft) {
      pinDraftToOverlay(payload.draft, '⚡ 0ms 命中预演草稿');
    }
  });
  cue.on('drafts:updated', (list) => {
    if (Array.isArray(list)) {
      draftsData = list;
      if (!suppressDraftsRerender) renderDraftsModal();
    }
  });
  const examSheetBtn = $('#exam-sheet-btn');
  if (examSheetBtn) examSheetBtn.addEventListener('click', async () => { await refreshExamOverview(); $('#exam-sheet-scrim').classList.remove('hidden'); setIgnore(false); });
  const examCloseBtn = $('#exam-close-btn');
  if (examCloseBtn) examCloseBtn.addEventListener('click', () => $('#exam-sheet-scrim').classList.add('hidden'));
  const examCapNowBtn = $('#exam-capture-now-btn');
  if (examCapNowBtn) examCapNowBtn.addEventListener('click', async () => { $('#exam-sheet-scrim').classList.add('hidden'); await cue.examCaptureOnly(); });
  const examExportBtn = $('#exam-export-btn');
  if (examExportBtn) examExportBtn.addEventListener('click', async () => {
    const r = await cue.examExport();
    if (r && !r.canceled) showStatus('已成功导出完整答卷至：' + r.filePath);
  });
  const examClearBtn = $('#exam-clear-btn');
  if (examClearBtn) examClearBtn.addEventListener('click', () => cue.examClear());

  const recOpenBtn = $('#recorder-open-btn');
  if (recOpenBtn) recOpenBtn.addEventListener('click', async () => { await refreshRecorderView(); $('#recorder-scrim').classList.remove('hidden'); setIgnore(false); });
  const recCloseBtn = $('#recorder-close-btn');
  if (recCloseBtn) recCloseBtn.addEventListener('click', () => $('#recorder-scrim').classList.add('hidden'));
  const recToggleBtn = $('#recorder-toggle-btn');
  if (recToggleBtn) recToggleBtn.addEventListener('click', async () => { recState = await cue.recorderToggle(); renderRecorderModal(); });
  const recFolderBtn = $('#recorder-folder-btn');
  if (recFolderBtn) recFolderBtn.addEventListener('click', () => cue.recorderOpenFolder(recState && recState.current ? recState.current.sessionDir : null));

  cue.on('messages:scroll', (payload) => {
    const box = document.getElementById('messages');
    if (box && payload && typeof payload.deltaY === 'number') {
      box.scrollTop += payload.deltaY;
    }
  });

  async function runAndRenderPreflight() {
    if (!cue.preflightRun) return;
    const rep = await cue.preflightRun();
    const sumEl = $('#preflight-summary-text');
    const listEl = $('#preflight-list');
    if (!rep || !listEl) return;
    sumEl.textContent = rep.summary;
    listEl.innerHTML = '';
    (rep.checks || []).forEach((item) => {
      const badge = item.level === 'pass' ? '🟢 通过' : item.level === 'warn' ? '🟡 注意' : '🔴 待处理';
      const borderCol = item.level === 'pass' ? 'rgba(52,211,153,0.35)' : item.level === 'warn' ? 'rgba(251,191,36,0.35)' : 'rgba(244,63,94,0.45)';
      const card = document.createElement('div');
      card.className = 'exam-item-card';
      card.style.borderColor = borderCol;
      card.innerHTML = `
        <div class="exam-item-head">
          <strong>${badge} · ${esc(item.title)}</strong>
        </div>
        <div class="s-note" style="margin:6px 0 4px;color:#e2e8f0;">${esc(item.detail)}</div>
        <div class="s-note" style="margin:0;color:#93c5fd;">建议：${esc(item.fix)}</div>
      `;
      listEl.appendChild(card);
    });
  }

  const pfOpenBtn = $('#preflight-open-btn');
  if (pfOpenBtn) pfOpenBtn.addEventListener('click', async () => { $('#preflight-scrim').classList.remove('hidden'); setIgnore(false); await runAndRenderPreflight(); });
  for (const sid of ['exam-sheet-scrim', 'recorder-scrim', 'drafts-scrim', 'preflight-scrim']) {
    const sEl = document.getElementById(sid);
    if (sEl) sEl.addEventListener('click', (ev) => { if (ev.target === sEl) sEl.classList.add('hidden'); });
  }
  const pfCloseBtn = $('#preflight-close-btn');
  if (pfCloseBtn) pfCloseBtn.addEventListener('click', () => $('#preflight-scrim').classList.add('hidden'));
  const pfRerunBtn = $('#preflight-rerun-btn');
  if (pfRerunBtn) pfRerunBtn.addEventListener('click', runAndRenderPreflight);

  cue.on('exam:updated', (ov) => {
    if (ov) {
      examOverview = ov;
      if (!suppressExamRerender) renderExamModal();
    }
  });
  cue.on('recorder:state', (st) => { if (st) { recState = st; renderRecorderModal(); } });

  // ---- boot --------------------------------------------------------------
  (async function boot() {
    settings = await cue.settingsGet();
    const platformInfo = await cue.platformInfo();
    $('#s-tab-main').textContent = '🔑 模型与密钥';
    $('#byo-title').textContent = '模型服务商与密钥配置';

    // R4: shortcut hints
    const sayHintEl = document.getElementById('say-shortcut-hint');
    const assistHintEl = document.getElementById('assist-shortcut-hint');
    const lcHintEl = document.getElementById('leetcode-shortcut-hint');
    if (sayHintEl) sayHintEl.textContent = isWindows ? 'Ctrl+↵' : '⌘↵';
    if (assistHintEl) assistHintEl.textContent = isWindows ? 'Ctrl+⇧+↵' : '⌘⇧↵';
    if (lcHintEl) lcHintEl.textContent = isWindows ? 'Ctrl+H' : '⌘H';
    await refreshExamOverview();
    await refreshRecorderView();
    await refreshDrafts();
    const sayBtn = document.querySelector('.act[data-mode="say"]');
    const assistBtn = document.querySelector('.act[data-mode="assist"]');
    if (sayBtn) sayBtn.title = isWindows
      ? '针对面试官最新提问生成【1秒提纲 + 口语话术】(Ctrl+Enter)'
      : '针对面试官最新提问生成【1秒提纲 + 口语话术】(⌘↵)';
    if (assistBtn) assistBtn.title = isWindows
      ? '同时结合当前屏幕画面与近期语音对话智能辅助 (Ctrl+Shift+Enter)'
      : '同时结合当前屏幕画面与近期语音对话智能辅助 (⌘⇧↵)';

    // R6: smart tooltip
    updateSmartTooltip();
    // Fix 3: Adjust permission buttons based on actual Windows version.
    // ms-settings:privacy-screenrecorder only exists on Windows 11.
    // On Windows 10, screen capture needs no permission — so replace the button
    // with a more helpful note instead of an invalid settings link.
    if (isWindows && platformInfo.winBuild > 0 && platformInfo.winBuild < 22000) {
      const ob = OB_STEPS.find((st) => st.permissions);
      if (ob) {
        ob.buttons = (ob.buttons || []).filter((b) => !b.label.includes('屏幕'));
        ob.body = 'Windows 10 下屏幕抓题开箱即用无需额外授权，只需点击下方按钮开启<strong>麦克风权限</strong>即可使用双声道语音监听。';
      }
    }

    smartBtn.classList.toggle('on', !!settings.smart);
    const autoAnsBtn = $('#auto-answer-pill');
    if (autoAnsBtn) {
      const on = settings.autoAnswer !== false;
      autoAnsBtn.classList.toggle('on', on);
      autoAnsBtn.innerHTML = `<span>🤖 自动答:${on ? '开' : '关'}</span>`;
    }
    // Nothing can answer yet → the "Sign in with publik" prompt instead of the
    // example conversation.
    showExample();
    syncPlaceholder();
    updateSendButtonState(); // Initialize send button state

    // Fix placeholder shortcut hint to match platform
    if (isWindows) {
      placeholder.innerHTML = '输入问题追问当前屏幕或对话，或按 <span class="keycap">Ctrl</span><span class="keycap">H</span> 截屏快答 / <span class="keycap">Ctrl</span><span class="keycap">⇧</span><span class="keycap">⏎</span> 智能辅助';
    }

    applyOpacity(settings.opacity, false);

    const st = await cue.captureState();
    $('#live-dot').classList.toggle('off', !st.active);
    setSessionButton(st.active);
    if (!settings.onboarded) showOnboard();
  })();
})();
