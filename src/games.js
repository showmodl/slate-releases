console.log('Slate: games.js запущен');
const { invoke } = window.__TAURI__.core;

function initGames() {
  const grid = document.getElementById('grid-games');
  if (!grid) return;

  const escapeHtml = (value) =>
    String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const toolbar = document.createElement('div');
  toolbar.className = 'games-toolbar';
  toolbar.innerHTML = `
    <h2 class="games-toolbar-title">Библиотека игр <span id="games-count">0</span></h2>
    <button id="btn-refresh-games">↻ Обновить</button>
  `;

  const cards = document.createElement('div');
  cards.className = 'games-grid';
  cards.id = 'games-cards';

  grid.innerHTML = '';
  grid.appendChild(toolbar);
  grid.appendChild(cards);

  const countEl = toolbar.querySelector('#games-count');
  const refreshBtn = toolbar.querySelector('#btn-refresh-games');

  const buildCard = (game) => {
    const title = escapeHtml(game.title);
    const firstLetter = escapeHtml((game.title && game.title[0]) || '?');
    const cover = game.cover_url
      ? `<img src="${escapeHtml(game.cover_url)}" alt="${title}" loading="lazy" />`
      : '';
    const fallbackHidden = game.cover_url ? ' style="display:none"' : '';

    return `
      <div class="game-card" data-launch-uri="${escapeHtml(game.launch_uri)}" data-exe-path="${escapeHtml(game.exe_path || '')}">
        <div class="game-cover">
          ${cover}
          <div class="game-cover-fallback"${fallbackHidden}>${firstLetter}</div>
        </div>
        <span class="game-badge">${escapeHtml(game.platform)}</span>
        <div class="game-info">
          <div class="game-title" title="${title}">${title}</div>
          <button class="game-play-btn">▶ Играть</button>
        </div>
      </div>
    `;
  };

  const bindCoverErrors = () => {
    cards.querySelectorAll('.game-cover img').forEach((img) => {
      img.addEventListener('error', () => {
        img.style.display = 'none';
        const fallback = img.nextElementSibling;
        if (fallback && fallback.classList.contains('game-cover-fallback')) {
          fallback.style.display = 'flex';
        }
      });
    });
  };

  async function loadGames() {
    try {
      const games = await invoke('scan_games');
      countEl.textContent = games.length;

      if (!games.length) {
        cards.textContent = 'Установленные игры Steam и Epic Games не найдены';
        return;
      }

      cards.innerHTML = games.map(buildCard).join('');
      bindCoverErrors();
    } catch (error) {
      cards.textContent = `Не удалось загрузить библиотеку: ${error}`;
    }
  }

  cards.addEventListener('click', async (event) => {
    const card = event.target.closest('.game-card');
    if (!card) return;

    const btn = card.querySelector('.game-play-btn');
    const uri = card.dataset.launchUri;
    if (!btn || !uri) return;

    const originalText = btn.textContent;
    btn.textContent = 'Запуск...';

    try {
      await invoke('launch_game', { uri, exePath: card.dataset.exePath || null });
      setTimeout(() => {
        btn.textContent = originalText;
      }, 2000);
    } catch (error) {
      console.error('Slate: ошибка запуска игры:', error);
      btn.textContent = originalText;
    }
  });

  refreshBtn.addEventListener('click', loadGames);
  loadGames();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initGames);
} else {
  initGames();
}