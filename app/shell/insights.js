// The Insights view: one quiet paper-and-ink reflection surface derived from
// the owned reading-history ledger.  Every figure is computed at render time
// from dated session records; no running totals are shown or stored here.

import { readBytes } from '../../packages/store/opfs-store.js';
import * as org from '../library/organisation.js';
import * as history from '../library/reading-history.js';

const $ = (id) => document.getElementById(id);

let hooks = null;
let bound = false;
let currentDerived = null;
let viewPeriod = 'month';
let periodAnchorKey = '';
let selectedDayKey = '';
let yearAnchor = 0;
let goalEditing = false;
let goalMessage = '';
let goalError = '';
let goalFocus = '';
let renderedCoverUrls = [];
let calendarCoverUrls = [];
let yearCoverUrls = [];
let renderToken = 0;
let startedFreshConfirm = false;

function library() {
  return globalThis.__gutterLibrary || null;
}

function announceLive(text) {
  const node = $('insights-live');
  if (node) node.textContent = text || '';
}

function formatDuration(ms) {
  return history.formatDuration(ms);
}

function shortMinutes(ms) {
  const n = Math.max(0, Math.round((Number(ms) || 0) / 60000));
  if (!ms) return '0m';
  if (n < 60) return `${Math.max(1, n)}m`;
  const h = Math.floor(n / 60);
  const m = n % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

function plural(n, one, many) {
  const c = Number(n) || 0;
  return `${c} ${c === 1 ? one : many}`;
}

function make(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function revokeList(list) {
  for (const url of list) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* ignore */
    }
  }
  list.length = 0;
}

function revokeRenderedCovers() {
  revokeList(renderedCoverUrls);
  revokeList(calendarCoverUrls);
  revokeList(yearCoverUrls);
}

function revokeCalendarCovers() {
  revokeList(calendarCoverUrls);
  revokeList(renderedCoverUrls);
}

function revokeYearCovers() {
  revokeList(yearCoverUrls);
}

function typographicPlate(title, author) {
  const cover = make('span', 'cover insights-cover');
  cover.append(make('span', 'cover-title', title || 'Untitled'));
  cover.append(make('span', 'cover-rule'));
  cover.append(make('span', 'cover-author', author || 'Anonymous'));
  return cover;
}

function coverBucket(region) {
  if (region === 'calendar') return calendarCoverUrls;
  if (region === 'year') return yearCoverUrls;
  return renderedCoverUrls;
}

function attachCover(host, entity, token, region = 'general') {
  const bucket = coverBucket(region);
  const lib = library();
  const row = lib && entity.sha ? lib.get(entity.sha) : null;
  const title = row ? org.effectiveTitle(row) : entity.title || 'Untitled';
  const author = row ? org.effectiveAuthor(row) : entity.author || '';
  host.textContent = '';
  const placeholder = typographicPlate(title, author);
  host.append(placeholder);
  if (!row) return;
  const cover = org.effectiveCover(row);
  if (!cover || cover.kind === 'plate' || !cover.sha256) return;
  const fileSource =
    row.cover && row.cover.sha256
      ? { dir: 'covers', sha256: row.cover.sha256, media_type: row.cover.media_type || 'image/jpeg' }
      : null;
  const readSource = async (source) => {
    if (!source || !source.sha256) return null;
    try {
      const bytes = await readBytes(source.dir || 'covers', source.sha256);
      if (!bytes || !bytes.byteLength) return null;
      return { bytes, media_type: source.media_type || 'image/jpeg' };
    } catch {
      return null;
    }
  };
  (async () => {
    let chosen = null;
    if (cover.kind === 'custom') {
      chosen = await readSource(cover);
      // Shared fallback: a missing custom cover asset falls back to the file
      // cover, and only then to the typographic plate already in place.
      if (!chosen) chosen = await readSource(fileSource);
    } else {
      chosen = await readSource(cover);
    }
    if (token !== renderToken || !host.isConnected || !chosen) return;
    let blob;
    try {
      blob = new Blob([chosen.bytes], { type: chosen.media_type });
    } catch {
      return;
    }
    const url = URL.createObjectURL(blob);
    bucket.push(url);
    const img = document.createElement('img');
    img.alt = '';
    img.width = 48;
    img.height = 72;
    img.src = url;
    img.addEventListener('error', () => {
      if (host.isConnected && host.firstChild === img) host.replaceChildren(typographicPlate(title, author));
    });
    const wrap = make('span', 'cover has-image insights-cover');
    wrap.append(img);
    if (host.isConnected) host.replaceChildren(wrap);
  })().catch(() => {});
}

