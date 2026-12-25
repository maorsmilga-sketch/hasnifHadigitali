/* Read-only rankings, shared by both apps. dbGet supplies the app's auth and table namespace. */
const PlayerRankings = (() => {
  const metrics = [
    { key: 'bonuses', label: 'בונוסי צ׳יפים', icon: 'expenses/bonuses.png', table: 'blue_table_bonuses', live: 'chips_amount', archive: 'detail_bonuses', chips: 'chips', ils: 'ils' },
    { key: 'withdrawals', label: 'משיכות', icon: 'expenses/withdrawals.png', table: 'withdrawals', live: 'amount_ils', archive: 'detail_withdrawals', ils: 'amount_ils' },
    { key: 'prizes', label: 'זכיות בטורנירים', icon: 'expenses/tournaments.png', table: 'blue_table_tournaments', live: 'prize_chips', archive: 'detail_tournaments', chips: 'prize_chips', ils: 'prize_ils' },
    { key: 'rakeback', label: 'החזרי גנייה', icon: 'expenses/rakeback.png', table: 'blue_table_rakeback', live: 'rakeback_amount', archive: 'detail_rakeback', chips: 'rakeback_chips', ils: 'rakeback_ils' },
    { key: 'entries', label: 'רשומות זכייה', icon: 'home/graphs.png', count: true },
    { key: 'debt', label: 'שיא חוב', icon: 'home/debts.png', debt: true }
  ];
  const liveMetrics = metrics.filter(metric => metric.table);
  const debtStart = Date.parse('2026-11-01T00:00:00+02:00');
  let selectedMetric = 'bonuses';
  let selectedPlayer = null;
  const num = new Intl.NumberFormat('he-IL', { maximumFractionDigits: 2 });
  const byName = new Intl.Collator('he');
  const TOP = 3;
  let request = 0;
  let activeScope = 'all';

  const labelKey = value => typeof value === 'string' ? value.normalize('NFC').trim().toLowerCase() : '';
  function amount(value) {
    if (value == null || value === '') return null;
    const x = Number(value);
    return Number.isFinite(x) ? x : null;
  }

  // Continue until an empty page, even if the server's response cap is below our batch size.
  async function readAll(get, table, columns, filters = '') {
    const rows = [];
    for (;;) {
      const batch = await get(table, `?select=${columns}&order=id.asc&limit=250&offset=${rows.length}${filters}`);
      if (!Array.isArray(batch)) throw new Error('Unexpected response');
      if (!batch.length) return rows;
      if (rows.length && rows[rows.length - 1].id >= batch[0].id) throw new Error('Unexpected page order');
      rows.push(...batch);
    }
  }

  function aggregate(roster, live, archive, liveRatio, legacyRatio, debtSource = null, isOwner = () => false) {
    const tally = Object.fromEntries(metrics.map(({ key }) => [key, new Map()]));
    const ids = new Map(roster.map(p => [p.id, p]));
    const ownerIds = new Set(roster.filter(isOwner).map(p => p.id));
    const labels = new Map();
    const invalidLabels = new Set(['', '—', '–', '-']);
    for (const p of roster) {
      for (const raw of [p.nickname, p.name]) {
        const label = labelKey(raw);
        if (!invalidLabels.has(label)) {
          if (!labels.has(label)) labels.set(label, new Set());
          labels.get(label).add(p.id);
        }
      }
    }

    let unassigned = 0;
    let incompleteHistory = false;
    const identified = p => p && !invalidLabels.has(labelKey(p.nickname || p.name))
      ? { key: `id:${p.id}`, name: p.nickname || p.name, secondary: p.nickname && p.name !== p.nickname ? p.name : '' }
      : null;
    const archived = row => {
      const label = labelKey(row.player);
      if (invalidLabels.has(label)) return null;
      const matches = labels.get(label);
      if (matches?.size > 1) return null;
      if (matches?.size === 1) return identified(ids.get(matches.values().next().value));
      return { key: `archive:${label}`, name: row.player.trim(), secondary: 'שם מההיסטוריה' };
    };
    function add(map, person, raw) {
      if (!Number.isFinite(raw) || raw <= 0) return;
      const row = map.get(person.key) || { ...person, total: 0 };
      row.total += raw;
      map.set(person.key, row);
    }
    function collect(metric, person, value) {
      if (!person || !Number.isFinite(value)) {
        unassigned++;
        return;
      }
      add(tally[metric.key], person, value);
      if (metric.key === 'prizes' && value > 0) add(tally.entries, person, 1);
    }
    for (const metric of liveMetrics) {
      for (const row of live[metric.key] || []) {
        if (ownerIds.has(row.player_id)) continue;
        const raw = amount(row[metric.live]);
        const chips = amount(row.chips_amount);
        const value = metric.key === 'withdrawals' ? raw ?? (chips == null ? null : chips / liveRatio) : raw == null ? null : raw / liveRatio;
        collect(metric, identified(ids.get(row.player_id)), value);
      }
    }
    for (const period of archive) {
      const ratio = amount(period.chips_per_shekel) > 0 ? amount(period.chips_per_shekel) : legacyRatio;
      for (const metric of liveMetrics) {
        const records = period[metric.archive];
        if (!Array.isArray(records)) {
          if (period.entry_type == null || period.entry_type === 'regular') incompleteHistory = true;
          continue;
        }
        for (const row of records) {
          if (!row || typeof row !== 'object') { unassigned++; continue; }
          // Keep partners in the alias lookup, but never count their archived records.
          const label = labelKey(row.player);
          const matches = labels.get(label);
          if (isOwner({ name: label }) || (matches && [...matches].some(id => ownerIds.has(id)))) continue;
          const chips = metric.chips ? amount(row[metric.chips]) : null;
          const value = amount(row[metric.ils]) ?? (chips == null ? null : chips / ratio);
          collect(metric, archived(row), value);
        }
      }
    }
    let debtHasHistory = false;
    if (debtSource) {
      const peaks = new Map();
      for (const row of debtSource.rows) {
        const ts = Date.parse(row.created_at);
        if (!Number.isFinite(ts) || ts < debtSource.since || (debtSource.after != null && ts <= debtSource.after)) continue;
        const p = ids.get(row.player_id);
        if (p && !ownerIds.has(p.id)) {
          debtHasHistory = true;
          const balance = Math.max(amount(row.old_balance) ?? 0, amount(row.new_balance) ?? 0);
          peaks.set(p.id, Math.max(peaks.get(p.id) ?? 0, balance));
        }
      }
      for (const p of roster) {
        const person = identified(p);
        if (!person || ownerIds.has(p.id)) continue;
        const peak = Math.max(amount(p.debt) ?? 0, peaks.get(p.id) ?? 0);
        add(tally.debt, person, peak);
      }
    }
    const lists = Object.fromEntries(metrics.map(metric => {
      const rows = [...tally[metric.key].values()]
        .map(row => ({ ...row, total: Math.round(row.total * 100) / 100 }))
        .filter(row => row.total > 0)
        .sort((a, b) => b.total - a.total || byName.compare(a.name, b.name));
      let rank = 0;
      let last;
      return [metric.key, rows.map(row => {
        if (row.total !== last) rank++;
        last = row.total;
        return { ...row, rank };
      })];
    }));
    const searchable = new Map();
    for (const p of roster) {
      if (ownerIds.has(p.id)) continue;
      const person = identified(p);
      if (person) searchable.set(person.key, person);
    }
    for (const rows of Object.values(lists)) {
      for (const row of rows) if (!searchable.has(row.key)) searchable.set(row.key, row);
    }
    const players = [...searchable.values()].sort((a, b) => byName.compare(a.name, b.name));
    return { lists, players, unassigned, incompleteHistory, debtHasHistory, debtUnavailable: !debtSource };
  }

  async function readDebt(get, scope) {
    let after = null;
    if (scope === 'current') {
      const latest = await get('history', '?select=created_at&entry_type=eq.regular&created_at=not.is.null&order=created_at.desc&limit=1');
      if (!Array.isArray(latest)) throw new Error('Unexpected close history');
      if (latest.length) {
        after = Date.parse(latest[0].created_at);
        if (!Number.isFinite(after)) throw new Error('Unknown period boundary');
      }
    }
    const since = Math.max(after ?? debtStart, debtStart);
    const rows = await readAll(get, 'coffer_debt_log', 'id,player_id,old_balance,new_balance,created_at', `&created_at=gte.${encodeURIComponent(new Date(since).toISOString())}`);
    return { rows, since, after };
  }

  async function load(get, scope) {
    const [roster, archive, debtSource, ...liveLists] = await Promise.all([
      readAll(get, 'players', 'id,name,nickname,debt'),
      scope === 'all'
        ? readAll(get, 'history', `id,entry_type,chips_per_shekel,${liveMetrics.map(m => m.archive).join(',')}`)
        : Promise.resolve([]),
      readDebt(get, scope).catch(() => null),
      ...liveMetrics.map(m => readAll(get, m.table, `id,player_id,${m.live}${m.key === 'withdrawals' ? ',chips_amount' : ''}`))
    ]);
    const live = Object.fromEntries(liveMetrics.map((m, i) => [m.key, liveLists[i]]));
    return aggregate(roster, live, archive, CHIPS_PER_SHEKEL, HISTORY_LEGACY_RATIO, debtSource, isOwnerPlayer);
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function formattedValue(metric, value) {
    return metric.count ? num.format(value) : `₪${num.format(value)}`;
  }

  function renderMetric(metric, rows, state, leaderTotal = rows[0]?.total) {
    const card = el('section', 'prank-card');
    const header = el('div', 'prank-card-head');
    const title = el('div');
    const heading = el('h2', '', metric.count ? 'מספר רשומות זכייה בטורנירים' : metric.label);
    heading.id = 'prank-detail-title';
    card.setAttribute('aria-labelledby', heading.id);
    let subtitle = 'סכום מצטבר בש״ח';
    if (metric.count) subtitle = 'סופרים רשומות עם פרס, לא כל השתתפות';
    if (metric.debt) subtitle = state.debtHasHistory ? 'יתרת החוב הגבוהה שתועדה, בלי מאור ועידו' : 'אין תיעוד בטווח הזה. מוצגת היתרה הנוכחית בלבד.';
    title.append(heading, el('p', '', subtitle));
    header.append(title);
    card.append(header);
    if (metric.debt && state.debtUnavailable) {
      card.append(el('p', 'prank-empty', 'לא הצלחנו לטעון את יומן החובות.'));
      return card;
    }
    if (!rows.length) {
      card.append(el('p', 'prank-empty', selectedPlayer ? 'אין לשחקן רשומות בדירוג הזה בטווח שנבחר' : 'אין רשומות לטווח שנבחר'));
      return card;
    }
    if (metric.debt) card.append(el('p', 'prank-debt-note', 'לפי היתרה היום ויומן החובות הזמין, לא לפני 1.11.2026'));
    const list = el('ol', 'prank-list');
    list.setAttribute('role', 'list');
    // Don't split a tie at the preview cutoff.
    const cutoff = rows[Math.min(rows.length, TOP) - 1].rank;
    for (const row of rows) {
      const item = el('li', 'prank-row');
      item.hidden = row.rank > cutoff;
      if (row.rank === 1) item.classList.add('prank-first');
      const place = el('span', 'prank-place', row.rank);
      place.setAttribute('aria-label', `מקום ${row.rank}`);
      const who = el('span', 'prank-who');
      const name = el('bdi', 'prank-name', row.name);
      who.append(name);
      if (row.secondary) who.append(el('bdi', 'prank-alias', row.secondary));
      const bar = el('span', 'prank-bar');
      const fill = el('span');
      fill.style.width = `${row.total / leaderTotal * 100}%`;
      bar.setAttribute('aria-hidden', 'true');
      bar.append(fill);
      who.append(bar);
      const value = el('bdi', 'prank-value', formattedValue(metric, row.total));
      value.dir = 'ltr';
      item.append(place, who, value);
      list.append(item);
    }
    card.append(list);
    if (rows.at(-1).rank > cutoff) {
      const toggle = el('button', 'prank-more', 'לדירוג המלא');
      toggle.type = 'button';
      toggle.setAttribute('aria-expanded', 'false');
      toggle.addEventListener('click', () => {
        const expanded = toggle.getAttribute('aria-expanded') === 'true';
        Array.from(list.children).forEach((item, i) => { item.hidden = expanded && rows[i].rank > cutoff; });
        toggle.setAttribute('aria-expanded', String(!expanded));
        toggle.textContent = expanded ? 'לדירוג המלא' : 'הצג פחות';
      });
      card.append(toggle);
    }
    return card;
  }

  function renderPlayerSearch(state, onPick) {
    const picker = el('div', 'prank-player-picker');
    if (selectedPlayer) {
      const summary = el('span', 'prank-player-summary');
      summary.append(el('span', 'prank-player-caption', 'מציג נתונים של'), el('bdi', 'prank-player-selected', selectedPlayer.name));
      const clear = el('button', 'prank-player-clear', 'לכל השחקנים');
      clear.type = 'button';
      clear.addEventListener('click', () => onPick(null));
      picker.append(summary, clear);
      return picker;
    }

    const wrap = el('div', 'prank-player-field');
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('d', 'M16.5 16.5 21 21 M18.5 11.5a7 7 0 1 1-14 0 7 7 0 0 1 14 0');
    svg.append(path);
    const input = el('input');
    input.type = 'search';
    input.id = 'prank-player-input';
    input.placeholder = 'חיפוש שחקן לפי שם או כינוי';
    input.autocomplete = 'off';
    input.setAttribute('aria-label', input.placeholder);
    input.setAttribute('aria-controls', 'prank-player-matches');
    const matches = el('div', 'prank-player-matches');
    matches.id = 'prank-player-matches';
    matches.hidden = true;
    wrap.append(svg, input);
    picker.append(wrap, matches);
    function refresh() {
      const query = labelKey(input.value);
      const hits = query ? state.players.filter(p => labelKey(p.name).includes(query) ||
        (p.key.startsWith('id:') && labelKey(p.secondary).includes(query))) : [];
      matches.replaceChildren();
      matches.hidden = !query;
      if (!query) return;
      if (!hits.length) {
        const empty = el('p', '', 'לא נמצאו שחקנים');
        empty.setAttribute('role', 'status');
        matches.append(empty);
      }
      for (const p of hits) {
        const button = el('button', 'prank-player-option');
        button.type = 'button';
        button.append(el('bdi', '', p.name));
        if (p.secondary) button.append(el('bdi', 'prank-alias', p.secondary));
        button.addEventListener('click', () => onPick(p));
        matches.append(button);
      }
    }
    input.addEventListener('input', refresh);
    input.addEventListener('focus', refresh);
    picker.addEventListener('focusout', event => {
      if (!picker.contains(event.relatedTarget)) matches.hidden = true;
    });
    picker.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        input.focus();
        matches.hidden = true;
      } else if (!matches.hidden && event.key === 'Enter' && event.target === input && matches.querySelectorAll('button').length === 1) {
        event.preventDefault();
        matches.querySelector('button').click();
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (matches.hidden) refresh();
        const choices = [...matches.querySelectorAll('button')];
        if (!choices.length) return;
        event.preventDefault();
        const from = choices.indexOf(event.target);
        if (from === -1) choices[event.key === 'ArrowDown' ? 0 : choices.length - 1].focus();
        else if (event.key === 'ArrowDown') choices[Math.min(from + 1, choices.length - 1)].focus();
        else if (from === 0) input.focus();
        else choices[from - 1].focus();
      }
    });
    return picker;
  }

  function renderBoard(state, scope) {
    const board = el('div', 'prank-board');
    const grid = el('div', 'prank-grid');
    grid.setAttribute('role', 'group');
    grid.setAttribute('aria-label', selectedPlayer ? `נתוני ${selectedPlayer.name}` : 'בחר דירוג');
    const detail = el('div', 'prank-detail');
    detail.id = 'prank-detail';
    detail.setAttribute('aria-live', 'polite');
    const buttons = [];
    const shownRows = metric => selectedPlayer
      ? state.lists[metric.key].filter(row => row.key === selectedPlayer.key)
      : state.lists[metric.key];
    function showDetail(metric) {
      selectedMetric = metric.key;
      for (const [key, button] of buttons) button.setAttribute('aria-pressed', String(key === metric.key));
      detail.replaceChildren(renderMetric(metric, shownRows(metric), state, state.lists[metric.key][0]?.total));
    }
    for (const metric of metrics) {
      const rows = shownRows(metric);
      const top = rows[0];
      const tie = top && rows[1]?.rank === 1;
      const missing = metric.debt && state.debtUnavailable;
      const tile = el('button', 'prank-tile');
      tile.type = 'button';
      tile.setAttribute('aria-controls', detail.id);
      const head = el('span', 'prank-tile-head');
      const icon = el('img', 'prank-tile-icon');
      icon.src = `icons/${metric.icon}`;
      icon.alt = '';
      head.append(icon, el('span', '', metric.label));
      const value = el('bdi', 'prank-tile-number', top ? formattedValue(metric, top.total) : '–');
      value.dir = 'ltr';
      const caption = missing ? 'טעינת היומן נכשלה' : selectedPlayer
        ? (top ? `מקום ${top.rank} בדירוג` : 'אין רשומות בטווח')
        : tie ? 'מקום ראשון משותף' : top?.name ?? 'אין נתונים';
      const winner = el('bdi', 'prank-tile-winner', caption);
      tile.append(head, value, winner);
      tile.addEventListener('click', () => showDetail(metric));
      buttons.push([metric.key, tile]);
      grid.append(tile);
    }
    board.append(grid, detail);
    showDetail(metrics.find(m => m.key === selectedMetric) || metrics[0]);
    const notices = [];
    if (scope === 'all') notices.push('ההיסטוריה מקושרת לפי שם או כינוי. שינוי שם עשוי לפצל את הדירוג.');
    if (state.incompleteHistory) notices.push('תקופות ישנות ללא פירוט לא נכללו.');
    if (state.unassigned) notices.push('רשומות בלי שחקן מזוהה או סכום תקין לא נכללו.');
    if (notices.length) board.append(el('p', 'prank-note', notices.join(' ')));
    return board;
  }

  async function show(scope) {
    if (scope == null) {
      selectedPlayer = null;
      scope = 'all';
    }
    const panel = document.getElementById('page-player-rankings');
    if (!panel || (scope !== 'all' && scope !== 'current')) return;
    const sequence = ++request;
    activeScope = scope;
    const content = panel.querySelector('#prank-results');
    const search = panel.querySelector('#prank-player-search');
    search.replaceChildren();
    const note = panel.querySelector('#prank-source-note');
    for (const filter of panel.querySelectorAll('[data-prank-scope]')) {
      filter.setAttribute('aria-pressed', String(filter.dataset.prankScope === scope));
    }
    note.textContent = scope === 'current' ? 'רשומות מהתקופה שעדיין פתוחה' : 'התקופה הנוכחית + פירוט שנשמר בהיסטוריה';
    content.setAttribute('aria-busy', 'true');
    const pending = el('p', 'prank-state', 'טוען דירוגים…');
    pending.setAttribute('role', 'status');
    content.replaceChildren(pending);
    try {
      const state = await load(dbGet, scope);
      if (sequence !== request) return;
      if (selectedPlayer) selectedPlayer = state.players.find(p => p.key === selectedPlayer.key) || selectedPlayer;
      function draw() {
        search.replaceChildren(renderPlayerSearch(state, player => {
          selectedPlayer = player;
          draw();
          search.querySelector(player ? 'button' : 'input').focus({ preventScroll: true });
        }));
        content.replaceChildren(renderBoard(state, scope));
      }
      draw();
    } catch {
      if (sequence !== request) return;
      const error = el('div', 'prank-state');
      const message = el('p', '', 'לא הצלחנו לטעון את הדירוג לטווח שנבחר.');
      message.setAttribute('role', 'alert');
      const retry = el('button', 'prank-more', 'נסה שוב');
      retry.type = 'button';
      retry.addEventListener('click', () => show(activeScope));
      error.append(message, retry);
      content.replaceChildren(error);
    } finally {
      if (sequence === request) content.setAttribute('aria-busy', 'false');
    }
  }

  function reset() {
    request++;
    activeScope = 'all';
    selectedMetric = 'bonuses';
    selectedPlayer = null;
    document.getElementById('prank-player-search')?.replaceChildren();
    document.getElementById('prank-results')?.replaceChildren();
  }

  return { show, reset, aggregate, load };
})();
