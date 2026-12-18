(() => {
  'use strict';

  const HIDDEN_KEY = 'dailyPlanWidgetHidden';
  const COLLAPSED_KEY = 'dailyPlanWidgetCollapsed';
  const POSITION_KEY = 'dailyPlanWidgetPosition';
  const EDGE = 8;
  const esc = value => String(value || '').replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char]);
  const today = () => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  };
  const TASK_STATE_RE = /^(\s*(?:(?:[-*+•]|\d+[.)、])\s+)?)\[([ xX])\]/;
  const LIST_ITEM_RE = /^(\s*)([-*+•]|\d+[.)、])\s+(.*)$/;
  const DISPLAY_TASK_RE = /^\s*(?:(?:[-*+•]|\d+[.)、])\s+)?\[[ xX]\]\s*/;
  const DISPLAY_LIST_RE = /^\s*(?:[-*+•]|\d+[.)、])\s+/;

  function splitSourceLines(text) {
    const parts = String(text || '').split(/(\r\n|\n|\r)/);
    const lines = [];
    for (let index = 0; index < parts.length; index += 2) {
      lines.push({ index: index / 2, text: parts[index] || '' });
    }
    return lines;
  }

  function isTaskDone(line) {
    const match = line.match(TASK_STATE_RE);
    return Boolean(match && match[2].toLowerCase() === 'x');
  }

  function taskLabel(line) {
    const label = line.replace(DISPLAY_TASK_RE, '').replace(DISPLAY_LIST_RE, '').trim();
    return label || line.trim();
  }

  function setTaskDone(line, done) {
    const mark = done ? 'x' : ' ';
    const task = line.match(TASK_STATE_RE);
    if (task) return `${task[1]}[${mark}]${line.slice(task[0].length)}`;
    const item = line.match(LIST_ITEM_RE);
    if (item) {
      const bullet = item[2] === '•' ? '-' : item[2];
      return `${item[1]}${bullet} [${mark}] ${item[3]}`;
    }
    const indent = line.match(/^\s*/)?.[0] || '';
    return `${indent}- [${mark}] ${line.slice(indent.length)}`;
  }

  function updateTaskLine(text, targetIndex, done) {
    const parts = String(text || '').split(/(\r\n|\n|\r)/);
    const offset = targetIndex * 2;
    if (offset >= parts.length) return text;
    parts[offset] = setTaskDone(parts[offset] || '', done);
    return parts.join('');
  }

  function init() {
    if (document.getElementById('daily-plan-widget')) return;
    const widget = document.createElement('aside');
    widget.id = 'daily-plan-widget';
    widget.className = 'daily-plan-widget';
    widget.setAttribute('aria-label', '今日计划');
    document.body.append(widget);
    let currentDate = today();
    let content = '';
    let editing = false;
    let saving = false;
    let pendingRefresh = false;
    let refreshVersion = 0;
    let saveError = '';
    let collapsed = localStorage.getItem(COLLAPSED_KEY) === '1';

    function readPosition() {
      try {
        const saved = JSON.parse(localStorage.getItem(POSITION_KEY) || 'null');
        if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
          return { x: Math.round(saved.x), y: Math.round(saved.y) };
        }
      } catch {}
      return null;
    }

    function setPosition(x, y, persist) {
      const rect = widget.getBoundingClientRect();
      const maxX = Math.max(EDGE, window.innerWidth - rect.width - EDGE);
      const maxY = Math.max(EDGE, window.innerHeight - rect.height - EDGE);
      const left = Math.round(Math.min(maxX, Math.max(EDGE, x)));
      const top = Math.round(Math.min(maxY, Math.max(EDGE, y)));
      widget.style.left = `${left}px`;
      widget.style.top = `${top}px`;
      widget.style.right = 'auto';
      widget.style.bottom = 'auto';
      if (persist) {
        try { localStorage.setItem(POSITION_KEY, JSON.stringify({ x: left, y: top })); } catch {}
      }
      return { x: left, y: top };
    }

    function currentPosition() {
      const rect = widget.getBoundingClientRect();
      return { x: rect.left, y: rect.top };
    }

    function restorePosition() {
      if (widget.classList.contains('is-hidden')) return;
      const saved = readPosition();
      if (saved) setPosition(saved.x, saved.y, false);
    }

    function installDrag(header) {
      header.tabIndex = 0;
      header.setAttribute('aria-label', '今日安排标题栏，可拖动或使用方向键调整位置');
      header.title = '拖动调整位置';
      header.addEventListener('keydown', event => {
        if (event.target !== header) return;
        const step = event.shiftKey ? 24 : 8;
        const delta = {
          ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step]
        }[event.key];
        if (!delta) return;
        event.preventDefault();
        const position = currentPosition();
        setPosition(position.x + delta[0], position.y + delta[1], true);
      });
      header.addEventListener('pointerdown', event => {
        if (event.button !== 0 || !event.isPrimary || event.target.closest('button')) return;
        const rect = widget.getBoundingClientRect();
        const pointerId = event.pointerId;
        const offsetX = event.clientX - rect.left;
        const offsetY = event.clientY - rect.top;
        const startX = event.clientX;
        const startY = event.clientY;
        let active = true;
        let moved = false;
        const finish = () => {
          if (!active) return;
          active = false;
          header.onpointermove = header.onpointerup = header.onpointercancel = header.onlostpointercapture = null;
          widget.classList.remove('is-dragging');
          if (moved) {
            const position = currentPosition();
            try { localStorage.setItem(POSITION_KEY, JSON.stringify({ x: Math.round(position.x), y: Math.round(position.y) })); } catch {}
          }
          try { if (header.hasPointerCapture?.(pointerId)) header.releasePointerCapture(pointerId); } catch {}
        };
        header.onpointermove = move => {
          if (!active || move.pointerId !== pointerId) return;
          if (!moved) {
            if (Math.hypot(move.clientX - startX, move.clientY - startY) < 3) return;
            moved = true;
            widget.classList.add('is-dragging');
          }
          setPosition(move.clientX - offsetX, move.clientY - offsetY, false);
        };
        header.onpointerup = header.onpointercancel = header.onlostpointercapture = finish;
        try { header.setPointerCapture(pointerId); } catch {}
        event.preventDefault();
        header.focus({ preventScroll: true });
      });
    }

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'daily-plan-widget-toggle';
    toggle.textContent = '▣ 今日计划';
    toggle.title = '显示今日计划';
    toggle.setAttribute('aria-label', '显示今日计划');
    document.body.append(toggle);

    function syncSavingState() {
      widget.setAttribute('aria-busy', saving ? 'true' : 'false');
      widget.querySelectorAll('.daily-plan-widget-task input, [data-action]').forEach(control => {
        control.disabled = saving;
      });
    }

    function showSaveError(message) {
      saveError = message;
      const host = widget.querySelector('.daily-plan-widget-editor, .daily-plan-widget-content');
      if (!host) return;
      let alert = host.querySelector('.daily-plan-widget-error');
      if (!alert) {
        alert = document.createElement('p');
        alert.className = 'daily-plan-widget-error';
        alert.setAttribute('role', 'alert');
        host.append(alert);
      }
      alert.textContent = message;
    }

    function clearSaveError() {
      saveError = '';
      widget.querySelector('.daily-plan-widget-error')?.remove();
    }

    async function savePlan(next, errorFallback) {
      if (saving) return false;
      saving = true;
      refreshVersion++;
      clearSaveError();
      syncSavingState();
      try {
        const response = await window.erwFetch('/api/daily-plan', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ date: currentDate, content: next })
        });
        if (!response.ok) {
          let message = `保存失败 (${response.status})`;
          try {
            const data = await response.json();
            message = data.message || data.error || message;
          } catch {}
          throw new Error(message);
        }
        content = (await response.json()).content;
        return true;
      } catch (error) {
        showSaveError(error.message || errorFallback);
        return false;
      } finally {
        saving = false;
        syncSavingState();
        if (pendingRefresh) {
          pendingRefresh = false;
          refresh();
        }
      }
    }

    async function saveTask(input) {
      const done = input.checked;
      const next = updateTaskLine(content, Number(input.dataset.planLine), done);
      if (!await savePlan(next, '勾选状态保存失败，请重试')) input.checked = !done;
      if (input.isConnected) input.focus({ preventScroll: true });
    }

    function draw() {
      const hidden = localStorage.getItem(HIDDEN_KEY) === '1';
      widget.classList.toggle('is-hidden', hidden);
      toggle.classList.toggle('is-hidden', !hidden);
      widget.classList.toggle('is-collapsed', collapsed && !editing);
      const dateLabel = currentDate.slice(5).replace('-', '月') + '日';
      const lines = splitSourceLines(content)
        .filter(item => item.text.trim())
        .map(item => ({ ...item, done: isTaskDone(item.text), label: taskLabel(item.text) }));
      const body = editing
        ? `<div class="daily-plan-widget-editor"><p class="daily-plan-widget-hint">每行一项；可用 Markdown - [ ] / - [x] 标记完成状态。</p><textarea aria-label="编辑今日计划" maxlength="20000" placeholder="写下今天要完成的工作">${esc(content)}</textarea><div class="daily-plan-widget-actions"><button type="button" data-action="cancel">取消</button><button type="button" class="is-primary" data-action="save">保存</button></div>${saveError ? `<p class="daily-plan-widget-error" role="alert">${esc(saveError)}</p>` : ''}</div>`
        : `<div class="daily-plan-widget-content">${lines.length
          ? `<ul>${lines.map(item => `<li class="daily-plan-widget-item"><label class="daily-plan-widget-task"><input type="checkbox" data-plan-line="${item.index}" ${item.done ? 'checked' : ''}><span class="daily-plan-widget-task-text">${esc(item.label)}</span></label></li>`).join('')}</ul>`
          : '<p class="daily-plan-widget-empty">还没有填写今天的安排</p>'}${saveError ? `<p class="daily-plan-widget-error" role="alert">${esc(saveError)}</p>` : ''}</div>`;
      widget.innerHTML = `<header class="daily-plan-widget-head"><span class="daily-plan-widget-mark">▣</span><div class="daily-plan-widget-title"><strong>今日安排</strong><small>${esc(dateLabel)}</small></div><div class="daily-plan-widget-tools"><button type="button" data-action="edit" title="编辑今日计划" aria-label="编辑今日计划">✎</button><button type="button" data-action="collapse" title="收起计划" aria-label="收起计划">${collapsed && !editing ? '▢' : '−'}</button><button type="button" data-action="hide" title="隐藏计划面板" aria-label="隐藏计划面板">×</button></div></header>${body}`;
      installDrag(widget.querySelector('.daily-plan-widget-head'));
      widget.querySelectorAll('[data-action]').forEach(button => button.addEventListener('click', async () => {
        const action = button.dataset.action;
        if (action === 'hide') {
          localStorage.setItem(HIDDEN_KEY, '1');
          draw();
        } else if (action === 'collapse') {
          collapsed = !collapsed;
          localStorage.setItem(COLLAPSED_KEY, collapsed ? '1' : '0');
          draw();
        } else if (action === 'edit') {
          editing = true;
          draw();
          widget.querySelector('textarea')?.focus();
        } else if (action === 'cancel') {
          editing = false;
          draw();
        } else if (action === 'save') {
          const next = widget.querySelector('textarea')?.value || '';
          if (await savePlan(next, '计划保存失败')) {
            editing = false;
            draw();
          }
        }
      }));
      widget.querySelectorAll('[data-plan-line]').forEach(input => {
        input.addEventListener('change', () => saveTask(input));
      });
      syncSavingState();
      restorePosition();
    }

    toggle.addEventListener('click', () => {
      localStorage.setItem(HIDDEN_KEY, '0');
      draw();
    });

    window.addEventListener('resize', restorePosition);

    async function refresh() {
      if (saving) {
        pendingRefresh = true;
        return;
      }
      const version = ++refreshVersion;
      const date = today();
      if (date !== currentDate) {
        currentDate = date;
        content = '';
        saveError = '';
      }
      try {
        const response = await window.erwFetch(`/api/daily-plan?date=${encodeURIComponent(currentDate)}`);
        if (response.ok) {
          const plan = await response.json();
          if (version !== refreshVersion) return;
          content = plan.content || '';
        }
      } catch {}
      if (version === refreshVersion) draw();
    }

    window.addEventListener('workbench:ready', refresh, { once: true });
    window.addEventListener('daily-plan:updated', refresh);
    draw();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