function bookRow(entity, { token, showTime = true, openable = true, coverRegion = 'general' } = {}) {
  const lib = library();
  const row = lib && entity.sha ? lib.get(entity.sha) : null;
  const title = row ? org.effectiveTitle(row) : entity.title || 'Untitled';
  const author = row ? org.effectiveAuthor(row) : entity.author || '';
  const item = make('li', 'insights-book');
  const coverWrap = make('span', 'insights-book-cover');
  coverWrap.setAttribute('aria-hidden', 'true');
  attachCover(coverWrap, entity, token, coverRegion);
  const text = make('span', 'insights-book-text');
  text.append(make('span', 'insights-book-title', title));
  text.append(make('span', 'insights-book-author', author ? `by ${author}` : 'Author not recorded'));
  if (showTime) text.append(make('span', 'insights-book-meta', `${formatDuration(entity.ms)} read`));
  const actions = make('span', 'insights-book-actions');
  if (row && openable) {
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'quiet-action';
    open.textContent = 'Open book';
    open.setAttribute('aria-label', `Open “${title}”`);
    open.addEventListener('click', () => {
      if (hooks && hooks.onOpenBook) hooks.onOpenBook(row.sha256);
    });
    const details = document.createElement('button');
    details.type = 'button';
    details.className = 'quiet-action';
    details.textContent = 'Details';
    details.setAttribute('aria-label', `Details for “${title}”`);
    details.addEventListener('click', (event) => {
      event.stopPropagation();
      if (hooks && hooks.onOpenDetails) hooks.onOpenDetails(row.sha256, details);
    });
    actions.append(open, details);
  } else if (!row) {
    actions.append(make('span', 'insights-removed-note', 'Not on this shelf'));
  }
  const main = make('span', 'insights-book-main');
  main.append(coverWrap, text);
  item.append(main, actions);
  return item;
}

function countMarkTimestamps(rows) {
  let count = 0;
  let saw = false;
  for (const row of Array.isArray(rows) ? rows : []) {
    for (const ann of Array.isArray(row && row.annotations) ? row.annotations : []) {
      if (!ann || typeof ann !== 'object') continue;
      const created = ann.created || (ann.locator && ann.locator.created);
      if (typeof created !== 'string' || !created.trim()) continue;
      if (!Number.isFinite(Date.parse(created))) continue;
      saw = true;
      count += 1;
    }
  }
  return saw ? count : null;
}

function renderOverview(derived) {
  const host = $('insights-overview');
  if (!host) return;
  host.textContent = '';
  const rows = [
    ['Today', derived.todayMs ? formatDuration(derived.todayMs) : 'None yet'],
    ['Current streak', `${plural(derived.currentStreak, 'day', 'days')}`],
    ['Longest streak', `${plural(derived.longestStreak, 'day', 'days')}`],
    ['All time read', formatDuration(derived.totalMs)],
    ['Reading days', String(derived.readingDays)],
    ['Finished books recorded', String(derived.finishEvents.length)],
  ];
  const lib = library();
  const marksCount = countMarkTimestamps(lib ? lib.books : []);
  if (marksCount != null) rows.push(['Marks and notes added', String(marksCount)]);
  for (const [label, value] of rows) {
    const wrap = make('div', 'insights-stat');
    wrap.append(make('dt', 'insights-stat-label', label));
    wrap.append(make('dd', 'insights-stat-value', value));
    host.append(wrap);
  }
}

function renderBarChart(period, kind) {
  const chart = $('insights-chart');
  if (!chart) return;
  chart.textContent = '';
  if (kind === 'month') {
    chart.hidden = true;
    return;
  }
  chart.hidden = false;
  const entries = period.allDays;
  const max = Math.max(1, ...entries.map((d) => (d.future || d.beforeHistory ? 0 : d.ms)));
  const list = make('ol', 'insights-bars');
  list.setAttribute('aria-label', kind === 'week' ? 'Reading time by day this week' : 'Reading time by month this year');
  let dayFormatter = null;
  let monthFormatter = null;
  try {
    dayFormatter = new Intl.DateTimeFormat('en', { weekday: 'short', day: 'numeric', month: 'short' });
    monthFormatter = new Intl.DateTimeFormat('en', { month: 'short' });
  } catch {
    dayFormatter = null;
  }
  entries.forEach((entry, index) => {
    const li = make('li', 'insights-bar-col');
    if (entry.beforeHistory) li.classList.add('is-before');
    if (entry.future) li.classList.add('is-future');
    let labelText = '';
    let accessible = '';
    if (kind === 'week') {
      const p = history.parseDayKey(entry.key);
      const d = p ? new Date(p.y, p.m - 1, p.d) : null;
      labelText = d && dayFormatter ? dayFormatter.format(d) : entry.key;
      const long = history.formatDayKeyLong(entry.key);
      accessible = entry.beforeHistory
        ? `${long}: before history`
        : entry.future
          ? `${long}: not yet`
          : `${long}: ${formatDuration(entry.ms)} read`;
    } else {
      const m = entry.month;
      const d = new Date(period.bounds.year, m - 1, 1);
      labelText = monthFormatter ? monthFormatter.format(d) : String(m);
      accessible = entry.beforeHistory
        ? `${labelText}: before history`
        : entry.future
          ? `${labelText}: not yet`
          : `${labelText}: ${formatDuration(entry.ms)} read`;
    }
    const barHeight = entry.beforeHistory || entry.future || !entry.ms ? 0 : Math.max(3, Math.round((entry.ms / max) * 100));
    const bar = make('span', 'insights-bar');
    bar.style.height = `${barHeight}%`;
    if (entry.beforeHistory) bar.classList.add('is-before');
    if (entry.ms) bar.classList.add('has-value');
    const track = make('span', 'insights-bar-track');
    track.append(bar);
    const short = entry.beforeHistory ? 'No data' : entry.future ? '' : shortMinutes(entry.ms);
    const sr = make('span', 'visually-hidden', accessible);
    li.append(track);
    li.append(make('span', 'insights-bar-value', short));
    li.append(make('span', 'insights-bar-label', labelText));
    li.append(sr);
    li.setAttribute('title', accessible);
    list.append(li);
  });
  chart.append(list);
}

