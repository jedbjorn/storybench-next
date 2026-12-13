/* The notes window. It keeps no slide number of its own: the audience window is the authority and
   sends its state; this window sends back named commands. Messages are accepted only from the window
   that opened this one, carrying the token it put in this window's address. */
(() => {
  'use strict';
  const channel = location.hash.slice(1);
  const audience = window.opener;
  const COMMANDS = {ArrowUp: 'previous', ArrowDown: 'next', ArrowLeft: 'sub-previous', ArrowRight: 'sub-next',
    PageUp: 'previous', PageDown: 'next', Home: 'first', End: 'last', ' ': 'video-toggle'};
  let state = null;
  let connected = false;
  let lastSeen = Date.now();
  let startedAt = null;
  const $ = id => document.getElementById(id);
  const connection = $('connection');
  const select = $('slide-select');
  const timer = $('timer');
  function send(command, index) {
    if (!audience || audience.closed || !connected) return;
    audience.postMessage({type: 'deck-presenter-command', channel, command, index}, '*');
  }
  function disconnect() {
    connected = false;
    connection.textContent = 'Presentation disconnected. Reopen Presenter from the original presentation.';
    document.querySelectorAll('button[data-command],select').forEach(control => { control.disabled = true; });
  }
  window.addEventListener('message', event => {
    if (event.source !== audience || event.data?.channel !== channel) return;
    if (event.data.type === 'deck-presenter-closed') { disconnect(); return; }
    if (event.data.type === 'deck-presenter-pong') {
      lastSeen = Date.now();
      if (!connected) audience.postMessage({type: 'deck-presenter-ready', channel}, '*');
      return;
    }
    if (event.data.type !== 'deck-presenter-state') return;
    const incoming = event.data.state;
    if (!incoming || !Array.isArray(incoming.slides) || !Number.isInteger(incoming.index)) return;
    if (incoming.index < 0 || incoming.index >= incoming.slides.length) return;
    lastSeen = Date.now();
    connected = true;
    connection.textContent = incoming.error || 'Connected · notes appear only in this window.';
    if (!select.options.length) incoming.slides.forEach((title, index) => select.add(new Option(`${index + 1}. ${title}`, index)));
    select.disabled = false;
    select.value = incoming.index;
    const minutes = incoming.minutes?.[incoming.index];
    $('counter').textContent = `${incoming.index + 1} / ${incoming.slides.length}${minutes ? ` · about ${minutes} min` : ''}`;
    $('slide-title').textContent = incoming.slides[incoming.index];
    if (!state || state.index !== incoming.index) {
      // The notes are this deck's own markup, sent by the window that opened this one.
      $('notes').innerHTML = incoming.notes || '<p>No notes for this slide.</p>';
      window.scrollTo({top: 0, behavior: 'instant'});
      if (state && startedAt === null) startedAt = Date.now();
    }
    $('next-title').textContent = incoming.slides[incoming.index + 1] || 'End of presentation';
    $('previous').disabled = incoming.index === 0;
    $('next').disabled = incoming.index === incoming.slides.length - 1;
    $('subnav-card').hidden = !incoming.subnav;
    if (incoming.subnav) {
      const sub = incoming.subnav;
      $('subnav-label').textContent = `${sub.index + 1} / ${sub.count} · ${sub.labels[sub.index] || ''}`;
      $('sub-previous').disabled = sub.index === 0;
      $('sub-next').disabled = sub.index === sub.count - 1;
    }
    $('video-card').hidden = !incoming.video;
    if (incoming.video) {
      $('video-label').textContent = incoming.video.label;
      document.querySelectorAll('#video-card button').forEach(button => { button.disabled = false; });
      $('video-toggle').textContent = incoming.video.paused ? 'Play' : 'Pause';
    }
    state = incoming;
  });
  document.querySelectorAll('[data-command]').forEach(button => button.addEventListener('click', () => send(button.dataset.command)));
  select.addEventListener('change', () => send('goto', Number(select.value)));
  timer.addEventListener('click', () => { startedAt = Date.now(); });
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.target.closest('input,textarea,select,[contenteditable="true"]')) return;
    const command = COMMANDS[event.key];
    if (!command) return;
    event.preventDefault();
    send(command);
  });
  setInterval(() => {
    const seconds = startedAt === null ? 0 : Math.floor((Date.now() - startedAt) / 1000);
    timer.textContent = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
  }, 500);
  if (!audience || audience.closed || !channel) { disconnect(); return; }
  audience.postMessage({type: 'deck-presenter-ready', channel}, '*');
  const check = setInterval(() => {
    if (audience.closed) { disconnect(); clearInterval(check); return; }
    audience.postMessage({type: 'deck-presenter-ping', channel}, '*');
    if (Date.now() - lastSeen > 5000) disconnect();
  }, 1000);
})();
