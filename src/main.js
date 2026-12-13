import './games.js';
import { initAllWorkspaces, initWorkspaceGrid } from './workspace-grid.js';

const CUSTOM_SPACES_KEY = 'slate_custom_spaces';

document.addEventListener('DOMContentLoaded', () => {
  const clockEl = document.getElementById('system-clock');
  const playBtn = document.getElementById('btn-play');
  const dockNav = document.getElementById('dock-nav');
  const btnAddSpace = document.getElementById('btn-add-space');
  const workspaceArea = document.querySelector('.workspace-area');

  // --- Хранение пользовательских вкладок (localStorage) -------------------
  const loadCustomSpaces = () => {
    try {
      const raw = localStorage.getItem(CUSTOM_SPACES_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((space) => space && typeof space === 'object' && space.id && space.name);
    } catch (error) {
      console.warn('Slate: не удалось прочитать пользовательские вкладки из localStorage', error);
      return [];
    }
  };

  const saveCustomSpaces = (spaces) => {
    try {
      localStorage.setItem(CUSTOM_SPACES_KEY, JSON.stringify(spaces));
    } catch (error) {
      console.warn('Slate: не удалось сохранить пользовательские вкладки в localStorage', error);
    }
  };

  const removeSpaceInput = () => {
    const input = document.getElementById('new-space-input');
    if (input) input.remove();
  };

  const switchWorkspace = (spaceId) => {
    document.querySelectorAll('.dock-btn').forEach((btn) => btn.classList.remove('active'));
    document.querySelectorAll('.workspace-view').forEach((view) => view.classList.remove('active'));

    const targetBtn = dockNav.querySelector(`.dock-btn[data-target="${spaceId}"]`);
    if (targetBtn) targetBtn.classList.add('active');

    const targetView = workspaceArea.querySelector(`.workspace-view[data-space="${spaceId}"]`);
    if (targetView) targetView.classList.add('active');

    window.dispatchEvent(new CustomEvent('slate:workspace-changed', { detail: { spaceId } }));
  };

  // Создаёт DOM вкладки (кнопка в доке + секция пространства) и активирует сетку
  const mountCustomSpace = (space) => {
    const newBtn = document.createElement('button');
    newBtn.className = 'dock-btn';
    newBtn.dataset.target = space.id;

    const labelSpan = document.createElement('span');
    labelSpan.className = 'dock-space-name';
    labelSpan.textContent = space.name;
    labelSpan.title = 'Двойной клик — переименовать';
    newBtn.appendChild(labelSpan);

    labelSpan.addEventListener('dblclick', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (newBtn.querySelector('.dock-space-input')) return;

      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'dock-space-input';
      input.maxLength = 16;
      input.value = space.name;

      labelSpan.style.display = 'none';
      newBtn.insertBefore(input, labelSpan);
      input.focus();
      input.select();

      let finished = false;
      const finish = (save) => {
        if (finished) return;
        finished = true;
        const nextName = input.value.trim().slice(0, 16);
        if (save && nextName && nextName !== space.name) {
          space.name = nextName;
          labelSpan.textContent = nextName;
          const spaces = loadCustomSpaces().map((s) =>
            s.id === space.id ? { ...s, name: nextName } : s
          );
          saveCustomSpaces(spaces);
        }
        input.remove();
        labelSpan.style.display = '';
      };

      ['click', 'dblclick', 'mousedown', 'pointerdown'].forEach((evtName) => {
        input.addEventListener(evtName, (ev) => ev.stopPropagation());
      });

      input.addEventListener('keydown', (ev) => {
        if (ev.key === 'F11' || ev.code === 'F11') return;
        ev.stopPropagation();
        if (ev.key === 'Enter') {
          ev.preventDefault();
          finish(true);
        } else if (ev.key === 'Escape') {
          ev.preventDefault();
          finish(false);
        }
      });

      input.addEventListener('keyup', (ev) => {
        if (ev.key === ' ') {
          ev.preventDefault();
          ev.stopPropagation();
        }
      });

      input.addEventListener('blur', () => finish(true));
    });

    const closeSpan = document.createElement('span');
    closeSpan.className = 'dock-space-close';
    closeSpan.title = 'Удалить вкладку';
    closeSpan.textContent = '×';
    newBtn.appendChild(closeSpan);

    dockNav.insertBefore(newBtn, btnAddSpace);

    const newSection = document.createElement('section');
    newSection.className = 'workspace-view';
    newSection.dataset.space = space.id;

    const gridDiv = document.createElement('div');
    gridDiv.className = 'empty-grid';
    gridDiv.id = 'grid-' + space.id;
    gridDiv.textContent = `Пространство «${space.name}» — пустая сетка`;

    newSection.appendChild(gridDiv);
    workspaceArea.appendChild(newSection);

    closeSpan.addEventListener('click', (e) => {
      e.stopPropagation();

      const wasActive = newBtn.classList.contains('active');

      const spaces = loadCustomSpaces().filter((s) => s.id !== space.id);
      saveCustomSpaces(spaces);

      try {
        localStorage.removeItem('slate_workspace_' + space.id);
      } catch (error) {
        console.warn('Slate: не удалось удалить сохранённые виджеты вкладки', error);
      }

      newBtn.remove();
      newSection.remove();

      window.dispatchEvent(new CustomEvent('slate:workspace-removed', { detail: { spaceId: space.id } }));

      if (wasActive) switchWorkspace('games');
    });

    initWorkspaceGrid(space.id);
  };

  const updateClock = () => {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    clockEl.textContent = `${hh}:${mm}`;
  };

  updateClock();
  setInterval(updateClock, 1000);

  // Активируем модульную сетку для «Учёбы» и «Работы»
  initAllWorkspaces();

  // Восстанавливаем пользовательские вкладки, созданные в прошлых сессиях
  loadCustomSpaces().forEach((space) => mountCustomSpace(space));

  dockNav.addEventListener('click', (e) => {
    const btn = e.target.closest('.dock-btn');
    if (btn) switchWorkspace(btn.dataset.target);
  });

  // F11 — переключение полноэкранного режима (Tauri).
  // Capture phase + stopPropagation ensures Slate handles F11 even when focus
  // is inside an embedded webview/child window, and never leaks to the AI site.
  window.addEventListener('keydown', async (e) => {
    if (e.code === 'F11' || e.key === 'F11') {
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      try {
        await window.__TAURI__?.core?.invoke('toggle_fullscreen');
      } catch (error) {
        console.error('Slate: F11 fullscreen failed', error);
      }
    }
  }, true);

  const createSpaceInput = () => {
    const existing = document.getElementById('new-space-input');
    if (existing) {
      existing.focus();
      return;
    }

    const input = document.createElement('input');
    input.type = 'text';
    input.id = 'new-space-input';
    input.placeholder = 'Название...';
    input.maxLength = 16;
    input.style.cssText =
      'width: 110px; padding: 6px 10px; border-radius: 10px; border: 1px solid rgba(255,255,255,0.25); background: rgba(255,255,255,0.08); color: #fff; font-size: 13px; outline: none;';

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const name = input.value.trim();
        if (!name) return;

        const space = { id: 'space-' + Date.now(), name };
        const spaces = loadCustomSpaces();
        spaces.push(space);
        saveCustomSpaces(spaces);

        mountCustomSpace(space);

        removeSpaceInput();
        switchWorkspace(space.id);
      } else if (e.key === 'Escape') {
        removeSpaceInput();
      }
    });

    input.addEventListener('blur', () => {
      removeSpaceInput();
    });

    dockNav.insertBefore(input, btnAddSpace);
    input.focus();
  };

  btnAddSpace.addEventListener('click', createSpaceInput);

  let isPlaying = false;
  playBtn.addEventListener('click', () => {
    isPlaying = !isPlaying;
    playBtn.textContent = isPlaying ? '⏸' : '▶';
  });
});