function renderCalendar(period, token) {
  const wrap = $('insights-month-calendar-wrap');
  const host = $('insights-calendar');
  const detail = $('insights-day-detail');
  if (!wrap || !host || !detail) return;
  if (period.kind !== 'month') {
    wrap.hidden = true;
    host.textContent = '';
    detail.textContent = '';
    return;
  }
  wrap.hidden = false;
  revokeCalendarCovers();
  host.textContent = '';
  const daysByKey = new Map(period.allDays.map((d) => [d.key, d]));
  const todayKey = currentDerived ? currentDerived.todayKey : '';
  if (!selectedDayKey || !daysByKey.has(selectedDayKey)) {
    if (daysByKey.has(todayKey)) selectedDayKey = todayKey;
    else {
      const firstRead = period.allDays.find((d) => d.ms > 0 && !d.beforeHistory);
      selectedDayKey = firstRead ? firstRead.key : period.allDays[0] ? period.allDays[0].key : '';
    }
  }
  const table = document.createElement('table');
  table.className = 'insights-calendar-table';
  const caption = document.createElement('caption');
  caption.className = 'visually-hidden';
  caption.textContent = `Reading calendar for ${period.label}`;
  table.append(caption);
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  for (const name of ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']) {
    const th = document.createElement('th');
    th.scope = 'col';
    th.abbr = name;
    th.textContent = name;
    headRow.append(th);
  }
  thead.append(headRow);
  table.append(thead);
  const tbody = document.createElement('tbody');
  const first = period.allDays[0];
  const firstKey = first ? first.key : period.bounds.startKey;
  const firstDate = history.parseDayKey(firstKey);
  const firstWeekday = firstDate ? new Date(firstDate.y, firstDate.m - 1, firstDate.d).getDay() : 0;
  let row = document.createElement('tr');
  for (let i = 0; i < firstWeekday; i++) row.append(createElement('td', 'insights-calendar-blank'));
  let col = firstWeekday;
  period.allDays.forEach((entry) => {
    if (col === 7) {
      tbody.append(row);
      row = document.createElement('tr');
      col = 0;
    }
    const td = document.createElement('td');
    const p = history.parseDayKey(entry.key);
    const dateObj = p ? new Date(p.y, p.m - 1, p.d) : null;
    const dayNumber = p ? p.d : '';
    const long = history.formatDayKeyLong(entry.key);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'insights-day-button';
    button.dataset.dayKey = entry.key;
    if (entry.key === selectedDayKey) button.classList.add('is-selected');
    if (entry.beforeHistory) button.classList.add('is-before');
    if (entry.future) button.classList.add('is-future');
    const ariaBits = [long];
    if (entry.beforeHistory) {
      ariaBits.push('before history');
      button.disabled = true;
    } else if (entry.future) {
      ariaBits.push('not yet');
      button.disabled = true;
    } else {
      ariaBits.push(entry.ms ? `${formatDuration(entry.ms)} read` : 'no reading recorded');
    }
    button.setAttribute('aria-label', `${ariaBits.join(': ')}. Select day.`);
    button.setAttribute('aria-pressed', entry.key === selectedDayKey ? 'true' : 'false');
    button.append(make('span', 'insights-day-number', String(dayNumber)));
    const shortLabel = entry.beforeHistory ? 'No data' : entry.future ? '' : shortMinutes(entry.ms);
    button.append(make('span', 'insights-day-minutes', shortLabel));
    if (!entry.beforeHistory && !entry.future) {
      button.addEventListener('click', () => {
        selectedDayKey = entry.key;
        renderCalendar(period, token);
        const detailText = `${long}: ${entry.ms ? `${formatDuration(entry.ms)} read` : 'no reading recorded'}`;
        announceLive(`Selected ${detailText}.`);
        const again = host.querySelector(`[data-day-key="${CSS.escape(entry.key)}"]`);
        if (again) again.focus({ preventScroll: true });
      });
    }
    td.append(button);
    row.append(td);
    col += 1;
  });
  while (col < 7) {
    row.append(createElement('td', 'insights-calendar-blank'));
    col += 1;
  }
  tbody.append(row);
  table.append(tbody);
  host.append(table);
  renderDayDetail(period, token);
}

function createElement(tag, cls) {
  const n = document.createElement(tag);
  n.className = cls;
  return n;
}

function renderDayDetail(period, token) {
  const detail = $('insights-day-detail');
  if (!detail) return;
  detail.textContent = '';
  const day = period.allDays.find((d) => d.key === selectedDayKey);
  if (!day) return;
  const heading = make('h3', 'insights-day-heading', history.formatDayKeyLong(day.key));
  detail.append(heading);
  if (day.beforeHistory) {
    detail.append(make('p', 'insights-quiet', 'Before your reading history began.'));
    return;
  }
  if (day.future) {
    detail.append(make('p', 'insights-quiet', 'Not yet.'));
    return;
  }
  if (!day.ms) {
    detail.append(make('p', 'insights-quiet', 'No reading recorded on this day.'));
    return;
  }
  detail.append(make('p', 'insights-day-total', `${formatDuration(day.ms)} read on this day.`));
  const list = make('ul', 'insights-book-list');
  for (const book of day.books) list.append(bookRow(book, { token, showTime: true, coverRegion: 'calendar' }));
  detail.append(list);
}

