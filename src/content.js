/*
 * Yandex Panorama Map Resizer
 * Adds a Google-Maps-style draggable divider between the panorama and the
 * bottom minimap on Yandex Maps (full panorama mode).
 *
 * How it works:
 *   Yandex lays the panorama out with two CSS rules (desktop):
 *     .panorama-player-view._collapsed { bottom: 30% | 240px }
 *     .panorama-minimap-view._expanded { height: 30% | 240px }
 *   The extension drives both through one CSS custom property and keeps them
 *   in sync while the user drags the handle. Yandex's own resize listeners
 *   then re-render the WebGL map / panorama canvases.
 */
(() => {
  'use strict';

  if (window.__ymprInjected) return;
  window.__ymprInjected = true;

  const MIN_HEIGHT = 96;      // px – never shrink the map below this
  const MIN_PANORAMA = 160;   // px – keep at least this much panorama visible
  const SYNC_INTERVAL = 400;  // ms – cheap DOM re-check for SPA transitions
  const REFRESH_DELAY = 120;  // ms – let the layout settle before nudging
  const NUDGE_DELTA = 1;      // wheel delta: a barely visible ~0.05° zoom
  const NUDGE_RESTORE_DELAY = 400; // ms – let Yandex's zoom animation finish
  const NUDGE_RETRY_DELAY = 250;   // ms – wait for the panorama canvas
  const NUDGE_RETRIES = 20;
  const KEY = {
    enabled: 'ymprEnabled',
    ratio: 'ymprRatio',           // map height / viewport height
    defaultRatio: 'ymprDefaultRatio'
  };

  const state = {
    enabled: true,
    ratio: null,
    defaultRatio: null
  };

  let minimap = null;   // .panorama-minimap-view._expanded
  let player = null;    // .panorama-player-view._collapsed
  let handle = null;    // draggable divider
  let height = 0;       // current map height, px
  let drag = null;
  let raf = 0;
  let pending = null;
  let persistTimer = 0;
  let syncTimer = 0;
  let refreshTimer = 0;
  let nudge = null;           // pending zoom-in without its zoom-out
  let nudgeRetryTimer = 0;

  /* ------------------------------------------------------------------ */
  /* settings                                                            */
  /* ------------------------------------------------------------------ */

  function storageGet(defaults) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(defaults, (data) => {
          if (chrome.runtime.lastError) resolve(defaults);
          else resolve(data);
        });
      } catch (err) {
        resolve(defaults);
      }
    });
  }

  function persist(patch) {
    try {
      chrome.storage.local.set(patch);
    } catch (err) {
      /* extension context invalidated – ignore */
    }
  }

  function schedulePersist(patch) {
    clearTimeout(persistTimer);
    persistTimer = setTimeout(() => persist(patch), 250);
  }

  async function readSettings() {
    const data = await storageGet({
      [KEY.enabled]: true,
      [KEY.ratio]: null,
      [KEY.defaultRatio]: null
    });
    state.enabled = data[KEY.enabled] !== false;
    state.ratio = Number.isFinite(data[KEY.ratio]) ? data[KEY.ratio] : null;
    state.defaultRatio = Number.isFinite(data[KEY.defaultRatio]) ? data[KEY.defaultRatio] : null;
  }

  /* ------------------------------------------------------------------ */
  /* sizing                                                              */
  /* ------------------------------------------------------------------ */

  function clampHeight(value) {
    const max = Math.max(MIN_HEIGHT, window.innerHeight - MIN_PANORAMA);
    const min = Math.min(MIN_HEIGHT, max);
    return Math.round(Math.min(Math.max(value, min), max));
  }

  function fallbackRatio() {
    if (state.defaultRatio != null) return state.defaultRatio;
    return window.innerHeight >= 800 ? 240 / window.innerHeight : 0.3;
  }

  function setHeight(value, options) {
    height = clampHeight(value);
    document.documentElement.style.setProperty('--ympr-map-height', height + 'px');
    updateA11y();
    if (options && options.persist) {
      state.ratio = height / window.innerHeight;
      schedulePersist({ [KEY.ratio]: state.ratio });
    }
  }

  function scheduleHeight(value) {
    pending = value;
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      if (pending == null) return;
      const next = pending;
      pending = null;
      if (!handle) return;
      setHeight(next);
    });
  }

  // Apply the last queued drag position immediately. Pointerup can arrive in
  // the same frame as the final pointermove, before the rAF above has run;
  // without this the saved ratio and the refresh would use a stale height.
  function flushHeight() {
    if (pending == null) return;
    const next = pending;
    pending = null;
    if (raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
    if (handle) setHeight(next);
  }

  function updateA11y() {
    if (!handle) return;
    const percent = Math.round((height / (window.innerHeight || 1)) * 100);
    handle.setAttribute('aria-valuemin', String(Math.round((MIN_HEIGHT / window.innerHeight) * 100)));
    handle.setAttribute('aria-valuemax', String(100 - Math.round((MIN_PANORAMA / window.innerHeight) * 100)));
    handle.setAttribute('aria-valuenow', String(percent));
    handle.setAttribute('aria-valuetext', 'Карта: ' + percent + '% высоты экрана');
  }

  /* ------------------------------------------------------------------ */
  /* panorama tile refresh                                               */
  /* ------------------------------------------------------------------ */

  /**
   * Yandex resizes the panorama's WebGL canvas when its container changes,
   * but it does not reload the panorama tiles for the new size: the picture
   * stays upscaled and blurry until the camera moves. A tiny wheel zoom
   * (about 0.05°, invisible in practice) followed by the opposite zoom makes
   * Yandex recompute the visible tiles at the current canvas size, and puts
   * the camera back exactly where it was.
   *
   * Requests are debounced and coalesced, because a drag or a live window
   * resize produces many intermediate sizes and one nudge is enough once
   * they settle.
   */
  function scheduleRefresh(delay = REFRESH_DELAY) {
    if (!handle) return;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      refreshTimer = 0;
      nudgePanorama();
    }, delay);
  }

  function findPanoramaCanvas() {
    if (!player) return null;
    // The minimap map canvas is nested inside the same player element; the
    // panorama canvas is the first one that does not belong to the minimap.
    for (const canvas of player.querySelectorAll('canvas')) {
      if (!minimap || !minimap.contains(canvas)) return canvas;
    }
    return null;
  }

  function dispatchZoom(canvas, deltaY) {
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    try {
      canvas.dispatchEvent(new WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        composed: true,
        deltaMode: 0,
        deltaY,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2
      }));
    } catch (err) {
      return false;
    }
    return true;
  }

  function restoreNudge() {
    if (!nudge) return;
    clearTimeout(nudge.timer);
    nudge = null;
    if (!handle) return;
    const canvas = findPanoramaCanvas();
    if (canvas) dispatchZoom(canvas, NUDGE_DELTA);
  }

  function nudgePanorama(attempt = 0) {
    if (!handle) return;

    // Still waiting for the previous zoom-out: keep it pending until the
    // size stops changing. Its zoom-out recalculates tiles at the final size.
    if (nudge) {
      clearTimeout(nudge.timer);
      nudge.timer = setTimeout(restoreNudge, NUDGE_RESTORE_DELAY);
      return;
    }

    const canvas = findPanoramaCanvas();
    if (!canvas) {
      // The panorama player is created after its wrapper elements.
      if (attempt < NUDGE_RETRIES) {
        clearTimeout(nudgeRetryTimer);
        nudgeRetryTimer = setTimeout(() => nudgePanorama(attempt + 1), NUDGE_RETRY_DELAY);
      }
      return;
    }

    if (!dispatchZoom(canvas, -NUDGE_DELTA)) return;
    nudge = {
      timer: setTimeout(restoreNudge, NUDGE_RESTORE_DELAY)
    };
  }

  /* ------------------------------------------------------------------ */
  /* DOM plumbing                                                        */
  /* ------------------------------------------------------------------ */

  function findTargets() {
    const mm = document.querySelector('.panorama-minimap-view._expanded');
    const pv = document.querySelector('.panorama-player-view._collapsed');
    if (!mm || !pv || !mm.isConnected || !pv.isConnected) return null;
    if (!pv.contains(mm)) return null;
    return { minimap: mm, player: pv };
  }

  function createHandle() {
    handle = document.createElement('div');
    handle.className = 'ympr-handle';
    handle.setAttribute('role', 'separator');
    handle.setAttribute('aria-orientation', 'horizontal');
    handle.setAttribute('aria-label', 'Высота карты в режиме панорамы');
    handle.setAttribute('title', 'Потяните, чтобы изменить высоту карты. Двойной клик или Home — сброс.');
    handle.tabIndex = 0;

    const hit = document.createElement('div');
    hit.className = 'ympr-handle__hit';

    const grip = document.createElement('span');
    grip.className = 'ympr-handle__grip';
    grip.setAttribute('aria-hidden', 'true');

    handle.append(hit, grip);
    handle.addEventListener('pointerdown', onPointerDown);
    handle.addEventListener('keydown', onKeyDown);
    handle.addEventListener('dblclick', onDoubleClick);
    document.body.appendChild(handle);
  }

  function teardown() {
    document.documentElement.classList.remove('ympr-on');
    document.documentElement.style.removeProperty('--ympr-map-height');
    if (drag) stopDrag();
    restoreNudge();
    clearTimeout(refreshTimer);
    refreshTimer = 0;
    clearTimeout(nudgeRetryTimer);
    nudgeRetryTimer = 0;
    if (handle) {
      handle.remove();
      handle = null;
    }
    minimap = null;
    player = null;
    height = 0;
  }

  function sync() {
    if (!state.enabled) {
      teardown();
      return;
    }

    const targets = findTargets();
    if (!targets) {
      teardown();
      return;
    }

    const isNewInstance = targets.minimap !== minimap;
    minimap = targets.minimap;
    player = targets.player;

    if (!handle) createHandle();
    document.documentElement.classList.add('ympr-on');

    if (isNewInstance) {
      if (state.ratio == null) {
        const measured = minimap.getBoundingClientRect().height / (window.innerHeight || 1);
        const ratio = measured > 0.05 && measured < 0.9 ? measured : fallbackRatio();
        state.ratio = ratio;
        if (state.defaultRatio == null) {
          state.defaultRatio = ratio;
          persist({ [KEY.defaultRatio]: ratio });
        }
        persist({ [KEY.ratio]: ratio });
      }
      setHeight(window.innerHeight * state.ratio);
      scheduleRefresh();
    } else if (!height) {
      setHeight(window.innerHeight * (state.ratio ?? fallbackRatio()));
      scheduleRefresh();
    }
  }

  /* ------------------------------------------------------------------ */
  /* dragging                                                            */
  /* ------------------------------------------------------------------ */

  function onPointerDown(event) {
    if (event.button !== 0 || drag) return;
    event.preventDefault();
    event.stopPropagation();

    drag = {
      id: event.pointerId,
      startY: event.clientY,
      startHeight: height,
      moved: false
    };

    if (handle) {
      handle.classList.add('_dragging');
      try {
        handle.setPointerCapture(event.pointerId);
      } catch (err) {
        /* ignore */
      }
    }
    document.documentElement.classList.add('ympr-dragging');

    window.addEventListener('pointermove', onPointerMove, { passive: false });
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    window.addEventListener('blur', onPointerUp);
  }

  function onPointerMove(event) {
    if (!drag || event.pointerId !== drag.id) return;
    event.preventDefault();
    const next = drag.startHeight + (drag.startY - event.clientY);
    if (Math.abs(next - drag.startHeight) > 1) drag.moved = true;
    scheduleHeight(next);
  }

  function onPointerUp(event) {
    if (!drag) return;
    if (event && event.pointerId != null && event.pointerId !== drag.id) return;
    stopDrag();
  }

  function stopDrag() {
    if (!drag) return;
    const { id, moved } = drag;
    drag = null;

    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerUp);
    window.removeEventListener('pointercancel', onPointerUp);
    window.removeEventListener('blur', onPointerUp);

    if (handle) {
      handle.classList.remove('_dragging');
      try {
        handle.releasePointerCapture(id);
      } catch (err) {
        /* ignore */
      }
    }
    document.documentElement.classList.remove('ympr-dragging');

    flushHeight();

    if (moved && height > 0) {
      state.ratio = height / window.innerHeight;
      persist({ [KEY.ratio]: state.ratio });
      scheduleRefresh(0);
    }
  }

  function onDoubleClick(event) {
    event.preventDefault();
    event.stopPropagation();
    resetToDefault();
  }

  function resetToDefault() {
    const ratio = fallbackRatio();
    state.ratio = ratio;
    if (handle) {
      setHeight(window.innerHeight * ratio);
      scheduleRefresh(0);
    }
    persist({ [KEY.ratio]: ratio });
  }

  function onKeyDown(event) {
    let next = null;
    const step = event.shiftKey ? 64 : 16;
    switch (event.key) {
      case 'ArrowUp':
        next = height - step; // move the divider up -> panorama grows
        break;
      case 'ArrowDown':
        next = height + step;
        break;
      case 'PageUp':
        next = height - window.innerHeight * 0.1;
        break;
      case 'PageDown':
        next = height + window.innerHeight * 0.1;
        break;
      case 'Home':
        next = window.innerHeight * fallbackRatio();
        break;
      case 'End':
        next = window.innerHeight - MIN_PANORAMA;
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    setHeight(next, { persist: true });
    scheduleRefresh(0);
  }

  /* ------------------------------------------------------------------ */
  /* lifecycle                                                           */
  /* ------------------------------------------------------------------ */

  function onViewportResize() {
    if (drag || !handle) return;
    if (state.ratio == null) return;
    setHeight(window.innerHeight * state.ratio);
    // After a browser-window resize the panorama canvas has a new size but
    // still shows tiles chosen for the old one, so refresh them too.
    scheduleRefresh();
  }

  function onStorageChanged(changes, area) {
    if (area !== 'local') return;

    if (Object.prototype.hasOwnProperty.call(changes, KEY.enabled)) {
      state.enabled = changes[KEY.enabled].newValue !== false;
      sync();
    }

    if (Object.prototype.hasOwnProperty.call(changes, KEY.ratio) && !drag) {
      const next = changes[KEY.ratio].newValue;
      if (Number.isFinite(next) && Math.abs(next - (state.ratio ?? -1)) > 0.001) {
        state.ratio = next;
        if (handle) {
          setHeight(window.innerHeight * next);
          scheduleRefresh(0);
        }
      }
    }
  }

  function onMessage(message, _sender, sendResponse) {
    if (!message || typeof message.type !== 'string') return false;
    switch (message.type) {
      case 'ympr:reset':
        resetToDefault();
        sendResponse({ ok: true });
        break;
      case 'ympr:status':
        sendResponse({ active: Boolean(handle), height, ratio: state.ratio });
        break;
      default:
        return false;
    }
    return false;
  }

  async function init() {
    // Remove leftovers from a previous injection (e.g. extension reloaded).
    document.documentElement.classList.remove('ympr-on');
    document.documentElement.style.removeProperty('--ympr-map-height');
    document.querySelectorAll('.ympr-handle').forEach((node) => node.remove());

    await readSettings();
    sync();

    chrome.storage.onChanged.addListener(onStorageChanged);
    chrome.runtime.onMessage.addListener(onMessage);
    window.addEventListener('resize', onViewportResize);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) sync();
    });

    syncTimer = setInterval(sync, SYNC_INTERVAL);
    window.addEventListener('pagehide', () => clearInterval(syncTimer), { once: true });
  }

  init();
})();
