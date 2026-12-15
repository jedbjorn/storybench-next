/* The deck's behaviour: one state (slide + place within the slide) that the audience controls, the
   presenter window, the keyboard and any recording all go through. No dependencies; runs from file://.

   Markup it expects (build.py writes it):
     .slide[id][data-title]              one per slide; the rest are hidden
     [data-tabset]                       a set of panels inside a slide: [role=tab][aria-controls] + panels,
                                         optional [data-tab-prev] [data-tab-next] [data-tab-counter] [data-enlarge]
     [data-story]                        a diagram whose [data-step="n"] parts appear stage by stage;
     [data-story-controls]               optional stage buttons [data-story-stage="n"] and [data-story-replay]
     .draw                               an SVG stroke that draws over its own length
   Timing comes from <html data-delay data-draw data-gap data-video-delay> in milliseconds:
     stage n (from 0) starts at delay + n * (draw + gap).
   window.Deck is the same state for tools: go(), sub(), select(), state(), inventory(), finish(). */
(() => {
  'use strict';
  const root = document.documentElement;
  const ms = (name, fallback) => {
    const value = Number(root.dataset[name]);
    return Number.isFinite(value) && value >= 0 ? value : fallback;
  };
  const timing = {delay: ms('delay', 1000), draw: ms('draw', 1000), gap: ms('gap', 1000), video: ms('videoDelay', 1000)};
  const linearKeys = root.dataset.keys === 'linear';
  const deckName = root.dataset.deck || '';
  const $ = id => document.getElementById(id);
  const slides = [...document.querySelectorAll('.slide')];
  if (!slides.length) return;
  const links = [...document.querySelectorAll('[data-go]')];
  const previous = $('previous'), next = $('next'), fullscreen = $('fullscreen-toggle');
  const announcer = $('slide-announcement');
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const pad = n => String(n).padStart(2, '0');
  const clamp = (n, low, high) => Math.max(low, Math.min(high, n));
  const say = text => { if (announcer) announcer.textContent = text; };

  function entry() {
    const [id, sub] = decodeURIComponent(location.hash.slice(1)).split('/');
    const index = slides.findIndex(slide => slide.id === id);
    return {index, sub: Number.parseInt(sub, 10)};
  }
  const arrival = entry();
  let current = Math.max(0, arrival.index);
  let autoplayTimer = null;
  let presenterWindow = null;
  const presenterChannel = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
  const subs = new Map();      // slide -> the one set of places within it (stages or tabs)
  const stories = new Map();   // slide -> every staged diagram on it

  // ---- video: one visible clip at a time, started after a short arrival delay -------------------
  const visibleVideo = () => [...slides[current].querySelectorAll('video')].find(video => !video.closest('[hidden]'));
  const isActiveVideo = video => !document.hidden && slides[current].contains(video) && !video.closest('[hidden]');
  const pauseVideos = container => container.querySelectorAll('video').forEach(video => video.pause());
  function cancelAutoplay() { clearTimeout(autoplayTimer); autoplayTimer = null; }
  function scheduleAutoplay() {
    cancelAutoplay();
    const video = visibleVideo();
    if (!video || !video.paused || video.dataset.autoplay === 'off' || root.dataset.capture !== undefined) return;
    autoplayTimer = setTimeout(() => {
      autoplayTimer = null;
      if (!isActiveVideo(video)) return;
      video.muted = true;
      video.playsInline = true;
      // Navigation can change while the browser prepares the media; native controls remain if it declines.
      video.play().then(() => { if (!isActiveVideo(video)) video.pause(); }).catch(() => {});
    }, timing.video);
  }

  // ---- presenter window ---------------------------------------------------------------------------
  function state() {
    const slide = slides[current];
    const sub = subs.get(slide);
    const video = visibleVideo();
    return {
      index: current, count: slides.length, id: slide.id, title: slide.dataset.title,
      sub: sub ? {index: sub.index(), count: sub.count, labels: sub.labels(), kind: sub.kind} : null,
      video: video ? {label: video.getAttribute('aria-label') || '', paused: video.paused, time: video.currentTime} : null
    };
  }
  function publish(error = '') {
    if (!presenterWindow || presenterWindow.closed) return;
    const slide = slides[current];
    const now = state();
    presenterWindow.postMessage({type: 'deck-presenter-state', channel: presenterChannel, state: {
      index: now.index, slides: slides.map(item => item.dataset.title),
      minutes: slides.map(item => Number(item.dataset.minutes) || 0),
      notes: slide.querySelector('.speaker-notes')?.innerHTML || '', subnav: now.sub, error,
      video: now.video ? {label: now.video.label, paused: now.video.paused} : null
    }}, '*');
  }
  function openPresenter() {
    const status = $('presenter-status');
    if (presenterWindow && !presenterWindow.closed) { presenterWindow.focus(); publish(); return; }
    const url = new URL('presenter.html', location.href);
    url.hash = presenterChannel;
    presenterWindow = window.open(url.href, `deck-presenter-${presenterChannel}`, 'popup,width=1100,height=850');
    if (status) {
      status.hidden = !!presenterWindow;
      status.textContent = presenterWindow ? '' : 'Allow pop-ups for this presentation, then click Presenter again.';
    }
  }
  window.addEventListener('message', event => {
    // file:// origins are opaque, so identity is the window we opened plus the token we gave it.
    if (!presenterWindow || event.source !== presenterWindow || event.data?.channel !== presenterChannel) return;
    const {type, command, index} = event.data;
    if (type === 'deck-presenter-ping') {
      presenterWindow.postMessage({type: 'deck-presenter-pong', channel: presenterChannel}, '*');
      return;
    }
    if (type === 'deck-presenter-ready') { publish(); return; }
    if (type !== 'deck-presenter-command') return;
    if (command === 'previous') showSlide(current - 1);
    else if (command === 'next') showSlide(current + 1);
    else if (command === 'first') showSlide(0);
    else if (command === 'last') showSlide(slides.length - 1);
    else if (command === 'goto' && Number.isInteger(index)) showSlide(index);
    else if (command === 'sub-previous' || command === 'sub-next') moveWithin(command === 'sub-next' ? 1 : -1);
    else if (command === 'video-toggle' || command === 'video-restart') {
      const video = visibleVideo();
      if (video) {
        cancelAutoplay();
        if (command === 'video-restart') video.currentTime = 0;
        if (command === 'video-toggle' && !video.paused) video.pause();
        else video.play().catch(() => publish('Use the video controls in the audience window to start playback.'));
      }
    }
    publish();
  });
  window.addEventListener('pagehide', () => {
    if (presenterWindow && !presenterWindow.closed) presenterWindow.postMessage({type: 'deck-presenter-closed', channel: presenterChannel}, '*');
  });

  // ---- diagrams: each stroke draws over its own length --------------------------------------------
  function measure(scope) {
    scope.querySelectorAll('.draw').forEach(stroke => {
      if (stroke.dataset.measured) return;
      const parts = typeof stroke.getTotalLength === 'function' ? [stroke]
        : [...stroke.querySelectorAll('path,rect,circle,ellipse,line,polyline,polygon')];
      parts.forEach(part => {
        let length = 0;
        try { length = part.getTotalLength(); } catch { /* not rendered yet */ }
        if (!(length > 0)) return;
        part.style.setProperty('--len', String(Math.ceil(length) + 1));
        part.classList.add('draw');
        part.dataset.measured = stroke.dataset.measured = '1';
      });
      // A group cannot be dashed; its drawing elements carry the class instead.
      if (parts[0] !== stroke && stroke.dataset.measured) stroke.classList.remove('draw');
    });
  }

  document.querySelectorAll('[data-story]').forEach(diagram => {
    const slide = diagram.closest('.slide');
    const steps = [...diagram.querySelectorAll('[data-step]')];
    const count = Math.max(1, Number(diagram.dataset.stages) || 0, ...steps.map(step => Number(step.dataset.step) || 0));
    const controls = slide.querySelector(`[data-story-controls="${diagram.dataset.story}"]`);
    const buttons = controls ? [...controls.querySelectorAll('[data-story-stage]')] : [];
    const status = controls?.querySelector('.story-status');
    let stage = count, timer = null, due = 0, remaining = 0, nextStage = null;
    function setStage(value, pending = false) {
      stage = clamp(value, 1, count);
      // "0" during the opening pause: nothing drawn yet, stage 1 still selected in the controls.
      diagram.dataset.stage = pending ? '0' : String(stage);
      steps.forEach(step => step.classList.toggle('is-on', !pending && Number(step.dataset.step) <= stage));
      buttons.forEach(button => button.setAttribute('aria-pressed', String(Number(button.dataset.storyStage) === stage)));
      if (status && buttons[stage - 1]) status.textContent = `Stage ${stage} of ${count}: ${label(buttons[stage - 1])}`;
      publish();
    }
    function pause() {
      if (timer === null) return;
      clearTimeout(timer); timer = null;
      remaining = Math.max(0, due - performance.now());
    }
    function stop() { pause(); nextStage = null; }
    function resume() {
      if (timer !== null || nextStage === null || document.hidden) return;
      due = performance.now() + remaining;
      timer = setTimeout(() => {
        timer = null;
        setStage(nextStage);
        nextStage = nextStage < count ? nextStage + 1 : null;
        remaining = timing.draw + timing.gap;
        resume();
      }, remaining);
    }
    function start() {
      stop();
      if (reducedMotion.matches || root.dataset.settled !== undefined) { setStage(count); return; }
      setStage(1, true);
      diagram.getBoundingClientRect();   // apply the empty state before the first stage transitions in
      nextStage = 1;
      remaining = timing.delay;
      resume();
    }
    const story = {start, stop, pause, resume, finish() { stop(); setStage(count); }};
    stories.set(slide, [...(stories.get(slide) || []), story]);
    buttons.forEach(button => button.addEventListener('click', () => { stop(); setStage(Number(button.dataset.storyStage)); }));
    controls?.querySelector('[data-story-replay]')?.addEventListener('click', start);
    if (buttons.length && !subs.has(slide)) {
      subs.set(slide, {
        kind: 'stages', count, index: () => stage - 1, labels: () => buttons.map(label),
        select(index, focus) {
          stop(); setStage(index + 1);
          if (focus) buttons[stage - 1]?.focus({preventScroll: true});
        }
      });
    }
    setStage(count);
  });

  function label(control) {
    return control.textContent.trim().replace(/^\d+\s*/, '').replace(/\s+/g, ' ');
  }

  // ---- tab sets: galleries and tabbed media -------------------------------------------------------
  document.querySelectorAll('[data-tabset]').forEach(set => {
    const slide = set.closest('.slide');
    const tabs = [...set.querySelectorAll('[role="tab"]')];
    if (!tabs.length) return;
    const panels = tabs.map(tab => $(tab.getAttribute('aria-controls')));
    const before = set.querySelector('[data-tab-prev]'), after = set.querySelector('[data-tab-next]');
    const counter = set.querySelector('[data-tab-counter]'), enlarge = set.querySelector('[data-enlarge]');
    let selected = Math.max(0, tabs.findIndex(tab => tab.getAttribute('aria-selected') === 'true'));
    function select(index, focus = false) {
      const target = clamp(index, 0, tabs.length - 1);
      const changed = target !== selected;
      if (changed && slides[current] === slide) cancelAutoplay();
      selected = target;
      tabs.forEach((tab, i) => {
        tab.setAttribute('aria-selected', String(i === selected));
        tab.tabIndex = i === selected ? 0 : -1;
        if (panels[i]) {
          panels[i].hidden = i !== selected;
          if (i !== selected) pauseVideos(panels[i]);
        }
      });
      if (before) before.disabled = selected === 0;
      if (after) after.disabled = selected === tabs.length - 1;
      if (counter) counter.textContent = `${pad(selected + 1)} / ${pad(tabs.length)}`;
      if (focus) tabs[selected].focus({preventScroll: true});
      if (changed && slides[current] === slide) scheduleAutoplay();
      publish();
    }
    tabs.forEach((tab, index) => {
      tab.addEventListener('click', () => select(index));
      tab.addEventListener('keydown', event => {
        if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
        let target;
        if (event.key === 'ArrowRight') target = (index + 1) % tabs.length;
        else if (event.key === 'ArrowLeft') target = (index - 1 + tabs.length) % tabs.length;
        else if (event.key === 'Home') target = 0;
        else if (event.key === 'End') target = tabs.length - 1;
        if (target !== undefined) { event.preventDefault(); event.stopPropagation(); select(target, true); }
      });
    });
    before?.addEventListener('click', () => select(selected - 1));
    after?.addEventListener('click', () => select(selected + 1));
    if (enlarge) {
      const sample = set.querySelector('video');
      enlarge.hidden = !sample || (!document.fullscreenEnabled && !sample.webkitEnterFullscreen);
      enlarge.addEventListener('click', async () => {
        const video = panels[selected]?.querySelector('video');
        if (!video) return;
        try {
          if (document.fullscreenEnabled && video.requestFullscreen) await video.requestFullscreen();
          else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
        } catch { say('Video fullscreen is unavailable in this browser.'); }
      });
    }
    if (!subs.has(slide)) subs.set(slide, {kind: 'tabs', count: tabs.length, index: () => selected, labels: () => tabs.map(label), select});
    select(selected);
  });

  // ---- the one transition -------------------------------------------------------------------------
  function showSlide(index, {updateHash = true, announce = true} = {}) {
    const target = clamp(index, 0, slides.length - 1);
    const outgoing = slides[current];
    const changed = slides[target] !== outgoing;
    const focusWasInside = outgoing.contains(document.activeElement);
    if (changed) {
      cancelAutoplay(); pauseVideos(outgoing);
      stories.forEach(list => list.forEach(story => story.stop()));
    }
    current = target;
    const slide = slides[current];
    slides.forEach((item, i) => {
      item.hidden = i !== current;
      item.classList.toggle('is-active', i === current);
    });
    links.forEach(link => {
      if (Number(link.dataset.go) === current) link.setAttribute('aria-current', 'step');
      else link.removeAttribute('aria-current');
    });
    if (previous) previous.disabled = current === 0;
    if (next) next.disabled = current === slides.length - 1;
    const counter = $('slide-counter'), fill = $('progress-fill'), track = document.querySelector('.progress-track');
    if (counter) counter.innerHTML = `${pad(current + 1)} <span>/ ${pad(slides.length)}</span>`;
    if (fill) fill.style.width = `${(current + 1) / slides.length * 100}%`;
    if (track) { track.setAttribute('aria-valuenow', String(current + 1)); track.setAttribute('aria-valuemax', String(slides.length)); }
    if (updateHash && location.hash !== `#${slide.id}`) {
      try { history.replaceState(null, '', `#${slide.id}`); } catch { /* some local-file browsers restrict history */ }
    }
    document.title = deckName ? `${slide.dataset.title} · ${deckName}` : slide.dataset.title;
    measure(slide);
    publish();
    if (announce) say(`Slide ${current + 1} of ${slides.length}: ${slide.dataset.title}`);
    if (focusWasInside && changed) $('presentation')?.focus({preventScroll: true});
    window.scrollTo({top: 0, behavior: 'instant'});
    if (changed || !announce) {
      scheduleAutoplay();
      stories.get(slide)?.forEach(story => story.start());
    }
  }

  function moveWithin(direction) {
    const sub = subs.get(slides[current]);
    if (!sub) return false;
    sub.select(clamp(sub.index() + direction, 0, sub.count - 1), true);
    return true;
  }
  // A clicker has one "forward": walk the places within a slide, then go to the next slide.
  function step(direction) {
    const sub = subs.get(slides[current]);
    const at = sub ? sub.index() : 0;
    if (sub && at + direction >= 0 && at + direction < sub.count) { sub.select(at + direction, false); return; }
    const target = current + direction;
    if (target < 0 || target >= slides.length) return;
    showSlide(target);
    // Arrive at the near end: the last place when stepping back, the first clip when stepping forward.
    // (A staged diagram stepping forward is left alone: it is building from its first stage.)
    const arrived = subs.get(slides[current]);
    if (arrived && direction < 0) arrived.select(arrived.count - 1, false);
    else if (arrived && arrived.kind === 'tabs') arrived.select(0, false);
  }

  links.forEach(link => link.addEventListener('click', event => { event.preventDefault(); showSlide(Number(link.dataset.go)); }));
  document.querySelector('.brand')?.addEventListener('click', event => { event.preventDefault(); showSlide(0); });
  previous?.addEventListener('click', () => showSlide(current - 1));
  next?.addEventListener('click', () => showSlide(current + 1));
  $('notes-toggle')?.addEventListener('click', openPresenter);

  // Capture phase: decide navigation before a focused video or tab consumes the key, and only once.
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.target.closest?.('input,textarea,select,[contenteditable=""],[contenteditable="true"]') || event.target.isContentEditable) return;
    const key = event.key;
    let handled = false;
    if (key === 'PageDown' || key === 'PageUp') { step(key === 'PageDown' ? 1 : -1); handled = true; }
    else if (linearKeys && (key === 'ArrowRight' || key === 'ArrowDown' || key === 'ArrowLeft' || key === 'ArrowUp')) {
      step(key === 'ArrowRight' || key === 'ArrowDown' ? 1 : -1); handled = true;
    }
    else if (key === 'ArrowDown' || key === 'ArrowUp') { showSlide(current + (key === 'ArrowDown' ? 1 : -1)); handled = true; }
    else if (key === 'ArrowRight' || key === 'ArrowLeft') handled = moveWithin(key === 'ArrowRight' ? 1 : -1);
    if (handled) {
      event.preventDefault(); event.stopPropagation();
      if (document.fullscreenElement?.tagName === 'VIDEO') document.exitFullscreen().catch(() => {});
      return;
    }
    if (key.toLowerCase() === 'n' && $('notes-toggle')) { event.preventDefault(); openPresenter(); return; }
    if (event.target.closest?.('video,[role="tablist"]')) return;   // Home/End stay with the focused control
    if (key === 'Home') { event.preventDefault(); showSlide(0); }
    else if (key === 'End') { event.preventDefault(); showSlide(slides.length - 1); }
  }, {capture: true});

  document.querySelectorAll('video').forEach(video => {
    video.muted = true;
    video.playsInline = true;
    video.addEventListener('pointerdown', cancelAutoplay);   // a manual play, pause or seek wins over autoplay
    video.addEventListener('keydown', cancelAutoplay);
    ['play', 'pause', 'ended'].forEach(type => video.addEventListener(type, () => publish()));
    video.addEventListener('play', () => {
      if (!isActiveVideo(video)) { video.pause(); return; }
      cancelAutoplay();
      document.querySelectorAll('video').forEach(other => { if (other !== video) other.pause(); });
    });
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      cancelAutoplay(); pauseVideos(document);
      stories.forEach(list => list.forEach(story => story.pause()));
    } else stories.get(slides[current])?.forEach(story => story.resume());
  });
  reducedMotion.addEventListener('change', () => {
    if (reducedMotion.matches) stories.forEach(list => list.forEach(story => story.finish()));
  });
  if (fullscreen) {
    fullscreen.hidden = !document.fullscreenEnabled;
    fullscreen.addEventListener('click', async () => {
      try {
        if (document.fullscreenElement) await document.exitFullscreen();
        else await root.requestFullscreen();
      } catch { say('Fullscreen is unavailable in this browser.'); }
    });
    document.addEventListener('fullscreenchange', () => {
      fullscreen.setAttribute('aria-label', document.fullscreenElement ? 'Exit fullscreen' : 'Enter fullscreen');
    });
  }
  window.addEventListener('hashchange', () => {
    const {index, sub} = entry();
    if (index < 0) return;
    showSlide(index, {updateHash: false});
    if (sub > 0) subs.get(slides[current])?.select(sub - 1, false);
  });

  // The same state, for the checking and recording tools and for custom slides.
  window.Deck = {
    timing,
    go(index, sub) {
      showSlide(typeof index === 'string' ? slides.findIndex(slide => slide.id === index) : index);
      if (Number.isInteger(sub)) subs.get(slides[current])?.select(sub, false);
      return state();
    },
    sub: moveWithin, step, state,
    select(index) { subs.get(slides[current])?.select(index, false); return state(); },
    finish() { stories.get(slides[current])?.forEach(story => story.finish()); return state(); },
    replay() { stories.get(slides[current])?.forEach(story => story.start()); },
    inventory: () => slides.map((slide, index) => {
      const sub = subs.get(slide);
      return {index, id: slide.id, title: slide.dataset.title, layout: slide.dataset.layout || '',
        sub: sub ? {kind: sub.kind, count: sub.count, labels: sub.labels()} : null,
        videos: slide.querySelectorAll('video').length, notes: !!slide.querySelector('.speaker-notes')?.textContent.trim()};
    }),
    openPresenter
  };

  showSlide(current, {announce: false});
  if (arrival.sub > 0) subs.get(slides[current])?.select(arrival.sub - 1, false);
})();