function renderTable(period, token) {
  const host = $('insights-table');
  if (!host) return;
  host.textContent = '';
  const table = document.createElement('table');
  table.className = 'insights-table';
  const caption = make('caption', '', `Reading time table for ${period.label}`);
  table.append(caption);
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  for (const label of period.kind === 'month' ? ['Day', 'Time read', 'Books'] : ['Period', 'Time read']) {
    const th = make('th', '', label);
    th.scope = 'col';
    hr.append(th);
  }
  thead.append(hr);
  table.append(thead);
  const tbody = document.createElement('tbody');
  if (period.kind === 'month') {
    for (const entry of period.allDays) {
      if (entry.beforeHistory || entry.future) continue;
      if (!entry.ms && !entry.books.length) continue;
      const tr = document.createElement('tr');
      tr.append(make('td', '', history.formatDayKeyLong(entry.key)));
      tr.append(make('td', '', entry.ms ? formatDuration(entry.ms) : '0 min'));
      const books = entry.books.map((b) => b.title).join(', ');
      tr.append(make('td', '', books || 'None'));
      tbody.append(tr);
    }
  } else {
    const entries = period.kind === 'week' ? period.allDays : period.allDays;
    for (const entry of entries) {
      if (entry.beforeHistory || entry.future) continue;
      if (!entry.ms) continue;
      const tr = document.createElement('tr');
      const label =
        period.kind === 'week'
          ? history.formatDayKeyLong(entry.key)
          : new Date(period.bounds.year, entry.month - 1, 1).toLocaleString('en', { month: 'long' });
      tr.append(make('td', '', label));
      tr.append(make('td', '', formatDuration(entry.ms)));
      tbody.append(tr);
    }
  }
  if (!tbody.children.length) {
    const tr = document.createElement('tr');
    const td = make('td', '', 'No reading recorded in this period.');
    td.colSpan = period.kind === 'month' ? 3 : 2;
    tr.append(td);
    tbody.append(tr);
  }
  table.append(tbody);
  host.append(table);
  void token;
}

function updateNextPrev(derived, period) {
  const prev = $('insights-prev');
  const next = $('insights-next');
  const startDay = derived.startDay || '';
  if (prev) {
    let prevAllowed = true;
    if (startDay) {
      const prevAnchor = history.shiftPeriod(viewPeriod, periodAnchorKey, -1);
      const prevBounds = history.periodBounds(viewPeriod, prevAnchor);
      prevAllowed = Boolean(prevBounds && prevBounds.endKey >= startDay);
    } else prevAllowed = false;
    prev.disabled = !prevAllowed;
    prev.setAttribute('aria-label', viewPeriod === 'week' ? 'Previous week' : viewPeriod === 'month' ? 'Previous month' : 'Previous year');
  }
  if (next) {
    const nextAnchor = history.shiftPeriod(viewPeriod, periodAnchorKey, 1);
    const nextBounds = history.periodBounds(viewPeriod, nextAnchor);
    const todayKey = derived.todayKey;
    const allowed = Boolean(nextBounds && nextBounds.startKey <= todayKey);
    next.disabled = !allowed;
    next.setAttribute('aria-label', viewPeriod === 'week' ? 'Next week' : viewPeriod === 'month' ? 'Next month' : 'Next year');
  }
  void period;
}

function renderPeriod(derived, { token, announce = false } = {}) {
  if (!derived.todayKey) derived.todayKey = history.dayKeyFromMs(Date.now());
  if (!periodAnchorKey) periodAnchorKey = derived.todayKey;
  const period = history.computePeriod(derived, viewPeriod, periodAnchorKey);
  if (!period) return;
  for (const btn of document.querySelectorAll('[data-insight-period]')) {
    btn.setAttribute('aria-pressed', btn.dataset.insightPeriod === viewPeriod ? 'true' : 'false');
  }
  const label = $('insights-period-label');
  if (label) label.textContent = period.label;
  const total = $('insights-period-total');
  if (total) {
    if (period.beforeHistory) {
      total.textContent = 'This period is before your reading history began.';
    } else if (!period.totalMs) {
      total.textContent = `No reading recorded in ${period.label}.`;
    } else {
      const bits = [
        `${formatDuration(period.totalMs)} read`,
        `daily average ${formatDuration(period.dailyAverageMs)} over ${plural(period.elapsedDays, 'day', 'days')}`,
      ];
      if (period.readingDays) bits.push(`${plural(period.readingDays, 'day', 'days')} with reading`);
      total.textContent = `${bits.join(' · ')}.`;
    }
  }
  renderBarChart(period, viewPeriod);
  renderCalendar(period, token);
  renderTable(period, token);
  updateNextPrev(derived, period);
  const tableDetails = $('insights-table-details');
  if (tableDetails) {
    tableDetails.hidden = period.beforeHistory;
  }
  if (announce) {
    const summary = total ? total.textContent : period.label;
    announceLive(`${period.label}. ${summary}`);
  }
}

function renderGoal(derived) {
  const host = $('insights-goal');
  const status = $('insights-goal-status');
  if (!host) return;
  host.textContent = '';
  const goal = derived.goalMinutes;
  if (goalEditing) {
    const form = document.createElement('form');
    form.className = 'insights-goal-form';
    form.setAttribute('novalidate', '');
    const label = make('label', '', 'Daily reading goal in minutes (optional)');
    label.setAttribute('for', 'insights-goal-input');
    const input = document.createElement('input');
    input.type = 'number';
    input.id = 'insights-goal-input';
    input.min = '1';
    input.max = '1440';
    input.step = '1';
    input.inputMode = 'numeric';
    input.value = goal ? String(goal) : '';
    input.setAttribute('aria-describedby', 'insights-goal-error');
    const error = make('p', 'field-error', goalError || '');
    error.id = 'insights-goal-error';
    const actions = make('div', 'insights-goal-actions');
    const save = document.createElement('button');
    save.type = 'submit';
    save.className = 'tool-button primary';
    save.textContent = 'Save goal';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'tool-button';
    cancel.textContent = 'Cancel';
    cancel.addEventListener('click', () => {
      goalEditing = false;
      goalError = '';
      goalFocus = goal ? 'edit' : 'set';
      renderGoal(derived);
    });
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const raw = input.value.trim();
      const result = await history.setGoal(raw === '' ? null : Number(raw));
      if (!result.ok) {
        goalError = result.message;
        goalMessage = '';
        renderGoal(derived);
        const err = $('insights-goal-error');
        if (err) err.textContent = goalError;
        if (input.isConnected) input.focus();
        return;
      }
      goalEditing = false;
      goalError = '';
      goalMessage = result.message;
      await refreshInsights({ announce: false });
      if (status) status.textContent = goalMessage;
      announceLive(goalMessage);
      focusGoalReturn();
    });
    actions.append(save, cancel);
    form.append(label, input, error, actions);
    host.append(form);
    if (goal) {
      const clear = document.createElement('button');
      clear.type = 'button';
      clear.className = 'quiet-action';
      clear.textContent = 'Clear daily goal';
      clear.addEventListener('click', async () => {
        const result = await history.setGoal(null);
        if (!result.ok) {
          goalError = result.message;
          if (status) status.textContent = result.message;
          return;
        }
        goalEditing = false;
        goalError = '';
        goalMessage = result.message;
        await refreshInsights({ announce: false });
        if (status) status.textContent = result.message;
        announceLive(result.message);
        focusGoalReturn();
      });
      host.append(clear);
    }
    return;
  }
  goalError = '';
  if (goal) {
    const line = make('p', 'insights-goal-line');
    line.append(make('strong', '', `Daily goal: ${goal} minutes.`));
    const todayText = derived.todayMs
      ? `${formatDuration(derived.todayMs)} read today`
      : 'Nothing recorded today';
    line.append(document.createTextNode(` ${todayText}. ${derived.daysMetThisWeek} of 7 days met this week.`));
    host.append(line);
    const barWrap = make('div', 'insights-goal-bar-wrap');
    const bar = make('span', 'insights-goal-bar');
    const pct = Math.max(0, Math.min(100, Math.round((derived.todayMs / (goal * 60000)) * 100)));
    bar.style.width = `${pct}%`;
    barWrap.append(bar);
    barWrap.setAttribute('aria-hidden', 'true');
    host.append(barWrap);
    const actions = make('div', 'insights-goal-actions');
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'quiet-action';
    edit.textContent = 'Edit daily goal';
    edit.addEventListener('click', () => {
      goalEditing = true;
      goalError = '';
      renderGoal(derived);
      const input = $('insights-goal-input');
      if (input) input.focus();
    });
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.className = 'quiet-action';
    clear.textContent = 'Clear daily goal';
    clear.addEventListener('click', async () => {
      const result = await history.setGoal(null);
      if (!result.ok) {
        if (status) status.textContent = result.message;
        return;
      }
      goalMessage = result.message;
      await refreshInsights({ announce: false });
      if (status) status.textContent = result.message;
      announceLive(result.message);
      focusGoalReturn();
    });
    actions.append(edit, clear);
    host.append(actions);
  } else {
    host.append(
      make(
        'p',
        'insights-quiet',
        'A daily goal is optional and quiet: no warnings, no streak-loss threats, and you can change or clear it any time. It never changes your history or streaks.'
      )
    );
    const setBtn = document.createElement('button');
    setBtn.type = 'button';
    setBtn.className = 'quiet-action';
    setBtn.textContent = 'Set a daily goal';
    setBtn.addEventListener('click', () => {
      goalEditing = true;
      goalError = '';
      renderGoal(derived);
      const input = $('insights-goal-input');
      if (input) input.focus();
    });
    host.append(setBtn);
  }
  if (goalFocus) {
    const target =
      goalFocus === 'edit' || goalFocus === 'set'
        ? host.querySelector('button')
        : host.querySelector('button');
    if (target) {
      try {
        target.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    }
    goalFocus = '';
  }
}

function focusGoalReturn() {
  const host = $('insights-goal');
  if (!host) return;
  const target = host.querySelector('button');
  if (target) {
    try {
      target.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

function renderYear(derived, { token, announce = false } = {}) {
  const host = $('insights-year');
  const label = $('insights-year-label');
  if (!host) return;
  revokeYearCovers();
  host.textContent = '';
  const currentYear = Number((derived.todayKey || history.dayKeyFromMs(Date.now())).slice(0, 4));
  if (!yearAnchor) yearAnchor = currentYear;
  if (label) label.textContent = String(yearAnchor);
  const prev = $('insights-year-prev');
  const next = $('insights-year-next');
  if (prev) prev.disabled = yearAnchor <= 1970;
  if (next) next.disabled = yearAnchor >= currentYear;
  const year = history.computeYear(derived, yearAnchor);
  if (announce) announceLive(`Year in review: ${yearAnchor}.`);
  if (!year.hasHistory) {
    const empty = make('div', 'insights-year-empty');
    empty.append(make('p', 'insights-state-title', `Nothing recorded in ${yearAnchor}`));
    empty.append(
      make(
        'p',
        'insights-quiet',
        derived.startDay && `${yearAnchor}-12-31` < derived.startDay
          ? `Your reading history begins ${history.formatDayKeyLong(derived.startDay)}; nothing is shown for earlier years.`
          : `No reading time or finishes were recorded in ${yearAnchor}.`
      )
    );
    host.append(empty);
    return;
  }
  const totals = document.createElement('dl');
  totals.className = 'insights-year-totals';
  const addStat = (labelText, value) => {
    const wrap = make('div', 'insights-stat');
    wrap.append(make('dt', 'insights-stat-label', labelText));
    wrap.append(make('dd', 'insights-stat-value', value));
    totals.append(wrap);
  };
  addStat('Time read', formatDuration(year.totalMs));
  addStat('Days read', String(year.daysRead));
  addStat('Months read', String(year.monthsRead));
  addStat('Finished (recorded)', String(year.finishes.length));
  const lib = library();
  const marks = history.yearMarksAdded(lib ? lib.books : [], yearAnchor);
  if (marks != null) addStat('Marks and notes added', `${marks} (from saved marks with timestamps)`);
  host.append(totals);

  // months grid, with honest 'before history' cells
  const monthGrid = make('ol', 'insights-year-months');
  monthGrid.setAttribute('aria-label', `Reading by month in ${yearAnchor}`);
  let monthFmt = null;
  try {
    monthFmt = new Intl.DateTimeFormat('en', { month: 'short' });
  } catch {
    monthFmt = null;
  }
  for (const m of year.months) {
    const li = make('li', 'insights-year-month');
    if (m.beforeHistory) li.classList.add('is-before');
    if (m.future) li.classList.add('is-future');
    const name = monthFmt ? monthFmt.format(new Date(yearAnchor, m.month - 1, 1)) : String(m.month);
    li.append(make('span', 'insights-year-month-name', name));
    const value = m.beforeHistory ? 'Before history' : m.future ? '' : m.ms ? shortMinutes(m.ms) : '0m';
    li.append(make('span', 'insights-year-month-value', value));
    li.append(
      make(
        'span',
        'visually-hidden',
        m.beforeHistory
          ? `${name}: before history`
          : m.future
            ? `${name}: not yet`
            : `${name}: ${formatDuration(m.ms)} read over ${plural(m.days, 'day', 'days')}`
      )
    );
    monthGrid.append(li);
  }
  host.append(monthGrid);

  if (year.finishes.length) {
    const finishWrap = make('div', 'insights-year-finishes');
    finishWrap.append(make('h3', 'insights-subheading', 'Books finished this year'));
    const ul = make('ul', 'insights-finish-list');
    for (const f of year.finishes) {
      const li = make('li', 'insights-finish-item');
      li.append(make('span', 'insights-finish-date', history.formatDayKeyLong(f.dateKey)));
      const row = lib && f.sha ? lib.get(f.sha) : null;
      const title = row ? org.effectiveTitle(row) : f.title;
      const author = row ? org.effectiveAuthor(row) : f.author;
      const bookText = make('span', 'insights-finish-book', `“${title}”${author ? ` by ${author}` : ''}`);
      li.append(bookText);
      if (row) {
        const open = document.createElement('button');
        open.type = 'button';
        open.className = 'quiet-action';
        open.textContent = 'Open book';
        open.addEventListener('click', () => {
          if (hooks && hooks.onOpenBook) hooks.onOpenBook(row.sha256);
        });
        li.append(open);
      }
      ul.append(li);
    }
    finishWrap.append(ul);
    host.append(finishWrap);
  }
  // Honest handling for finishes that predate recorded history: never invent a date.
  if (lib && lib.books && yearAnchor === currentYear) {
    const finishedEver = new Set(derived.finishEvents.map((f) => f.sha256 || f.sha).filter(Boolean));
    const preHistory = lib.books.filter((b) => org.statusOf(b) === 'finished' && !finishedEver.has(b.sha256));
    if (preHistory.length) {
      const preWrap = make('div', 'insights-year-finishes');
      preWrap.append(make('h3', 'insights-subheading', 'Finished before dates were recorded'));
      preWrap.append(
        make(
          'p',
          'insights-quiet',
          'These books were marked finished before reading history began, so their finish date is shown honestly as not recorded.'
        )
      );
      const preList = make('ul', 'insights-finish-list');
      for (const book of preHistory) {
        const li = make('li', 'insights-finish-item');
        const titleText = org.effectiveTitle(book);
        const authorText = org.effectiveAuthor(book);
        li.append(
          make(
            'span',
            'insights-finish-book',
            `“${titleText}”${authorText ? ` by ${authorText}` : ''}. Date not recorded`
          )
        );
        preList.append(li);
      }
      preWrap.append(preList);
      host.append(preWrap);
    }
  }

  if (year.topBooks.length) {
    const topWrap = make('div', 'insights-year-top');
    topWrap.append(make('h3', 'insights-subheading', 'Most read this year'));
    const list = make('ul', 'insights-book-list');
    for (const book of year.topBooks) list.append(bookRow(book, { token, showTime: true, coverRegion: 'year' }));
    topWrap.append(list);
    host.append(topWrap);
  } else if (!year.finishes.length) {
    host.append(make('p', 'insights-quiet', 'No book had recorded reading time in this year.'));
  }
}

async function renderInsights({ announce = false } = {}) {
  const token = ++renderToken;
  revokeRenderedCovers();
  const loading = $('insights-loading');
  const corrupt = $('insights-corrupt');
  const empty = $('insights-empty');
  const body = $('insights-body');
  const begin = $('insights-begin');
  if (!history.historyReady()) {
    if (loading) loading.hidden = false;
    return;
  }
  const doc = history.historyDocument();
  const derived = history.deriveHistory(doc, Date.now());
  currentDerived = derived;
  if (loading) loading.hidden = true;

  if (history.isHistoryCorrupt()) {
    if (corrupt) corrupt.hidden = false;
    if (empty) empty.hidden = true;
    if (body) body.hidden = true;
    if (begin) begin.textContent = '';
    const text = $('insights-corrupt-text');
    if (text) {
      text.textContent =
        history.historyNotice() ||
        'Your saved reading history could not be read. Your books, marks and notes are unchanged; Gutter kept the unreadable history file untouched.';
    }
    const freshBtn = $('insights-start-fresh');
    const confirm = $('insights-fresh-confirm');
    if (freshBtn) freshBtn.hidden = startedFreshConfirm;
    if (confirm) confirm.hidden = !startedFreshConfirm;
    return;
  }
  if (corrupt) corrupt.hidden = true;

  if (begin) {
    begin.textContent = derived.started_at
      ? `History on this device begins ${history.formatDayKeyLong(derived.startDay)}.`
      : '';
  }
  const hasLedger = Boolean(derived.started_at || doc.sessions.length);
  if (!hasLedger) {
    if (empty) {
      empty.hidden = false;
      empty.textContent = '';
      empty.append(make('h2', 'insights-state-title', 'No reading history yet'));
      empty.append(
        make(
          'p',
          '',
          'History begins the first time you open a book and read for a while. It is kept on this device, in your library export and in your own configured sync. Nothing is invented for time before that.'
        )
      );
      const go = document.createElement('button');
      go.type = 'button';
      go.className = 'quiet-action';
      go.textContent = 'Go to Library';
      go.addEventListener('click', () => {
        if (hooks && hooks.onGoLibrary) hooks.onGoLibrary();
      });
      empty.append(go);
    }
    if (body) body.hidden = true;
    return;
  }
  if (!derived.hasHistory) {
    if (empty) {
      empty.hidden = false;
      empty.textContent = '';
      empty.append(make('h2', 'insights-state-title', 'No reading recorded yet'));
      empty.append(
        make(
          'p',
          '',
          `Your history starts ${history.formatDayKeyLong(derived.startDay)}. Open a book and read for a while; sessions appear here as soon as you leave the reading page.`
        )
      );
      const go = document.createElement('button');
      go.type = 'button';
      go.className = 'quiet-action';
      go.textContent = 'Go to Library';
      go.addEventListener('click', () => {
        if (hooks && hooks.onGoLibrary) hooks.onGoLibrary();
      });
      empty.append(go);
    }
    if (body) body.hidden = true;
    return;
  }
  if (empty) empty.hidden = true;
  if (body) body.hidden = false;
  if (!periodAnchorKey) periodAnchorKey = derived.todayKey;
  if (!yearAnchor) yearAnchor = Number(derived.todayKey.slice(0, 4));
  renderOverview(derived);
  renderPeriod(derived, { token, announce: false });
  renderGoal(derived);
  const status = $('insights-goal-status');
  if (status && goalMessage) status.textContent = goalMessage;
  renderYear(derived, { token, announce: false });
  if (announce) announceLive('Insights updated.');
}

export async function refreshInsights(opts = {}) {
  await history.loadHistory().catch(() => {});
  await renderInsights(opts);
}

export function focusGoal() {
  const derived = currentDerived || history.deriveHistory(history.historyDocument(), Date.now());
  const host = $('insights-goal');
  if (!host) return;
  const canFocus = (node) => {
    if (!node || !node.isConnected) return false;
    if (node.closest && node.closest('[hidden]')) return false;
    if (node.checkVisibility && !node.checkVisibility()) return false;
    return true;
  };
  if (derived.goalMinutes) {
    goalEditing = true;
    renderGoal(derived);
    const input = $('insights-goal-input');
    if (canFocus(input)) {
      try {
        input.focus();
        input.select();
        if (document.activeElement === input) return;
      } catch {
        /* fall through to a visible control */
      }
    }
  } else {
    const btn = host.querySelector('button');
    if (canFocus(btn)) {
      try {
        btn.focus({ preventScroll: true });
        if (document.activeElement === btn) return;
      } catch {
        /* fall through */
      }
    }
  }
  // No history yet hides the goal section; land on the Insights view itself
  // instead of dropping focus to <body>.
  const view = $('insights');
  if (view && !view.hidden) {
    try {
      view.focus({ preventScroll: true });
    } catch {
      /* the view remains keyboard reachable */
    }
  }
}

function bind() {
  if (bound) return;
  bound = true;
  window.addEventListener('gutter:view-changed', (event) => {
    const view = event && event.detail ? event.detail.view : '';
    if (view === 'insights') refreshInsights().catch(() => {});
  });
  window.addEventListener('gutter:show-insights', () => refreshInsights().catch(() => {}));
  for (const name of ['gutter:history-changed', 'gutter:organisation-changed', 'gutter:metadata-changed', 'gutter:tags-changed', 'gutter:library-ready']) {
    window.addEventListener(name, () => {
      const root = $('insights');
      if (root && !root.hidden) refreshInsights().catch(() => {});
    });
  }
  const periodSwitch = $('insights-period-switch');
  if (periodSwitch) {
    periodSwitch.addEventListener('click', (event) => {
      const btn = event.target && event.target.closest ? event.target.closest('[data-insight-period]') : null;
      if (!btn) return;
      const next = btn.dataset.insightPeriod;
      if (!['week', 'month', 'year'].includes(next)) return;
      viewPeriod = next;
      const derived = currentDerived || history.deriveHistory(history.historyDocument(), Date.now());
      periodAnchorKey = derived.todayKey;
      selectedDayKey = derived.todayKey;
      document.querySelectorAll('[data-insight-period]').forEach((b) => {
        b.setAttribute('aria-pressed', b === btn ? 'true' : 'false');
      });
      const token = ++renderToken;
      revokeCalendarCovers();
      const period = history.computePeriod(derived, viewPeriod, periodAnchorKey);
      if (period) {
        const label = $('insights-period-label');
        if (label) label.textContent = period.label;
        const total = $('insights-period-total');
        if (total) {
          total.textContent = period.beforeHistory
            ? 'This period is before your reading history began.'
            : !period.totalMs
              ? `No reading recorded in ${period.label}.`
              : `${formatDuration(period.totalMs)} read · daily average ${formatDuration(period.dailyAverageMs)} over ${plural(period.elapsedDays, 'day', 'days')}.`;
        }
        renderBarChart(period, viewPeriod);
        renderCalendar(period, token);
        renderTable(period, token);
        updateNextPrev(derived, period);
        announceLive(`${period.label}. ${total ? total.textContent : ''}`);
      }
      btn.focus();
    });
  }
  const prev = $('insights-prev');
  if (prev) {
    prev.addEventListener('click', () => {
      const derived = currentDerived;
      if (!derived) return;
      periodAnchorKey = history.shiftPeriod(viewPeriod, periodAnchorKey || derived.todayKey, -1);
      selectedDayKey = '';
      const token = ++renderToken;
      revokeCalendarCovers();
      renderPeriod(derived, { token, announce: true });
      prev.focus();
    });
  }
  const next = $('insights-next');
  if (next) {
    next.addEventListener('click', () => {
      const derived = currentDerived;
      if (!derived) return;
      periodAnchorKey = history.shiftPeriod(viewPeriod, periodAnchorKey || derived.todayKey, 1);
      selectedDayKey = '';
      const token = ++renderToken;
      revokeCalendarCovers();
      renderPeriod(derived, { token, announce: true });
      next.focus();
    });
  }
  const yPrev = $('insights-year-prev');
  if (yPrev) {
    yPrev.addEventListener('click', () => {
      yearAnchor -= 1;
      const token = ++renderToken;
      revokeYearCovers();
      if (currentDerived) renderYear(currentDerived, { token, announce: true });
      yPrev.focus();
    });
  }
  const yNext = $('insights-year-next');
  if (yNext) {
    yNext.addEventListener('click', () => {
      yearAnchor += 1;
      const token = ++renderToken;
      revokeYearCovers();
      if (currentDerived) renderYear(currentDerived, { token, announce: true });
      yNext.focus();
    });
  }
  const freshBtn = $('insights-start-fresh');
  if (freshBtn) {
    freshBtn.addEventListener('click', () => {
      startedFreshConfirm = true;
      renderInsights().catch(() => {});
      const yes = $('insights-fresh-yes');
      if (yes) yes.focus();
    });
  }
  const freshCancel = $('insights-fresh-cancel');
  if (freshCancel) {
    freshCancel.addEventListener('click', () => {
      startedFreshConfirm = false;
      renderInsights().catch(() => {});
      if (freshBtn) freshBtn.focus();
    });
  }
  const freshYes = $('insights-fresh-yes');
  if (freshYes) {
    freshYes.addEventListener('click', async () => {
      const status = $('insights-fresh-status');
      const result = await history.startFreshHistory();
      if (!result.ok) {
        if (status) status.textContent = result.message;
        return;
      }
      startedFreshConfirm = false;
      if (status) status.textContent = result.message;
      await refreshInsights();
      announceLive(result.message || 'Started a fresh reading history.');
      if (freshBtn) freshBtn.focus();
    });
  }
  const emptyBtn = $('insights-empty-library');
  if (emptyBtn) {
    emptyBtn.addEventListener('click', () => {
      if (hooks && hooks.onGoLibrary) hooks.onGoLibrary();
    });
  }
  window.addEventListener('gutter:focus-goal', () => focusGoal());
}

export function initInsights(hooksIn) {
  hooks = hooksIn || {};
  bind();
  return { refresh: refreshInsights, focusGoal };
}

export default { initInsights, refreshInsights, focusGoal };
