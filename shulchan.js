/* ============================================================
   השולחן החברי — Application Logic (עותק של הסניף הדיגיטלי על טבלאות st_)
   ============================================================ */

// ============================================================
// CONFIGURATION — עדכן כאן לפני פריסה
// ============================================================
const SUPABASE_URL      = 'https://nmwoepvgecnwrxzkyzeu.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_9TvfEI2S3K_M95-LBzikvg_r63QVQXc';

const USER_DISPLAY = { ido: 'עידו', maor: 'מאור' };
const PARTNER_PHONES = { maor: '972553081112', ido: '972559647963' };

const sbClient = supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false }
});

// Chip-to-ILS ratio: 1 chip = ₪1 (current periods and new history records)
const CHIPS_PER_SHEKEL      = 1;
const HISTORY_LEGACY_RATIO  = 10; // archive ratio for old history records

function chipsToIls(chips, ratio) {
  return n(chips) / (ratio ?? CHIPS_PER_SHEKEL);
}
function historyRatio(record) {
  return record?.chips_per_shekel ?? HISTORY_LEGACY_RATIO;
}

// ============================================================
// BOTTOM SHEET HELPERS
// ============================================================
function openSheet(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.style.display = 'flex';
  requestAnimationFrame(() => { el.classList.add('open'); syncBackGuard(); });
}
function closeSheet(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.remove('open');
  setTimeout(() => { if (!el.classList.contains('open')) el.style.display = 'none'; }, 350);
}

// ============================================================
// STATE
// ============================================================
let currentPeriod   = null;
let players         = [];
let profitChart     = null;
let historyData     = [];
let chartMode       = 'person'; // 'person' | 'total'
let chartMonths     = null;     // null = all, or number of months
let chartYear       = null;     // null = no year filter, or a calendar year (e.g. 2026)
let currentUserKey  = null;
let authBusy        = false;
const acPlayerData  = {}; // { hiddenInputId: playerObject } — tracks autocomplete selections

// ============================================================
// SUPABASE REST HELPERS
// ============================================================
async function sbHeaders(prefer = 'return=representation') {
  const { data } = await sbClient.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error('נדרשת התחברות מחדש');
  return {
    'apikey':        SUPABASE_ANON_KEY,
    'Authorization': `Bearer ${token}`,
    'Content-Type':  'application/json',
    'Prefer':        prefer
  };
}

async function sbErrMsg(res) {
  try {
    const j = await res.json();
    return j.message || j.hint || `שגיאת שרת ${res.status}`;
  } catch {
    return `שגיאת שרת ${res.status}`;
  }
}

// השולחן החברי: this copy of the app works only on its own st_* tables.
const ST_PREFIX = 'st_';
function stTable(t) { return ST_PREFIX + t; }
function stQuery(q) { return (q || '').replace(/([,=])players\(/g, '$1st_players('); }

async function dbGet(table, query = '') {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${stTable(table)}${stQuery(query)}`, {
    method: 'GET',
    headers: await sbHeaders()
  });
  if (!res.ok) throw new Error(await sbErrMsg(res));
  return res.json();
}

async function dbPost(table, body) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${stTable(table)}`, {
    method: 'POST',
    headers: await sbHeaders(),
    body: JSON.stringify(body)
  });
  if (!res.ok) throw new Error(await sbErrMsg(res));
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

async function dbPatch(table, query, body) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${stTable(table)}${stQuery(query)}`, {
    method: 'PATCH',
    headers: await sbHeaders(),
    body: JSON.stringify(body)
  });
  if (!res.ok) throw new Error(await sbErrMsg(res));
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

async function dbDelete(table, query) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${stTable(table)}${stQuery(query)}`, {
    method: 'DELETE',
    headers: await sbHeaders('return=minimal')
  });
  if (!res.ok) throw new Error(await sbErrMsg(res));
  return true;
}

async function sbRpc(name, params) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${ST_PREFIX}${name}`, {
    method: 'POST',
    headers: await sbHeaders(),
    body: JSON.stringify(params || {})
  });
  if (!res.ok) throw new Error(await sbErrMsg(res));
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

// ============================================================
// TOAST NOTIFICATIONS
// ============================================================
let _notifTimer = null;

function showNotif(msg, type = 'success') {
  const el = document.getElementById('notification');
  el.textContent = msg;
  el.className   = `show ${type}`;
  if (_notifTimer) clearTimeout(_notifTimer);
  _notifTimer = setTimeout(() => { el.className = ''; }, 3800);
}

// ============================================================
// AUTH — Google sign-in via Firebase, token forwarded to Supabase
// ============================================================
function getCurrentUser() {
  return currentUserKey;
}

function getDisplayName() {
  return USER_DISPLAY[getCurrentUser()] || '—';
}

function showDataLoading() {
  const el = document.getElementById('data-loading-overlay');
  if (el) el.style.display = 'flex';
}

function hideDataLoading() {
  const el = document.getElementById('data-loading-overlay');
  if (el) el.style.display = 'none';
}

async function doLogout() {
  resetSignedInState();
  showAuthOverlay();
  await signOutEverywhere();
}

function resetSignedInState() {
  PlayerRankings.reset();
  window.EventExpenses?.reset();
  currentUserKey  = null;
  currentPeriod   = null;
  players         = [];
  blueTabLoaded = false;
  withdrawalsTodayOnly = false;
  withdrawalRows = null;
  renderWithdrawalRows();
  window._mgmtMounted = false;
  hideDataLoading();
  document.getElementById('app').style.display = 'none';
  document.getElementById('landing-user').hidden = true;
  setContactsFrame('about:blank');
  showLandingScreen();
}

async function signOutEverywhere() {
  await Promise.allSettled([firebase.auth().signOut(), sbClient.auth.signOut()]);
}

function setAuthMessage(subtitle, error = '') {
  document.getElementById('auth-subtitle').textContent = subtitle;
  document.getElementById('auth-error').textContent    = error;
}

function showAuthOverlay(error = '') {
  setAuthMessage('התחבר עם חשבון Google מורשה', error);
  const btn = document.getElementById('google-signin-btn');
  btn.hidden   = false;
  btn.disabled = false;
  document.getElementById('auth-overlay').style.display = 'flex';
}

function onSignedIn(userKey) {
  const alreadyIn = currentUserKey === userKey;
  currentUserKey = userKey;
  document.getElementById('user-badge').textContent = USER_DISPLAY[userKey] || userKey;
  document.getElementById('landing-user-name').textContent = USER_DISPLAY[userKey] || userKey;
  document.getElementById('landing-user').hidden = false;
  document.getElementById('auth-overlay').style.display = 'none';
  if (!alreadyIn) setContactsFrame('contacts.html');
  if (typeof switchTab === 'function') switchTab('management'); // defined in shulchan.html
}

// location.replace keeps iframe loads out of the session history, so phone back stays in the app.
function setContactsFrame(url) {
  const frame = document.getElementById('contacts-frame');
  if (!frame) return;
  try { frame.contentWindow.location.replace(url); }
  catch { frame.src = url; }
}

function authErrorMessage(e) {
  const code = e?.code || e?.message || '';
  if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') return '';
  if (code === 'unauthorized')         return 'החשבון הזה לא מורשה לגשת למערכת';
  if (code === 'auth/popup-blocked')   return 'הדפדפן חסם את חלון ההתחברות — אפשר חלונות קופצים ונסה שוב';
  if (code === 'auth/unauthorized-domain') return 'הדומיין של האתר לא מאושר ב-Firebase (Authorized domains)';
  return 'ההתחברות נכשלה: ' + (e?.message || code);
}

async function signInWithGoogle() {
  if (authBusy) return;
  authBusy = true;
  const btn = document.getElementById('google-signin-btn');
  btn.disabled = true;
  setAuthMessage('מתחבר…');
  try {
    const provider = new firebase.auth.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    const result = await firebase.auth().signInWithPopup(provider);
    const userKey = allowedUserKey(result.user);
    if (!userKey) throw new Error('unauthorized');
    const idToken = result.credential?.idToken;
    if (!idToken) throw new Error('Google לא החזיר טוקן התחברות');
    const { error } = await sbClient.auth.signInWithIdToken({ provider: 'google', token: idToken });
    if (error) throw error;
    onSignedIn(userKey);
  } catch (e) {
    await signOutEverywhere();
    showAuthOverlay(authErrorMessage(e));
  } finally {
    authBusy = false;
  }
}

function initAuth() {
  firebase.auth().onAuthStateChanged(async user => {
    if (authBusy) return;
    if (!user) {
      if (currentUserKey) resetSignedInState();
      showAuthOverlay();
      return;
    }
    const userKey = allowedUserKey(user);
    if (!userKey) {
      await signOutEverywhere();
      showAuthOverlay('החשבון הזה לא מורשה לגשת למערכת');
      return;
    }
    // A Supabase session can only be created from a fresh Google token,
    // so if it is missing the user has to go through the popup again.
    const { data } = await sbClient.auth.getSession();
    const sbEmail = (data.session?.user?.email || '').toLowerCase();
    if (sbEmail !== user.email.toLowerCase()) {
      showAuthOverlay();
      return;
    }
    onSignedIn(userKey);
  });

  sbClient.auth.onAuthStateChange(event => {
    if (event === 'SIGNED_OUT' && currentUserKey && !authBusy) {
      resetSignedInState();
      showAuthOverlay('פג תוקף ההתחברות, התחבר שוב');
    }
  });
}

// ============================================================
// APP MOUNT
// ============================================================
async function mountApp() {
  showDataLoading();
  document.getElementById('app').style.display      = 'flex';
  document.getElementById('user-badge').textContent = getDisplayName();
  showManagementSection(); // switch to management tab immediately

  try {
    await loadInitialData();
  } catch (e) {
    showNotif('שגיאה בטעינת הנתונים: ' + e.message, 'error');
  }
  applyStandingExpenses(); // fire-and-forget; silently skips if table not created yet

  initPayboxSubtitles();
  showHome();
  hideDataLoading();
  checkRakebackReminders();
  checkDebtDueReminders();
}

async function loadInitialData() {
  // current_period
  let periods = [];
  try {
    periods = await dbGet('current_period', '?id=eq.1');
  } catch {}

  if (periods && periods.length > 0) {
    currentPeriod = periods[0];
  } else {
    // First-time setup: insert the single control row
    const created = await dbPost('current_period', {
      id: 1, bit_maor: 0, bit_ido: 0, bit_ravit: 0, bit_dorin: 0,
      paybox_maor: 0, paybox_ido: 0, cashcash_ido: 0, cashcash_maor: 0, debt_ido: 0, debt_maor: 0, counter: 0, rake_app: 0, badbeat: 0
    });
    currentPeriod = (created && created[0]) ? created[0] : {
      id: 1, bit_maor: 0, bit_ido: 0, bit_ravit: 0, bit_dorin: 0,
      paybox_maor: 0, paybox_ido: 0, cashcash_ido: 0, cashcash_maor: 0, debt_ido: 0, debt_maor: 0, counter: 0, rake_app: 0, badbeat: 0
    };
  }
  initSliderPercentsFromPeriod(currentPeriod);

  // players
  try {
    players = (await dbGet('players', '?order=name.asc')) || [];
  } catch {
    players = [];
  }
}

// ============================================================
// NAVIGATION — Android App Grid
// ============================================================
// navState: 'home' | 'page' | 'blue-grid' | 'blue-tab'
let navState = 'home';
let _blueTabFromHome = false; // משיכות opened from the home grid: back returns home
let blueTabLoaded = false;
let withdrawalsTodayOnly = false;
let withdrawalRows = null;

function _setBackBtn(visible) {
  const btn = document.getElementById('back-btn');
  if (btn) btn.hidden = !visible;
}

function _hideAll() {
  document.getElementById('home-grid').hidden = true;
  document.getElementById('blue-grid').hidden = true;
  document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
}

function showHome() {
  navState = 'home';
  document.getElementById('home-grid').hidden = false;
  document.getElementById('blue-grid').hidden = true;
  document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
  _setBackBtn(false);
  window.scrollTo({ top: 0 });
}

function openPage(page) {
  navState = 'page';
  _hideAll();
  document.getElementById('page-' + page)?.classList.add('active');
  _setBackBtn(true);
  window.scrollTo({ top: 0 });
  loadPageData(page);
}

function openBlueGrid() {
  navState = 'blue-grid';
  _hideAll();
  document.getElementById('blue-grid').hidden = false;
  _setBackBtn(true);
  window.scrollTo({ top: 0 });
  ensureBlueTableLoaded();
}

function ensureBlueTableLoaded() {
  if (blueTabLoaded) return;
  blueTabLoaded = true;
  loadPageData('blue-table');
}

function openBlueTab(tab, fromHome) {
  navState = 'blue-tab';
  _blueTabFromHome = !!fromHome;
  _hideAll();
  document.getElementById('page-blue-table')?.classList.add('active');
  // Hide all tab panels then show the chosen one
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
  document.getElementById('bt-' + tab)?.classList.add('active');
  // Withdrawals can open directly from Home, without visiting the expenses grid.
  ensureBlueTableLoaded();
  if (tab === 'withdrawals-tab') renderWithdrawalRows();
  else document.getElementById('bt-period-totals-label').hidden = true;
  // For rakeback: show the records sub-panel by default; hide commitments
  if (tab === 'rakeback') {
    const rec = document.getElementById('rb-sub-records');
    const com = document.getElementById('rb-sub-commitments');
    if (rec) rec.style.display = '';
    if (com) com.style.display = 'none';
  }
  updateBlueSummaryVisibility();
  _setBackBtn(true);
  window.scrollTo({ top: 0 });
}

function goBack() {
  if (document.getElementById('page-player-rankings')?.classList.contains('active')) { openPage('players'); return; }
  if (document.getElementById('page-event-expenses')?.classList.contains('active')) { window.EventExpenses?.back(); return; }
  if (navState === 'blue-tab') {
    if (_blueTabFromHome) { _blueTabFromHome = false; showHome(); return; }
    openBlueGrid(); return;
  }
  showHome();
}

// ============================================================
// PHONE BACK BUTTON — one guard history entry while anything is open;
// each back press closes the top layer or steps back one screen.
// ============================================================
const BACK_LAYER_SELECTOR = '.md-sheet-overlay.open, .confirm-overlay, #rct-reminder-overlay, #pdd-reminder-overlay';
let backGuardSkipPop = false;

function _isShown(el) {
  return !!el && getComputedStyle(el).display !== 'none';
}

function _topBackLayer() {
  if (_isShown(document.getElementById('auth-overlay'))) return null;
  const layers = [...document.querySelectorAll(BACK_LAYER_SELECTOR)].filter(_isShown);
  return layers[layers.length - 1] || null;
}

function _closeBackLayer(el) {
  switch (el.id) {
    case 'dash-detail-overlay':
      if (!document.getElementById('dash-detail-back').hidden) dashDetailBack();
      else closeDashDetail();
      return;
    case 'confirm-overlay':      closeConfirm(); return;
    case 'rct-reminder-overlay': closeRakebackReminder(); return;
    case 'pdd-reminder-overlay': closeDebtDueReminder(); return;
    case 'add-player-modal':
    case 'edit-player-modal':    el.remove(); return;
  }
  if (el.classList.contains('md-sheet-overlay')) closeSheet(el.id);
  else el.style.display = 'none';
}

function _currentSection() {
  if (_isShown(document.getElementById('management-section'))) return 'management';
  if (_isShown(document.getElementById('contacts-section')))   return 'contacts';
  return 'landing';
}

function _atBackRoot() {
  return !getCurrentUser() || (!_topBackLayer() && _currentSection() === 'landing');
}

function appBackStep() {
  if (!getCurrentUser()) return;
  const layer = _topBackLayer();
  if (layer) { _closeBackLayer(layer); return; }
  const section = _currentSection();
  if (section === 'management' && navState !== 'home') { goBack(); return; }
  if (section !== 'landing') showLandingScreen();
}

function syncBackGuard() {
  if (backGuardSkipPop) return;
  const guarded = history.state?.appBackGuard === true;
  if (!_atBackRoot() && !guarded) {
    history.pushState({ appBackGuard: true }, '');
  } else if (_atBackRoot() && guarded) {
    backGuardSkipPop = true;
    history.back();
  }
}

window.addEventListener('popstate', () => {
  if (backGuardSkipPop) { backGuardSkipPop = false; return; }
  appBackStep();
  syncBackGuard();
});

document.addEventListener('click', () => setTimeout(syncBackGuard, 0), true);

// Refresh the debts screen when the app returns to the foreground while it is showing,
// so debt updates made from another device/session appear without manual re-entry.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  const active = document.querySelector('.page.active');
  if (active && active.id === 'page-debts') loadDebts();
  if (active?.id === 'page-blue-table' && document.getElementById('bt-withdrawals-tab')?.classList.contains('active')) {
    renderWithdrawalRows();
  }
});

// Compatibility shim — existing in-page buttons call navigate()
function navigate(page) {
  if (page === 'home') { showHome(); return; }
  openPage(page);
}

async function loadPageData(page) {
  try {
    switch (page) {
      case 'dashboard':   await loadDashboard();    break;
      case 'control':     await loadDashboard(); syncControlPage(); break;
      case 'funds':       await loadFunds();        break;
      case 'blue-table':  await loadBlueTable();    break;
      case 'debts':         await loadDebts();        break;
      case 'player-debts':  await loadPlayerDebts();  break;
      case 'history':       await loadHistory();      break;
      case 'players':     await loadPlayers();      break;
      case 'player-rankings': await PlayerRankings.show(); break;
      case 'settlement':  loadSettlementPage();     break;
      case 'meetings':    await loadMeetings();     break;
      case 'event-expenses': await window.EventExpenses.open(); break;
    }
  } catch (e) {
    showNotif('שגיאה בטעינת הדף: ' + e.message, 'error');
  }
}


// ============================================================
// נזיל נוסף — additional liquid funds (teams + branch)
// ============================================================
function liquidExtraParts(cp) {
  cp = cp || {};
  const otherName = (cp.bit_other_name || '').trim() || 'ביט אחר';
  const maor   = [['בנק מאור', n(cp.bank_maor)], ['כיס פרטי מאור', n(cp.pocket_maor)], ['כיס פרטי רוית', n(cp.pocket_ravit)]];
  const ido    = [['בנק עידו', n(cp.bank_ido)], ['כיס פרטי עידו', n(cp.pocket_ido)], ['כיס פרטי דורין', n(cp.pocket_dorin)]];
  if (cp.bit_other_team === 'maor') maor.push([otherName, n(cp.bit_other_amount)]);
  if (cp.bit_other_team === 'ido')  ido.push([otherName, n(cp.bit_other_amount)]);
  const branch = [['בנק לאומי', n(cp.bank_leumi)]];
  const sum    = a => a.reduce((s, r) => s + r[1], 0);
  const m = sum(maor), i = sum(ido), b = sum(branch);
  return { maor, ido, branch, maorTotal: m, idoTotal: i, branchTotal: b, total: m + i + b };
}

function switchFundsTab(which) {
  document.getElementById('funds-tab-regular').hidden = which !== 'regular';
  document.getElementById('funds-tab-extra').hidden   = which !== 'extra';
  document.getElementById('fm-tab-regular').classList.toggle('active', which === 'regular');
  document.getElementById('fm-tab-extra').classList.toggle('active', which === 'extra');
}

// ============================================================
// PAGE 1 — DASHBOARD
// ============================================================
async function loadDashboard() {
  probeFundsDetailColumn();
  // Refresh current_period from DB
  try {
    const rows = await dbGet('current_period', '?id=eq.1');
    if (rows && rows.length) { currentPeriod = rows[0]; initSliderPercentsFromPeriod(currentPeriod); }
  } catch {}

  const cp = currentPeriod || {};

  const f = calcPeriodFigures(cp);
  const { liquid, total, counterIls, badbeatFull, profit } = f;  // רווח מוצג = חישוב לפי הסליידרים, או ערך ידני אם הוזן
  const half     = profit / 2;
  const idoNet   = half - n(cp.debt_ido);
  const maorNet  = half - n(cp.debt_maor);

  setText('val-liquid',          fmt(liquid));
  const _bitSum  = n(cp.bit_maor) + n(cp.bit_ido) + n(cp.bit_ravit) + n(cp.bit_dorin);
  const _pbSum   = n(cp.paybox_maor) + n(cp.paybox_ido);
  const _ccSum   = n(cp.cashcash_ido) + n(cp.cashcash_maor);
  const _parts   = [_bitSum > 0 && 'ביט', _pbSum > 0 && 'פייבוקס', _ccSum > 0 && 'קאשקאש'].filter(Boolean);
  const _extra = liquidExtraParts(cp);
  if (_extra.total > 0) _parts.push('נזיל נוסף');
  setText('val-liquid-sub', _parts.join(' + '));
  setText('val-total',           fmt(total));
  setText('val-counter-ils',     fmt(counterIls));
  setText('val-counter-sub',     n(cp.counter) ? `${fmt(cp.counter)} צ'` : '');
  setText('val-badbeat-full-ils', fmt(badbeatFull));  // הכרטיס מציג תמיד את מלוא ה-BadBeat; הסליידר משפיע רק על הרווח
  setText('val-badbeat-full-sub', n(cp.badbeat) ? `${fmt(cp.badbeat)} צ'` + (getBBPercent() < 100 ? ` · ${Math.round(getBBPercent())}% בחישוב הרווח` : '') : '');
  setText('val-profit',          fmt(profit));
  setText('val-profit-sub',      getManualProfit(cp) != null ? 'ערך ידני' : '');
  setRemainLiquid(liquid, profit);
  updateUtilizationMeter(liquid, profit, f.counterIls, f.badbeatFull);
  setText('val-profit-ido',      fmt(half));
  setText('val-profit-maor',     fmt(half));
  setText('val-profit-ido-net',  '₪' + fmt(idoNet));
  setText('val-profit-maor-net', '₪' + fmt(maorNet));
  const debtTotal = n(cp.debt_ido) + n(cp.debt_maor) + otherPlayersDebtTotal();
  setText('val-debt-total', fmt(debtTotal));

  setText('val-bank-leumi', fmt(n(cp.bank_leumi)));

  // Rake control card
  const rakeApp     = n(cp.rake_app);
  const controlCard = document.getElementById('rake-control-card');
  if (rakeApp > 0 && controlCard) {
    controlCard.hidden = false;
    const gap = profit - rakeApp;
    const pct = Math.abs(gap) / rakeApp * 100;
    const gapColor = pct > 10 ? 'var(--negative)' : 'var(--positive)';
    setText('ctrl-rake',   '₪' + fmt(rakeApp));
    setText('ctrl-profit', '₪' + fmt(profit));
    const gapEl = document.getElementById('ctrl-gap');
    if (gapEl) {
      gapEl.textContent = (gap >= 0 ? '+' : '') + '₪' + fmt(gap) + ' (' + pct.toFixed(1) + '%)';
      gapEl.style.color = gapColor;
    }
  } else if (controlCard) {
    controlCard.hidden = true;
  }

  // Dynamic profit card colour
  const profitEl = document.getElementById('sv-profit');
  if (profitEl) {
    profitEl.className = 'stat-value ' + (profit >= 0 ? 'positive' : 'negative');
  }
  const profitCard = document.getElementById('card-profit');
  if (profitCard) {
    profitCard.className = 'stat-card ' + (profit >= 0 ? 'positive' : 'negative');
  }

  // Blue table summary for dashboard card
  refreshBTSummary();
  syncDashBBSlider();
  syncCounterSliders();
  mirrorControlPage();
}

function syncDashBBSlider() {
  const pct = getBBPercent();
  ['dash-bb-percent', 'pd-bb-percent'].forEach(id => {
    const s = document.getElementById(id);
    if (s && document.activeElement !== s) s.value = String(Math.round(pct));
  });
  ['dash-bb-percent-val', 'pd-bb-percent-val'].forEach(id => {
    const l = document.getElementById(id);
    if (l) l.textContent = Math.round(pct) + '%';
  });
  updateSliderAmounts();
}

// סכום קטן ליד אחוז הסליידר (תצוגה בלבד, מסך תרחישים): אותו חישוב כמו counterKeepIls / bbKeepIls
function updateSliderAmounts() {
  const cp = currentPeriod || {};
  const set = (id, chips, pct) => {
    const el = document.getElementById(id);
    if (el) el.textContent = '₪' + fmt(Math.round(chipsToIls(n(chips) * pct / 100)));
  };
  set('pd-bb-amt', cp.badbeat, getBBPercent());
  set('pd-remain-amt', cp.counter, remainCounterPct);
  const selEl = document.getElementById('pd-val-sel');
  if (selEl) selEl.textContent = fmt(Math.round(chipsToIls(n(cp.badbeat) * getBBPercent() / 100 + n(cp.counter) * remainCounterPct / 100)));
}

// ============================================================
// PAGE 2 — FUNDS
// ============================================================
async function loadFunds() {
  const cp = currentPeriod || {};

  setVal('bit_maor',      cp.bit_maor    || '');
  setVal('bit_ido',       cp.bit_ido     || '');
  setVal('bit_ravit',     cp.bit_ravit   || '');
  setVal('bit_dorin',     cp.bit_dorin   || '');
  setVal('paybox_maor',   cp.paybox_maor || '');
  setVal('paybox_ido',    cp.paybox_ido  || '');
  setVal('cashcash_ido',  cp.cashcash_ido  || '');
  setVal('cashcash_maor', cp.cashcash_maor || '');
  setVal('rake_app',        cp.rake_app  || '');
  setVal('bank_maor', cp.bank_maor || '');
  setVal('bank_ido', cp.bank_ido || '');
  setVal('pocket_maor', cp.pocket_maor || '');
  setVal('pocket_ravit', cp.pocket_ravit || '');
  setVal('pocket_ido', cp.pocket_ido || '');
  setVal('pocket_dorin', cp.pocket_dorin || '');
  setVal('bit_other_amount', cp.bit_other_amount || '');
  const bonEl = document.getElementById('bit_other_name');
  if (bonEl && bonEl.textContent !== (cp.bit_other_name || '')) bonEl.textContent = cp.bit_other_name || '';
  document.querySelectorAll('input[name=bit_other_team]').forEach(r => { r.checked = r.value === cp.bit_other_team; });

  initPayboxSubtitles();
  initBitOtherName();

  // Counter + BadBeat
  setVal('counter-value', cp.counter || '');
  setVal('badbeat-value', cp.badbeat || '');
  setVal('bank_leumi', cp.bank_leumi || '');
  updateCounterDisplay();
  updateBadBeatDisplay();
  updateExtraTabAvailability();
  updateFundsSummary();
}

// Disable the נזיל נוסף tab inputs until the extra columns exist in Supabase
// (migration run). Prevents entering amounts that cannot persist and would
// silently skip close-period reset/history.
function updateExtraTabAvailability() {
  const ok = extraSchemaReady();
  const warn = document.getElementById('extra-schema-warn');
  if (warn) warn.hidden = ok;
  document.querySelectorAll('#funds-tab-extra input, #funds-tab-extra button').forEach(el => { el.disabled = !ok; });
  const bon = document.getElementById('bit_other_name');
  if (bon) bon.contentEditable = ok ? 'true' : 'false';
}

// ביט אחר name edits: PayBox-rename principle - plain heading text, tap to edit,
// Enter/blur saves through the normal funds save.
function initBitOtherName() {
  const el = document.getElementById('bit_other_name');
  if (!el || el.dataset.bound) return;
  el.dataset.bound = '1';
  el.addEventListener('blur', () => onFundsBlur());
  el.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); el.blur(); } });
}

function updateFundsSummary() {
  const g = id => parseFloat(document.getElementById(id)?.value) || 0;
  const liquid = g('bit_maor') + g('bit_ido') + g('bit_ravit') + g('bit_dorin') + g('paybox_maor') + g('paybox_ido') + g('cashcash_ido') + g('cashcash_maor');
  const _boTeam = document.querySelector('input[name=bit_other_team]:checked')?.value;
  const extra = g('bank_maor') + g('bank_ido') + g('pocket_maor') + g('pocket_ravit') + g('pocket_ido') + g('pocket_dorin') + (_boTeam ? g('bit_other_amount') : 0) + (parseFloat(document.getElementById('bank_leumi')?.value) || 0);
  const liquidWithExtra = liquid + extra;
  setText('funds-extra', '₪' + fmt(extra));
  const total  = liquid + n(currentPeriod?.debt_ido) + n(currentPeriod?.debt_maor) + otherPlayersDebtTotal();

  const totalWithExtra = total + extra;
  setText('funds-liquid', '₪' + fmt(liquidWithExtra));
  setText('funds-total',  '₪' + fmt(totalWithExtra));
}

async function saveFunds() {
  try {
    const g = id => parseFloat(document.getElementById(id)?.value) || 0;
    const data = {
      bit_maor: g('bit_maor'),    bit_ido: g('bit_ido'),
      bit_ravit: g('bit_ravit'),  bit_dorin: g('bit_dorin'),
      paybox_maor: g('paybox_maor'), paybox_ido: g('paybox_ido'),
      cashcash_ido: g('cashcash_ido'), cashcash_maor: g('cashcash_maor'),
      rake_app: g('rake_app'),
      bank_leumi: g('bank_leumi'),
      bank_maor: g('bank_maor'), bank_ido: g('bank_ido'),
      pocket_maor: g('pocket_maor'), pocket_ravit: g('pocket_ravit'),
      pocket_ido: g('pocket_ido'), pocket_dorin: g('pocket_dorin'),
      bit_other_amount: g('bit_other_amount'),
      bit_other_name: document.getElementById('bit_other_name')?.textContent.trim() || '',
      bit_other_team: document.querySelector('input[name=bit_other_team]:checked')?.value || '',
      updated_at: now()
    };

    let savedExtra = true;
    if (!extraSchemaReady()) {
      EXTRA_SCHEMA_KEYS.forEach(k => delete data[k]);
      savedExtra = false;
    }
    await dbPatch('current_period', '?id=eq.1', data);
    Object.assign(currentPeriod, data);
    showNotif(savedExtra ? '✅ כספים נשמרו' : '⚠️ נשמר ללא ״נזיל נוסף״ — חסרה הרצת SQL חד-פעמית', savedExtra ? 'success' : 'info');
  } catch (e) {
    showNotif('שגיאה בשמירה: ' + e.message, 'error');
  }
}

let fundsSaveTimer = null;
function onFundsInput() {
  updateFundsSummary();
  clearTimeout(fundsSaveTimer);
  fundsSaveTimer = setTimeout(saveFunds, 700);
}
function onFundsBlur() {
  clearTimeout(fundsSaveTimer);
  saveFunds();
}

// ============================================================
// PAGE 3 — BLUE TABLE
// ============================================================
function switchBlueTab(tab) {
  openBlueTab(tab);
}

// Hide the blue-table expense/withdrawal summary bar on the commitments sub-tab
function updateBlueSummaryVisibility() {
  const bar = document.getElementById('bt-summary-bar');
  if (!bar) return;
  const onCommitments =
    document.getElementById('bt-rakeback')?.classList.contains('active') &&
    document.getElementById('rb-sub-commitments')?.style.display !== 'none';
  bar.style.display = onCommitments ? 'none' : '';
}

async function loadBlueTable() {
  // Refresh players list in case it changed
  try { players = (await dbGet('players', '?order=name.asc')) || []; } catch {}

  initAllPlayerACs();

  // Set today's date on withdrawal form if empty
  const wdDate = document.getElementById('wd-date');
  if (wdDate && !wdDate.value) wdDate.value = today();

  // Counter + BadBeat are now loaded via loadFunds()

  await Promise.all([
    loadRakebackTable(),
    loadTournamentsTable(),
    loadBonusesTable(),
    loadReferralsTable(),
    loadWithdrawalsTable(),
    loadExpensesTable()
  ]);

  await refreshBTSummary();
}

// ============================================================
// PLAYER AUTOCOMPLETE WIDGET
// ============================================================
function initPlayerAC(wrapId, hiddenId, filterFn, onSelect) {
  const wrap = document.getElementById(wrapId);
  if (!wrap) return;
  if (wrap.dataset.acInit) return; // already wired up — listeners stay, list refreshes via global players
  wrap.dataset.acInit = '1';

  const textInput  = wrap.querySelector('.player-ac-input');
  const hiddenInput = document.getElementById(hiddenId);
  const listEl     = wrap.querySelector('.player-ac-list');

  function getList() {
    return filterFn ? players.filter(filterFn) : [...players];
  }

  function renderList(list) {
    if (!list.length) { listEl.style.display = 'none'; return; }
    listEl.innerHTML = list.map(p => {
      const nick = escHtml(p.nickname || p.name);
      const sub  = p.nickname ? `<span class="player-ac-sub">${escHtml(p.name)}</span>` : '';
      return `<li class="player-ac-item" data-id="${p.id}">${nick}${sub}</li>`;
    }).join('');
    listEl.style.display = 'block';
    listEl.querySelectorAll('.player-ac-item').forEach(li => {
      li.addEventListener('mousedown', e => {
        e.preventDefault();
        const p = getList().find(x => x.id === li.dataset.id);
        if (!p) return;
        hiddenInput.value      = p.id;
        textInput.value        = p.nickname || p.name;
        acPlayerData[hiddenId] = p;
        listEl.style.display   = 'none';
        if (onSelect) onSelect(p);
      });
    });
  }

  textInput.addEventListener('input', () => {
    const q = textInput.value.trim().toLowerCase();
    hiddenInput.value = '';
    delete acPlayerData[hiddenId];
    if (!q) { listEl.style.display = 'none'; return; }
    renderList(getList().filter(p =>
      (p.nickname || '').toLowerCase().includes(q) ||
      (p.name || '').toLowerCase().includes(q)
    ));
  });

  textInput.addEventListener('focus', () => {
    const q = textInput.value.trim().toLowerCase();
    const all = getList();
    renderList(q ? all.filter(p =>
      (p.nickname || '').toLowerCase().includes(q) ||
      (p.name || '').toLowerCase().includes(q)
    ) : all);
  });

  textInput.addEventListener('blur', () => {
    setTimeout(() => { listEl.style.display = 'none'; }, 150);
  });
}

function clearPlayerAC(hiddenId) {
  const wrap = document.getElementById(hiddenId + '-wrap');
  if (wrap) {
    const inp  = wrap.querySelector('.player-ac-input');
    const list = wrap.querySelector('.player-ac-list');
    if (inp)  inp.value = '';
    if (list) list.style.display = 'none';
  }
  const hid = document.getElementById(hiddenId);
  if (hid) hid.value = '';
  delete acPlayerData[hiddenId];
}

function rakebackActive(p) {
  if (!((p.rakeback_percent || 0) > 0)) return false;
  if (!p.rakeback_until) return true;          // no expiry date = always active
  return p.rakeback_until >= today();          // inclusive of the expiry day itself
}

function rakebackCellLabel(p) {
  if (p.rakeback_percent == null || p.rakeback_percent === '') return '—';
  let s = p.rakeback_percent + '%';
  if (p.rakeback_until) {
    const expired = p.rakeback_until < today();
    s += expired
      ? ` <span style="color:var(--negative)">· פג ${fmtDate(p.rakeback_until)}</span>`
      : ` <span style="color:var(--text-muted)">· עד ${fmtDate(p.rakeback_until)}</span>`;
  }
  return s;
}

function initAllPlayerACs() {
  // rb-player: only players with active rakeback (percent > 0 and not expired)
  initPlayerAC('rb-player-wrap', 'rb-player',
    p => rakebackActive(p),
    () => updateRakebackCalc()
  );
  initPlayerAC('tn-player-wrap', 'tn-player', null);
  initPlayerAC('bn-player-wrap', 'bn-player', null);
  initPlayerAC('ref-from-wrap',  'ref-from',  null);
  initPlayerAC('ref-to-wrap',    'ref-to',    null);
  initPlayerAC('wd-player-wrap', 'wd-player', null);
  initPlayerAC('pd-player-wrap', 'pd-player', null);
  initPlayerAC('npd-player-wrap', 'npd-player', null);
}

// — Counter —
function updateCounterDisplay() {
  updateBadBeatDisplay(); // keep total-ils in sync
}

async function saveCounter() {
  try {
    const val = parseFloat(document.getElementById('counter-value').value) || 0;
    await dbPatch('current_period', '?id=eq.1', { counter: val, updated_at: now() });
    currentPeriod.counter = val;
    showNotif('✅ Counter נשמר בהצלחה');
    loadDashboard();
  } catch (e) {
    showNotif('שגיאה: ' + e.message, 'error');
  }
}

let counterSaveTimer = null;
function onCounterInput() {
  updateCounterDisplay();
  clearTimeout(counterSaveTimer);
  counterSaveTimer = setTimeout(saveCounter, 700);
}
function onCounterBlur() {
  clearTimeout(counterSaveTimer);
  saveCounter();
}

// — BadBeat —
// אחוז ה-BadBeat בחישוב הרווח. נשמר ב-current_period.bb_keep_percent ונטען מחדש בכל כניסה
// (אושר ע"י מאור 14.11); עמודה ריקה (null) = ברירת המחדל 100%, וגם בתחילת כל תקופה חדשה.
const BB_DEFAULT_PCT = 35;
let bbSliderPct = BB_DEFAULT_PCT;
let bbSliderInitDone = false;
function getBBPercent() {
  return bbSliderPct;
}
// עמודות השמירה של הסליידרים הן תוספת חדשה לסופבייס; בלי ההטמעה נשמר לסשן בלבד
function sliderPersistReady() {
  return !!(currentPeriod && Object.prototype.hasOwnProperty.call(currentPeriod, 'bb_keep_percent'));
}
function initSliderPercentsFromPeriod(cp) {
  // BadBeat: בכל פתיחת אפליקציה מתחיל ב-35% (הערך השמור לא נטען). רק בטעינה הראשונה —
  // טעינות חוזרות של הדשבורד לא דורסות הזזה של הסליידר באמצע שימוש.
  if (!bbSliderInitDone) { bbSliderPct = BB_DEFAULT_PCT; bbSliderInitDone = true; }
  remainCounterPct = (cp && cp.counter_keep_percent != null) ? Math.min(100, Math.max(0, n(cp.counter_keep_percent))) : 100;
}
async function persistSliderPercents() {
  if (!sliderPersistReady()) return;
  try {
    const body = { bb_keep_percent: Math.round(bbSliderPct), counter_keep_percent: Math.round(remainCounterPct), updated_at: now() };
    await dbPatch('current_period', '?id=eq.1', body);
    currentPeriod.bb_keep_percent = body.bb_keep_percent;
    currentPeriod.counter_keep_percent = body.counter_keep_percent;
  } catch (e) {
    showNotif('מיקום הסליידר לא נשמר — יתאפס ביציאה מהאתר: ' + e.message, 'error');
  }
}

function updateBadBeatDisplay() {
  const bb  = parseFloat(document.getElementById('badbeat-value')?.value) || 0;
  const ctr = parseFloat(document.getElementById('counter-value')?.value) || 0;
  const pct = getBBPercent();
  setText('counter-total-ils', '₪' + fmt(chipsToIls(ctr + bb * pct / 100)));
}

function onDashBBSliderInput(el) {
  const slider = el || document.getElementById('dash-bb-percent');
  if (!slider) return;
  clearManualProfitInMemory();   // הזזת סליידר מעדכנת את הרווח תמיד — ערך ידני מתבטל
  bbSliderPct = Math.min(100, Math.max(0, parseFloat(slider.value) || 0));
  syncDashBBSlider();
  updateBadBeatDisplay();
  refreshDashboardProfitCards();
}

function refreshDashboardProfitCards() {
  const cp = currentPeriod || {};
  const f = calcPeriodFigures(cp);
  const { liquid, total, counterIls, badbeatFull, profit } = f;
  const half        = profit / 2;
  setText('val-badbeat-full-ils', fmt(badbeatFull));  // הכרטיס מציג תמיד את מלוא ה-BadBeat; הסליידר משפיע רק על הרווח
  setText('val-badbeat-full-sub', n(cp.badbeat) ? `${fmt(cp.badbeat)} צ'` + (getBBPercent() < 100 ? ` · ${Math.round(getBBPercent())}% בחישוב הרווח` : '') : '');
  setText('val-profit', fmt(profit));
  setText('val-profit-sub', getManualProfit(cp) != null ? 'ערך ידני' : '');
  setRemainLiquid(liquid, profit);
  updateUtilizationMeter(liquid, profit, f.counterIls, f.badbeatFull);
  setText('val-profit-ido', fmt(half));
  setText('val-profit-maor', fmt(half));
  setText('val-profit-ido-net', '₪' + fmt(half - n(cp.debt_ido)));
  setText('val-profit-maor-net', '₪' + fmt(half - n(cp.debt_maor)));
  const profitEl = document.getElementById('sv-profit');
  if (profitEl) profitEl.className = 'stat-value ' + (profit >= 0 ? 'positive' : 'negative');
  const profitCard = document.getElementById('card-profit');
  if (profitCard) profitCard.className = 'stat-card ' + (profit >= 0 ? 'positive' : 'negative');
  const rakeApp = n(cp.rake_app);
  const controlCard = document.getElementById('rake-control-card');
  if (rakeApp > 0 && controlCard) {
    const gap = profit - rakeApp;
    const pctGap = Math.abs(gap) / rakeApp * 100;
    setText('ctrl-profit', '₪' + fmt(profit));
    const gapEl = document.getElementById('ctrl-gap');
    if (gapEl) {
      gapEl.textContent = (gap >= 0 ? '+' : '') + '₪' + fmt(gap) + ' (' + pctGap.toFixed(1) + '%)';
      gapEl.style.color = pctGap > 10 ? 'var(--negative)' : 'var(--positive)';
    }
  }
  mirrorControlPage();
}

// ============================================================
// חישוב מרכזי משותף — רווח התקופה לפי הסליידרים (או ערך ידני אם הוזן)
// רווח = סה"כ בקופה − קאונטר × אחוז ההשארה במועדון − BadBeat × אחוז בחישוב
// ============================================================
function calcPeriodFigures(cp) {
  cp = cp || {};
  const liquid = n(cp.bit_maor) + n(cp.bit_ido) + n(cp.bit_ravit) + n(cp.bit_dorin) + n(cp.paybox_maor) + n(cp.paybox_ido) + n(cp.cashcash_ido) + n(cp.cashcash_maor) + liquidExtraParts(cp).total;
  const total  = liquid + n(cp.debt_ido) + n(cp.debt_maor) + otherPlayersDebtTotal();
  const counterIls  = chipsToIls(n(cp.counter));
  const badbeatFull = chipsToIls(n(cp.badbeat));
  const counterKeepIls = chipsToIls(n(cp.counter) * remainCounterPct / 100);
  const bbKeepIls      = chipsToIls(n(cp.badbeat) * getBBPercent() / 100);
  const computed = total - counterKeepIls - bbKeepIls;
  const profit   = effectiveProfit(cp, computed);
  return { liquid, total, counterIls, badbeatFull, counterKeepIls, bbKeepIls, computed, profit };
}

// אחוז הקאונטר שמופחת מהרווח ("כמה מהקאונטר להשאיר במועדון"). נשמר ב-current_period.counter_keep_percent
// ונטען מחדש בכל כניסה; עמודה ריקה (null) = ברירת המחדל 100%, וגם בתחילת כל תקופה חדשה.
let remainCounterPct = 100;
function setRemainLiquid(liquid, profit) {
  const el = document.getElementById('val-remain-liquid');
  if (!el) return;
  setText('val-remain-liquid', fmt(liquid - profit));
}

function syncCounterSliders() {
  ['remain-counter-pct', 'pd-remain-pct'].forEach(id => {
    const s = document.getElementById(id);
    if (s && document.activeElement !== s) s.value = String(Math.round(remainCounterPct));
  });
  ['remain-counter-pct-val', 'pd-remain-pct-val'].forEach(id => {
    const l = document.getElementById(id);
    if (l) l.textContent = Math.round(remainCounterPct) + '%';
  });
  updateSliderAmounts();
}

/* מד בטיחות המשיכה (page-control) —
   Counter מלא (100%) + BadBeat × האחוז שנבחר בסליידר = כיסוי נדרש.
   המשיכה הנבחרת = הרווח המוצג (מחושב או ידני). תצוגה בלבד. */
function updateUtilizationMeter(liquid, profit, counterFull, bbFull) {
  const meter = document.getElementById('pd-meter');
  if (!meter) return;
  const bbPct = getBBPercent();
  const bbCover = bbFull * bbPct / 100;
  const cover = counterFull + bbCover;
  const maxW = Math.max(0, liquid - cover);
  const after = liquid - profit;
  const margin = after - cover;
  const baseGap = Math.max(0, cover - liquid);
  setText('pd-meter-required', fmt(profit));
  setText('pd-meter-max', fmt(maxW));
  setText('pd-mn-liquid', fmt(liquid));
  setText('pd-mn-counter', fmt(counterFull));
  setText('pd-mn-bbfull', fmt(bbFull));
  setText('pd-mn-bbpct', fmt(bbPct));
  setText('pd-mn-bb', fmt(bbCover));
  setText('pd-mn-cover', fmt(cover));
  setText('pd-mn-max', fmt(maxW));
  setText('pd-mn-profit', fmt(profit));
  setText('pd-mn-remain', fmt(after));
  setText('pd-mn-margin', (margin < 0 ? '−' : '') + fmt(Math.abs(margin)));
  const gapRow = document.getElementById('pd-mn-basegap');
  if (gapRow) gapRow.hidden = baseGap <= 0;
  setText('pd-mn-basegap-val', fmt(baseGap));
  const remLabel = document.getElementById('pd-meter-remain-label');
  if (remLabel) remLabel.textContent = margin >= 0 ? 'יתרת ביטחון' : 'חוסר בכיסוי';
  setText('pd-meter-remain-val', fmt(Math.abs(margin)));
  const fill = document.getElementById('pd-meter-fill');
  meter.classList.remove('is-low', 'is-high', 'is-over', 'is-empty');
  if (liquid > 0 || cover > 0) {
    const ratio = cover > 0 ? Math.min(100, Math.max(0, after / cover * 100)) : 100;
    if (fill) fill.style.width = ratio + '%';
    meter.classList.add(margin < 0 ? 'is-over' : (cover > 0 && margin < cover * 0.2) ? 'is-high' : 'is-low');
  } else {
    if (fill) fill.style.width = '0%';
    meter.classList.add('is-empty');
  }
}

// הזזת סליידר מעדכנת את הרווח תמיד — אם הוזן ערך ידני הוא מתבטל (הביטול נשמר ב-DB בסיום ההזזה)
let _manualClearPending = false;
function clearManualProfitInMemory() {
  if (currentPeriod && currentPeriod.manual_profit != null) {
    currentPeriod.manual_profit = null;
    _manualClearPending = true;
  }
}
async function persistClearedManualProfit() {
  if (!_manualClearPending || !manualProfitReady()) return;
  _manualClearPending = false;
  try {
    await dbPatch('current_period', '?id=eq.1', { manual_profit: null, updated_at: now() });
  } catch (e) {
    showNotif('שגיאה בעדכון הרווח: ' + e.message, 'error');
  }
}

// עריכת רווח בלחיצה על המספר: 'total' = רווח כללי, 'maor'/'ido' = חלק שותף (הרווח הכללי יהיה כפול)
let profitEditTarget = null;
function editProfitValue(ev, who) {
  if (ev) ev.stopPropagation();
  if (!manualProfitReady()) { showNotif('נדרש להריץ את עדכון ה-SQL בסופבייס', 'error'); return; }
  const row = document.getElementById('pd-profit-edit-row');
  const inp = document.getElementById('pd-profit-edit-input');
  if (!row || !inp) return;
  profitEditTarget = (who === 'maor' || who === 'ido') ? who : 'total';
  const f = calcPeriodFigures(currentPeriod || {});
  const cur = profitEditTarget === 'total' ? f.profit : f.profit / 2;
  inp.value = Math.round(cur * 100) / 100;
  setText('pd-profit-edit-label', profitEditTarget === 'total'
    ? 'רווח כללי ידני'
    : `רווח ידני — ${profitEditTarget === 'ido' ? 'עידו' : 'מאור'} · הרווח הכללי יהיה כפול`);
  row.hidden = false;
  inp.focus();
  inp.select();
}
function cancelProfitEdit() {
  const row = document.getElementById('pd-profit-edit-row');
  if (row) row.hidden = true;
  profitEditTarget = null;
}
async function saveProfitEdit() {
  const inp = document.getElementById('pd-profit-edit-input');
  const v = inp ? parseFloat(inp.value) : NaN;
  if (!isFinite(v) || v < 0) { showNotif('אנא הזן סכום תקין', 'error'); return; }
  const total = profitEditTarget === 'total' ? v : v * 2;
  cancelProfitEdit();
  await setManualProfitValue(total);
}
async function setManualProfitValue(val) {
  if (!manualProfitReady()) { showNotif('נדרש להריץ את עדכון ה-SQL בסופבייס', 'error'); return; }
  try {
    await dbPatch('current_period', '?id=eq.1', { manual_profit: val, updated_at: now() });
    currentPeriod.manual_profit = val;
    loadDashboard();
    renderDashDetail();
  } catch (e) {
    showNotif('שגיאה בשמירת רווח ידני: ' + e.message, 'error');
  }
}

function onRemainCounterSliderInput(el) {
  const slider = el || document.getElementById('remain-counter-pct');
  if (!slider) return;
  clearManualProfitInMemory();   // הזזת סליידר מעדכנת את הרווח תמיד — ערך ידני מתבטל
  remainCounterPct = Math.min(100, Math.max(0, parseFloat(slider.value) || 0));
  syncCounterSliders();
  refreshDashboardProfitCards();
}
async function onRemainCounterSliderChange() {
  await persistClearedManualProfit();
  await persistSliderPercents();
}

// ============================================================
// בקרה - תרחישים (page-control) — שיקוף תצוגה בלבד מכרטיסי הבקרה
// הקיימים. לא מחשב דבר מחדש: מעתיק את הערכים שכבר חושבו.
// ============================================================
const PD_MIRROR = [
  ['val-total', 'pd-val-total'],
  ['val-liquid', 'pd-val-liquid'],
  ['val-liquid-sub', 'pd-note-liquid'],
  ['val-counter-ils', 'pd-val-counter-ils'],
  ['val-counter-sub', 'pd-note-counter'],
  ['val-badbeat-full-ils', 'pd-val-badbeat-full-ils'],
  ['val-badbeat-full-sub', 'pd-note-badbeat'],
  ['val-profit', 'pd-val-profit'],
  ['val-profit-sub', 'pd-val-profit-sub'],
  ['val-profit-ido', 'pd-val-profit-ido'],
  ['val-profit-maor', 'pd-val-profit-maor'],
  ['val-debt-total', 'pd-val-debt-total'],
  ['val-expenses-ils', 'pd-val-expenses-ils'],
  ['ctrl-rake', 'pd-ctrl-rake'],
  ['ctrl-profit', 'pd-ctrl-profit'],
  ['ctrl-gap', 'pd-ctrl-gap'],
];
function mirrorControlPage() {
  if (!document.getElementById('page-control')) return;
  for (const [from, to] of PD_MIRROR) {
    const src = document.getElementById(from), dst = document.getElementById(to);
    if (src && dst) dst.textContent = src.textContent;
  }
  const sv = document.getElementById('sv-profit');
  const pdSv = document.getElementById('pd-sv-profit');
  if (sv && pdSv) pdSv.className = 'pd-profit-value' + (sv.classList.contains('negative') ? ' negative' : '');
  const manualTag = document.getElementById('pd-val-profit-sub');
  if (manualTag) manualTag.hidden = !manualTag.textContent.trim();
  const rakeCard = document.getElementById('rake-control-card');
  const pdRake = document.getElementById('pd-rake-mini');
  if (rakeCard && pdRake) {
    // מסך התרחישים: בקרת הגבייה מוצגת תמיד, גם כשהרייק 0 (בדשבורד הכרטיס מוסתר).
    pdRake.hidden = false;
    if (rakeCard.hidden) {
      const rakeApp = n(currentPeriod && currentPeriod.rake_app);
      const valProfit = document.getElementById('val-profit');
      setText('pd-ctrl-rake', '₪' + fmt(rakeApp));
      setText('pd-ctrl-profit', '₪' + (valProfit ? valProfit.textContent : '0'));
      setText('pd-ctrl-gap', '—');
    }
  }
}
function syncControlPage() {
  syncDashBBSlider();
  syncCounterSliders();
  mirrorControlPage();
}

async function onDashBBSliderChange() {
  await persistClearedManualProfit();
  await persistSliderPercents();
}

async function saveBadBeat() {
  try {
    const val = parseFloat(document.getElementById('badbeat-value').value) || 0;
    await dbPatch('current_period', '?id=eq.1', { badbeat: val, updated_at: now() });
    currentPeriod.badbeat = val;
    loadDashboard();
  } catch (e) {
    showNotif('שגיאה בשמירת BadBeat: ' + e.message, 'error');
  }
}

let badBeatSaveTimer = null;
function onBadBeatInput() {
  updateBadBeatDisplay();
  clearTimeout(badBeatSaveTimer);
  badBeatSaveTimer = setTimeout(saveBadBeat, 700);
}
function onBadBeatBlur() {
  clearTimeout(badBeatSaveTimer);
  saveBadBeat();
}

// — רווח ידני (נשמר ב-current_period.manual_profit; NULL = חישוב אוטומטי) —
async function saveManualProfit(inputId) {
  if (!manualProfitReady()) { showNotif('נדרש להריץ את עדכון ה-SQL בסופבייס', 'error'); return; }
  const val = parseFloat(document.getElementById(inputId || 'manual-profit-input')?.value);
  if (isNaN(val)) { showNotif('אנא הזן ערך רווח', 'error'); return; }
  await setManualProfitValue(val);
}
async function resetManualProfit() {
  if (!manualProfitReady()) return;
  try {
    await dbPatch('current_period', '?id=eq.1', { manual_profit: null, updated_at: now() });
    currentPeriod.manual_profit = null;
    loadDashboard();
    renderDashDetail();
  } catch (e) {
    showNotif('שגיאה באיפוס הרווח: ' + e.message, 'error');
  }
}

// — Bank Leumi —
async function saveBankLeumi() {
  try {
    const val = parseFloat(document.getElementById('bank_leumi')?.value) || 0;
    await dbPatch('current_period', '?id=eq.1', { bank_leumi: val, updated_at: now() });
    currentPeriod.bank_leumi = val;
  } catch (e) {
    showNotif('שגיאה בשמירת בנק לאומי: ' + e.message, 'error');
  }
}

let bankLeumiSaveTimer = null;
function onBankLeumiInput() {
  clearTimeout(bankLeumiSaveTimer);
  bankLeumiSaveTimer = setTimeout(saveBankLeumi, 700);
}
function onBankLeumiBlur() {
  clearTimeout(bankLeumiSaveTimer);
  saveBankLeumi();
}

// — Rakeback —
function updateRakebackCalc() {
  const p    = acPlayerData['rb-player'];
  const rake = parseFloat(document.getElementById('rb-rake')?.value) || 0;
  const pct  = parseFloat(p?.rakeback_percent) || 60;
  setText('rb-calc', fmt(rake * pct / 100) + ' צ\'יפים');
}

async function loadRakebackTable() {
  try {
    const data = await dbGet('blue_table_rakeback', '?order=created_at.desc&select=*,players(name,nickname)');
    const tbody = document.getElementById('rb-table-body');
    if (!data || !data.length) {
      tbody.innerHTML = '<div class="md-list-empty">אין רשומות בתקופה הנוכחית</div>';
      setText('bt-rb-summary', '');
      return;
    }
    tbody.innerHTML = data.map(r => `
      <div class="md-list-item">
        <div class="md-list-content">
          <div class="md-list-title">${playerLabel(r.players?.name, r.players?.nickname)}</div>
          <div class="md-list-subtitle">${fmtDate(r.created_at)} · גנייה: ${fmt(r.rake_taken)} צ' · ${fmt(r.rakeback_percent)}%</div>
        </div>
        <div class="md-list-trailing chips-color">${fmt(r.rakeback_amount)} צ'</div>
        <button class="md-icon-btn" onclick="deleteRecord('blue_table_rakeback','${r.id}','loadRakebackTable')" title="מחק">🗑️</button>
      </div>`).join('');
    const total = data.reduce((s, r) => s + n(r.rakeback_amount), 0);
    setText('bt-rb-summary', `סה"כ: ${fmt(total)} צ' | ₪${fmt(chipsToIls(total))}`);
  } catch (e) {
    showNotif('שגיאה בטעינת החזרי גנייה: ' + e.message, 'error');
  }
}

async function addRakeback() {
  const playerId = document.getElementById('rb-player').value;
  const rake     = parseFloat(document.getElementById('rb-rake').value);
  if (!playerId) { showNotif('אנא בחר שחקן', 'error'); return; }
  if (!rake || rake <= 0) { showNotif('אנא הזן כמות גנייה תקינה', 'error'); return; }

  const p      = acPlayerData['rb-player'];
  const pct    = parseFloat(p?.rakeback_percent) || 60;
  const amount = rake * pct / 100;

  try {
    await dbPost('blue_table_rakeback', {
      player_id: playerId, rake_taken: rake,
      rakeback_percent: pct, rakeback_amount: amount,
      created_by: getDisplayName(), created_at: now()
    });
    document.getElementById('rb-rake').value = '';
    setText('rb-calc', '0 צ\'יפים');
    clearPlayerAC('rb-player');
    showNotif('✅ רשומת החזר גנייה נוספה');
    closeSheet('rb-sheet');
    await loadRakebackTable();
    refreshBTSummary();
  } catch (e) {
    showNotif('שגיאה: ' + e.message, 'error');
  }
}

// ============================================================
// RAKEBACK REMINDER — per-user dismissal via localStorage
// ============================================================
async function checkRakebackReminders() {
  const user = getCurrentUser();
  if (!user) return;

  // Check if this user already dismissed today's reminder
  const todayKey = 'rct-dismissed-' + user + '-' + today();
  if (localStorage.getItem(todayKey)) return;

  // Load commitments (may not be loaded yet if user hasn't opened the blue table)
  let state = rctState;
  if (!state) {
    try {
      const rows = await dbGet('rakeback_commitments', '?id=eq.1');
      const data = rows && rows[0] && rows[0].data ? rows[0].data : null;
      state = (data && Array.isArray(data.people))
        ? { people: data.people }
        : { people: [] };
    } catch (e) { return; }
  }

  const todayStr = today();
  const due = (state.people || []).filter(person =>
    Array.isArray(person.payments) &&
    person.payments.some((d, i) => d === todayStr && !(person.paid && person.paid[i]))
  );

  if (due.length === 0) return;

  // Populate the list
  const list = document.getElementById('rct-reminder-list');
  if (!list) return;
  list.innerHTML = due.map(p => {
    const pct = p.percent != null && p.percent !== '' ? Math.round(p.percent * 1000) / 10 + '%' : '';
    return `<li>${escHtml(p.name || '—')}${pct ? `<span>${pct}</span>` : ''}</li>`;
  }).join('');

  const overlay = document.getElementById('rct-reminder-overlay');
  if (overlay) overlay.style.display = 'flex';
}

function closeRakebackReminder(dismiss = false) {
  const overlay = document.getElementById('rct-reminder-overlay');
  if (overlay) overlay.style.display = 'none';
  if (dismiss) {
    const user = getCurrentUser();
    if (user) localStorage.setItem('rct-dismissed-' + user + '-' + today(), '1');
  }
}

// ============================================================
// PLAYER DEBT DUE REMINDER — popup on a player's promised settlement date.
// Same per-user daily dismissal pattern as the rakeback reminder.
// ============================================================
async function checkDebtDueReminders() {
  const user = getCurrentUser();
  if (!user) return;

  // Check if this user already dismissed today's reminder
  const todayKey = 'pdd-dismissed-' + user + '-' + today();
  if (localStorage.getItem(todayKey)) return;

  // Players are loaded by loadInitialData; fetch only if that failed
  if (!players || !players.length) {
    try { players = (await dbGet('players', '?order=name.asc')) || []; } catch (e) { return; }
  }

  const todayStr = today();
  const due = (players || []).filter(p => p.debt_due_date === todayStr && n(p.debt) > 0 && !isOwnerPlayer(p));
  if (!due.length) return;

  const list = document.getElementById('pdd-reminder-list');
  if (!list) return;
  list.innerHTML = due.map(p =>
    `<li>${escHtml(cofferPlayerDebtName(p))}<span>₪${fmt(p.debt)}</span></li>`
  ).join('');

  const overlay = document.getElementById('pdd-reminder-overlay');
  if (overlay) overlay.style.display = 'flex';
}

function closeDebtDueReminder(dismiss = false) {
  const overlay = document.getElementById('pdd-reminder-overlay');
  if (overlay) overlay.style.display = 'none';
  if (dismiss) {
    const user = getCurrentUser();
    if (user) localStorage.setItem('pdd-dismissed-' + user + '-' + today(), '1');
  }
}

// ============================================================
// RAKEBACK COMMITMENTS TABLE (payment-tracking sub-tab)
// Stored as a single jsonb row in `rakeback_commitments` (id=1)
// ============================================================
let rctState     = null;
let rctSaveTimer = null;
let rctInited    = false;
const RCT_MIN_COLS = 11;
const RCT_VISIBLE_COLS = 3;   // payment columns shown by default (the latest ones)
let rctShowAllCols = false;   // display-only toggle: reveal earlier payment columns

// First payment column index currently visible (earlier columns are hidden by default)
function rctFirstVisibleCol() {
  if (rctShowAllCols) return 0;
  return Math.max(0, rctState.paymentCols - RCT_VISIBLE_COLS);
}

// Show/hide the toggle button and keep its label in sync with the hidden range
function rctRenderToggleColsBtn() {
  const btn = document.getElementById('rct-toggleColsBtn');
  if (!btn || !rctState) return;
  const hiddenCount = rctState.paymentCols - RCT_VISIBLE_COLS;
  if (hiddenCount <= 0) { btn.style.display = 'none'; return; }
  btn.style.display = '';
  btn.textContent = (rctShowAllCols ? 'הסתר פעימות 1-' : 'הצג פעימות 1-') + hiddenCount;
}

function switchRakebackSubTab(name) {
  const rec = document.getElementById('rb-sub-records');
  const com = document.getElementById('rb-sub-commitments');
  if (rec) rec.style.display = name === 'records'      ? '' : 'none';
  if (com) com.style.display = name === 'commitments'  ? '' : 'none';
  if (name === 'commitments') initRakebackCommitments();
  updateBlueSummaryVisibility();
}

async function initRakebackCommitments() {
  if (rctInited) return;
  rctInited = true;
  document.getElementById('rct-addRowBtn').addEventListener('click', rctAddRow);
  document.getElementById('rct-addColBtn').addEventListener('click', rctAddPaymentColumn);
  document.getElementById('rct-delColBtn').addEventListener('click', rctRemovePaymentColumn);
  document.getElementById('rct-exportExcelBtn').addEventListener('click', rctExportExcel);
  document.getElementById('rct-toggleColsBtn').addEventListener('click', () => {
    rctShowAllCols = !rctShowAllCols;
    rctRenderAll();
  });
  await rctLoadState();
  rctRenderAll();
}

async function rctLoadState() {
  try {
    const rows = await dbGet('rakeback_commitments', '?id=eq.1');
    const data = rows && rows[0] && rows[0].data ? rows[0].data : null;
    if (data && Array.isArray(data.people)) {
      rctState = { people: data.people, paymentCols: data.paymentCols > 0 ? data.paymentCols : RCT_MIN_COLS };
    } else {
      rctState = { people: [], paymentCols: RCT_MIN_COLS };
    }
  } catch (e) {
    rctState = { people: [], paymentCols: RCT_MIN_COLS };
    showNotif('שגיאה בטעינת טבלת ההתחייבויות: ' + e.message, 'error');
  }
}

function rctScheduleSave() {
  const pillText = document.getElementById('rct-savePillText');
  if (pillText) pillText.textContent = 'שומר…';
  const pill = document.getElementById('rct-savePill');
  if (pill) pill.style.opacity = '0.7';
  clearTimeout(rctSaveTimer);
  rctSaveTimer = setTimeout(rctPersist, 400);
}

async function rctPersist() {
  try {
    await dbPatch('rakeback_commitments', '?id=eq.1', { data: rctState, updated_at: now() });
    rctFlashSaved(true);
  } catch (e) {
    rctFlashSaved(false);
  }
}

function rctFlashSaved(ok) {
  const pill = document.getElementById('rct-savePill');
  const text = document.getElementById('rct-savePillText');
  if (pill) pill.style.opacity = '1';
  if (text) text.textContent = ok ? 'נשמר' : 'שמירה נכשלה';
}

function rctLastFilledPayment(payments) {
  for (let i = payments.length - 1; i >= 0; i--) {
    const v = payments[i];
    if (v !== '' && v !== null && v !== undefined && String(v).trim() !== '') return { value: v, index: i };
  }
  return null;
}

function rctFmtDateShort(iso) {
  const parts = String(iso || '').split('-'); // YYYY-MM-DD
  return parts.length === 3 ? parts[2] + '/' + parts[1] : String(iso || '');
}

function rctCountFilled(payments) {
  return payments.filter(v => v !== '' && v !== null && v !== undefined && String(v).trim() !== '').length;
}

function rctMakeCellInput(cls, value, placeholder, type) {
  const input = document.createElement('input');
  input.className = 'rct-cell ' + cls;
  input.type = type || 'text';
  if (type === 'number') input.step = '0.1';
  input.value = value === undefined || value === null ? '' : value;
  if (placeholder) input.placeholder = placeholder;
  return input;
}

function rctRenderHeader() {
  const headRow = document.getElementById('rct-headRow');
  headRow.querySelectorAll('th[data-paycol]').forEach(th => th.remove());
  const progressTh = document.getElementById('rct-progress-th');
  for (let i = rctFirstVisibleCol(); i < rctState.paymentCols; i++) {
    const th = document.createElement('th');
    th.setAttribute('data-paycol', i);
    th.textContent = (i + 1);
    headRow.insertBefore(th, progressTh);
  }
}

function rctPopulatePlayersList() {
  const dl = document.getElementById('rct-players-list');
  if (!dl) return;
  dl.innerHTML = (players || [])
    .map(p => `<option value="${escHtml(p.nickname || p.name)}"></option>`)
    .join('');
}

function rctUpdateRowData(rowIdx, field, value, payIdx) {
  const person = rctState.people[rowIdx];
  if (field === 'note') person.note = value;
  else if (field === 'name') person.name = value;
  else if (field === 'percent') person.percent = value === '' ? '' : parseFloat(value) / 100;
  else if (field === 'payment') {
    while (person.payments.length <= payIdx) person.payments.push('');
    person.payments[payIdx] = value; // date string (YYYY-MM-DD) or ''
    // when a date is cleared, also clear paid status
    if (!value) {
      if (!person.paid) person.paid = [];
      person.paid[payIdx] = false;
    }
  } else if (field === 'paid') {
    if (!person.paid) person.paid = [];
    person.paid[payIdx] = value;
  }
  rctScheduleSave();
  rctRenderProgress(rowIdx);
  rctUpdateFooter();
}

function rctRenderProgress(rowIdx) {
  const person = rctState.people[rowIdx];
  const filled = rctCountFilled(person.payments);
  const pct = Math.round((filled / rctState.paymentCols) * 100);
  const track = document.querySelector('[data-rct-track="' + rowIdx + '"]');
  const label = document.querySelector('[data-rct-label="' + rowIdx + '"]');
  if (track) track.style.width = pct + '%';
  if (label) {
    const last = rctLastFilledPayment(person.payments);
    label.textContent = filled + '/' + rctState.paymentCols + (last ? ' · אחרון: ' + rctFmtDateShort(last.value) : '');
  }
}

function rctUpdateFooter() {
  const el = document.getElementById('rct-rowCount');
  if (el) el.textContent = rctState.people.length + ' שמות בטבלה';
}

function rctRenderBody() {
  const tbody = document.getElementById('rct-tbody');
  tbody.innerHTML = '';

  if (rctState.people.length === 0) {
    const tr = document.createElement('tr');
    tr.className = 'rct-empty-row';
    const td = document.createElement('td');
    td.colSpan = 4 + (rctState.paymentCols - rctFirstVisibleCol());
    td.textContent = 'אין שמות בטבלה עדיין — לחצו על "＋ שם" כדי להתחיל';
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  rctState.people.forEach((person, rowIdx) => {
    const tr = document.createElement('tr');

    // Percent input (created first so the name picker can auto-fill it)
    const percentInput = rctMakeCellInput('rct-percent', person.percent === '' || person.percent === undefined ? '' : Math.round(person.percent * 1000) / 10, '%', 'number');
    percentInput.step = '1'; percentInput.min = '0'; percentInput.max = '100';
    percentInput.addEventListener('input', e => rctUpdateRowData(rowIdx, 'percent', e.target.value));

    // Name (frozen right) — choose from players; auto-fills the rakeback % from the chosen player
    const tdName = document.createElement('td');
    tdName.className = 'rct-col-name';
    const nameInput = rctMakeCellInput('rct-name-input', person.name, 'שם…');
    nameInput.setAttribute('list', 'rct-players-list');
    nameInput.addEventListener('input', e => {
      rctUpdateRowData(rowIdx, 'name', e.target.value);
      const match = (players || []).find(p => (p.nickname || p.name) === e.target.value);
      if (match && match.rakeback_percent != null && match.rakeback_percent !== '') {
        rctState.people[rowIdx].percent = parseFloat(match.rakeback_percent) / 100;
        percentInput.value = Math.round(rctState.people[rowIdx].percent * 1000) / 10;
        rctScheduleSave();
      }
    });
    tdName.appendChild(nameInput);
    tr.appendChild(tdName);

    // Percent cell
    const tdPercent = document.createElement('td');
    tdPercent.className = 'rct-col-pct';
    tdPercent.appendChild(percentInput);
    tr.appendChild(tdPercent);

    // Payment beats (only the visible range — earlier columns hidden by default)
    for (let i = rctFirstVisibleCol(); i < rctState.paymentCols; i++) {
      const td = document.createElement('td');
      const val  = person.payments[i];
      const isPaid = !!(person.paid && person.paid[i]);
      const beatIdx = i;

      // Compact cell: shows date in red (pending) or green+✓ (paid) on click
      const wrap = document.createElement('div');
      const stateClass = val ? (isPaid ? ' rct-beat-paid' : ' rct-beat-pending') : '';
      wrap.className = 'rct-beat' + (val ? ' filled' : '') + stateClass;

      // ✓ badge (top-left corner, visible only when paid)
      const badge = document.createElement('span');
      badge.className = 'rct-beat-check';
      badge.textContent = '✓';

      const label = document.createElement('span');
      label.className = 'rct-beat-label';
      label.textContent = val ? rctFmtDateShort(val) : '＋';

      const dInput = document.createElement('input');
      dInput.type = 'date';
      dInput.className = 'rct-beat-input';
      if (val) dInput.value = val;

      // Long-press (500 ms) on a filled beat → open date picker to edit/clear
      // Short tap on a filled beat → toggle paid/pending
      // Tap on empty beat → open date picker to set date
      let longPressTimer = null;
      let longPressFired = false;
      let touchStartX = 0, touchStartY = 0;

      const startLongPress = (clientX, clientY) => {
        longPressFired = false;
        touchStartX = clientX;
        touchStartY = clientY;
        longPressTimer = setTimeout(() => {
          longPressFired = true;
          try { dInput.showPicker(); } catch (err) { dInput.focus(); }
        }, 500);
      };

      const cancelLongPress = () => { clearTimeout(longPressTimer); };

      // Touch events (mobile)
      wrap.addEventListener('touchstart', e => {
        if (dInput.contains(e.target)) return;
        const t = e.touches[0];
        startLongPress(t.clientX, t.clientY);
      }, { passive: true });

      wrap.addEventListener('touchmove', e => {
        const t = e.touches[0];
        const dx = Math.abs(t.clientX - touchStartX);
        const dy = Math.abs(t.clientY - touchStartY);
        if (dx > 10 || dy > 10) cancelLongPress();
      }, { passive: true });

      wrap.addEventListener('touchend',    cancelLongPress);
      wrap.addEventListener('touchcancel', cancelLongPress);

      wrap.addEventListener('click', e => {
        if (dInput.contains(e.target)) return;
        if (longPressFired) return; // already handled by long press
        if (wrap.classList.contains('filled') || dInput.value) {
          // short tap: toggle paid status
          const nowPaid = !rctState.people[rowIdx].paid?.[beatIdx];
          rctUpdateRowData(rowIdx, 'paid', nowPaid, beatIdx);
          wrap.classList.toggle('rct-beat-pending', !nowPaid);
          wrap.classList.toggle('rct-beat-paid',    nowPaid);
        } else {
          try { dInput.showPicker(); } catch (err) { dInput.focus(); }
        }
      });

      dInput.addEventListener('input', e => {
        const newVal = e.target.value;
        rctUpdateRowData(rowIdx, 'payment', newVal, beatIdx);
        label.textContent = newVal ? rctFmtDateShort(newVal) : '＋';
        wrap.classList.toggle('filled', !!newVal);
        // new date defaults to pending (red)
        wrap.classList.toggle('rct-beat-pending', !!newVal);
        wrap.classList.toggle('rct-beat-paid', false);
      });

      wrap.appendChild(badge);
      wrap.appendChild(label);
      wrap.appendChild(dInput);
      td.appendChild(wrap);
      tr.appendChild(td);
    }

    // Progress (hidden — column removed from view)
    const tdProgress = document.createElement('td');
    tdProgress.style.display = 'none';
    tdProgress.innerHTML =
      '<div class="rct-progress-fill" data-rct-track="' + rowIdx + '" style="width:0%"></div>' +
      '<div data-rct-label="' + rowIdx + '"></div>';
    tr.appendChild(tdProgress);

    // Note (least-scanned — placed near the end)
    const tdNote = document.createElement('td');
    tdNote.className = 'rct-col-note';
    const noteInput = rctMakeCellInput('rct-note-input', person.note, 'הערה…');
    noteInput.addEventListener('input', e => rctUpdateRowData(rowIdx, 'note', e.target.value));
    tdNote.appendChild(noteInput);
    tr.appendChild(tdNote);

    // Delete
    const tdDel = document.createElement('td');
    tdDel.className = 'rct-col-del';
    const delBtn = document.createElement('button');
    delBtn.className = 'rct-del-btn';
    delBtn.title = 'מחיקת שורה';
    delBtn.textContent = '✕';
    delBtn.addEventListener('click', () => {
      if (confirm('למחוק את "' + (person.name || 'השורה') + '" מהטבלה?')) {
        rctState.people.splice(rowIdx, 1);
        rctScheduleSave();
        rctRenderAll();
      }
    });
    tdDel.appendChild(delBtn);
    tr.appendChild(tdDel);

    tbody.appendChild(tr);
  });

  rctState.people.forEach((_, i) => rctRenderProgress(i));
}

function rctRenderAll() {
  rctPopulatePlayersList();
  rctRenderHeader();
  rctRenderBody();
  rctUpdateFooter();
  rctRenderToggleColsBtn();
}

function rctAddRow() {
  rctState.people.push({ note: '', name: '', percent: '', payments: [], paid: [] });
  rctScheduleSave();
  rctRenderAll();
  const inputs = document.querySelectorAll('#rct-tbody tr:last-child input');
  if (inputs.length > 1) inputs[1].focus();
}

function rctAddPaymentColumn() {
  rctState.paymentCols += 1;
  rctScheduleSave();
  rctRenderAll();
}

function rctRemovePaymentColumn() {
  if (rctState.paymentCols <= 1) return;
  const lastIdx = rctState.paymentCols - 1;
  const hasData = rctState.people.some(p => {
    const v = p.payments[lastIdx];
    return v !== '' && v !== null && v !== undefined && String(v).trim() !== '';
  });
  if (hasData && !confirm('בפעימה האחרונה יש נתונים שיימחקו. להסיר בכל זאת?')) return;
  rctState.paymentCols -= 1;
  // Drop any orphaned values beyond the new column count
  rctState.people.forEach(p => {
    if (p.payments.length > rctState.paymentCols) p.payments.length = rctState.paymentCols;
  });
  rctScheduleSave();
  rctRenderAll();
}

function rctExportExcel() {
  if (typeof XLSX === 'undefined') {
    showNotif('ספריית האקסל לא נטענה — נסה לרענן את הדף', 'error');
    return;
  }
  const headers = ['שם', 'אחוז החזר'];
  for (let i = 0; i < rctState.paymentCols; i++) headers.push('פעימה ' + (i + 1));
  headers.push('הערות');
  const aoa = [headers];
  rctState.people.forEach(p => {
    const row = [
      p.name || '',
      p.percent === '' || p.percent === undefined ? '' : Math.round(p.percent * 1000) / 10
    ];
    for (let i = 0; i < rctState.paymentCols; i++) {
      row.push(p.payments[i] !== undefined && p.payments[i] !== '' ? p.payments[i] : '');
    }
    row.push(p.note || '');
    aoa.push(row);
  });
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'החזרי גניות');
  XLSX.writeFile(wb, 'החזרי_גניות_' + today() + '.xlsx');
}

// — Tournaments —
async function loadTournamentsTable() {
  try {
    const data = await dbGet('blue_table_tournaments', '?order=created_at.desc&select=*,players(name,nickname)');
    const tbody = document.getElementById('tn-table-body');
    if (!data || !data.length) {
      tbody.innerHTML = '<div class="md-list-empty">אין רשומות בתקופה הנוכחית</div>';
      setText('bt-tn-summary', '');
      return;
    }
    tbody.innerHTML = data.map(r => `
      <div class="md-list-item">
        <div class="md-list-content">
          <div class="md-list-title">${playerLabel(r.players?.name, r.players?.nickname)}</div>
          <div class="md-list-subtitle">${fmtDate(r.created_at)} · ${r.tournament_type === 'omaha' ? 'אומהה' : 'הולדם'}</div>
        </div>
        <div class="md-list-trailing chips-color">${fmt(r.prize_chips)} צ'</div>
        <button class="md-icon-btn" onclick="deleteRecord('blue_table_tournaments','${r.id}','loadTournamentsTable')" title="מחק">🗑️</button>
      </div>`).join('');
    const total = data.reduce((s, r) => s + n(r.prize_chips), 0);
    setText('bt-tn-summary', `סה"כ: ${fmt(total)} צ' | ₪${fmt(chipsToIls(total))}`);
  } catch (e) {
    showNotif('שגיאה בטעינת טורנירים: ' + e.message, 'error');
  }
}

async function addTournament() {
  const playerId = document.getElementById('tn-player').value;
  const type     = document.getElementById('tn-type').value;
  const prize    = parseFloat(document.getElementById('tn-prize').value);
  if (!playerId) { showNotif('אנא בחר שחקן', 'error'); return; }
  if (!prize || prize <= 0) { showNotif('אנא הזן סכום פרס תקין', 'error'); return; }

  try {
    await dbPost('blue_table_tournaments', {
      player_id: playerId, tournament_type: type,
      prize_chips: prize, created_by: getDisplayName(), created_at: now()
    });
    document.getElementById('tn-prize').value = '';
    clearPlayerAC('tn-player');
    showNotif('✅ רשומת טורניר נוספה');
    closeSheet('tn-sheet');
    await loadTournamentsTable();
    refreshBTSummary();
  } catch (e) {
    showNotif('שגיאה: ' + e.message, 'error');
  }
}

// — Bonuses —
async function loadBonusesTable() {
  try {
    const data = await dbGet('blue_table_bonuses', '?order=created_at.desc&select=*,players(name,nickname)');
    const tbody = document.getElementById('bn-table-body');
    if (!data || !data.length) {
      tbody.innerHTML = '<div class="md-list-empty">אין רשומות בתקופה הנוכחית</div>';
      setText('bt-bn-summary', '');
      return;
    }
    tbody.innerHTML = data.map(r => `
      <div class="md-list-item">
        <div class="md-list-content">
          <div class="md-list-title">${playerLabel(r.players?.name, r.players?.nickname)}</div>
          <div class="md-list-subtitle">${fmtDate(r.created_at)}${r.note ? ' · ' + escHtml(r.note) : ''}</div>
        </div>
        <div class="md-list-trailing chips-color">${fmt(r.chips_amount)} צ'</div>
        <button class="md-icon-btn" onclick="deleteRecord('blue_table_bonuses','${r.id}','loadBonusesTable')" title="מחק">🗑️</button>
      </div>`).join('');
    const total = data.reduce((s, r) => s + n(r.chips_amount), 0);
    setText('bt-bn-summary', `סה"כ: ${fmt(total)} צ' | ₪${fmt(chipsToIls(total))}`);
  } catch (e) {
    showNotif('שגיאה בטעינת בונוסים: ' + e.message, 'error');
  }
}

async function addBonus() {
  const playerId = document.getElementById('bn-player').value;
  const chips    = parseFloat(document.getElementById('bn-chips').value);
  const note     = document.getElementById('bn-note').value.trim();
  if (!playerId) { showNotif('אנא בחר שחקן', 'error'); return; }
  if (!chips || chips <= 0) { showNotif('אנא הזן כמות תקינה', 'error'); return; }

  try {
    await dbPost('blue_table_bonuses', {
      player_id: playerId, chips_amount: chips, note: note || null,
      created_by: getDisplayName(), created_at: now()
    });
    document.getElementById('bn-chips').value = '';
    document.getElementById('bn-note').value = '';
    clearPlayerAC('bn-player');
    showNotif('✅ בונוס נוסף');
    closeSheet('bn-sheet');
    await loadBonusesTable();
    refreshBTSummary();
  } catch (e) {
    showNotif('שגיאה: ' + e.message, 'error');
  }
}

// — Referrals —
async function loadReferralsTable() {
  try {
    const data = await dbGet('blue_table_referrals',
      '?order=created_at.desc&select=id,chips_amount,created_by,created_at,referring_player_id,referred_player_id');
    const tbody = document.getElementById('ref-table-body');
    if (!data || !data.length) {
      tbody.innerHTML = '<div class="md-list-empty">אין רשומות בתקופה הנוכחית</div>';
      setText('bt-ref-summary', '');
      return;
    }
    tbody.innerHTML = data.map(r => {
      const from = players.find(p => p.id === r.referring_player_id);
      const to   = players.find(p => p.id === r.referred_player_id);
      return `
        <div class="md-list-item">
          <div class="md-list-content">
            <div class="md-list-title">${playerLabel(from?.name, from?.nickname)} ← ${playerLabel(to?.name, to?.nickname)}</div>
            <div class="md-list-subtitle">${fmtDate(r.created_at)}</div>
          </div>
          <div class="md-list-trailing chips-color">${fmt(r.chips_amount)} צ'</div>
          <button class="md-icon-btn" onclick="deleteRecord('blue_table_referrals','${r.id}','loadReferralsTable')" title="מחק">🗑️</button>
        </div>`;
    }).join('');
    const total = data.reduce((s, r) => s + n(r.chips_amount), 0);
    setText('bt-ref-summary', `סה"כ: ${fmt(total)} צ' | ₪${fmt(chipsToIls(total))}`);
  } catch (e) {
    showNotif('שגיאה בטעינת חבר מביא חבר: ' + e.message, 'error');
  }
}

async function addReferral() {
  const fromId = document.getElementById('ref-from').value;
  const toId   = document.getElementById('ref-to').value;
  const chips  = parseFloat(document.getElementById('ref-chips').value);
  if (!fromId)         { showNotif('אנא בחר שחקן מביא', 'error');   return; }
  if (!toId)           { showNotif('אנא בחר שחקן מובא', 'error');   return; }
  if (fromId === toId) { showNotif('לא ניתן לבחור אותו שחקן פעמיים', 'error'); return; }
  if (!chips || chips <= 0) { showNotif('אנא הזן סכום תקין', 'error'); return; }

  try {
    await dbPost('blue_table_referrals', {
      referring_player_id: fromId, referred_player_id: toId,
      chips_amount: chips, created_by: getDisplayName(), created_at: now()
    });
    document.getElementById('ref-chips').value = '';
    clearPlayerAC('ref-from');
    clearPlayerAC('ref-to');
    showNotif('✅ רשומת חבר מביא חבר נוספה');
    closeSheet('ref-sheet');
    await loadReferralsTable();
    refreshBTSummary();
  } catch (e) {
    showNotif('שגיאה: ' + e.message, 'error');
  }
}

// — Withdrawals —
function toggleWithdrawalsToday() {
  withdrawalsTodayOnly = !withdrawalsTodayOnly;
  renderWithdrawalRows();
}

function withdrawalDate(row) {
  return row.withdrawal_date || israelDateFromTimestamp(row.created_at);
}

function renderWithdrawalRows() {
  const button = document.getElementById('wd-today-filter');
  button.setAttribute('aria-pressed', String(withdrawalsTodayOnly));
  document.getElementById('bt-period-totals-label').hidden = !withdrawalsTodayOnly || !document.getElementById('bt-withdrawals-tab').classList.contains('active');
  const tbody = document.getElementById('wd-table-body');
  if (withdrawalRows === null) {
    tbody.innerHTML = '<div class="md-list-empty" data-loading role="status">טוען רשומות…</div>';
    setText('bt-wd-summary', '');
    return;
  }
  const date = today();
  const rows = withdrawalsTodayOnly
    ? withdrawalRows.filter(r => withdrawalDate(r) === date)
    : withdrawalRows;
  const totalChips = rows.reduce((s, r) => s + n(r.chips_amount), 0);
  const prefix = withdrawalsTodayOnly ? 'סה"כ היום' : 'סה"כ';
  setText('bt-wd-summary', rows.length || withdrawalsTodayOnly ? `${prefix}: ₪${fmt(chipsToIls(totalChips))} | ${fmt(totalChips)} צ'` : '');
  if (!rows.length) {
    tbody.innerHTML = withdrawalsTodayOnly
      ? '<div class="md-list-empty">אין משיכות היום</div>'
      : '<div class="md-list-empty">אין רשומות בתקופה הנוכחית</div>';
    return;
  }
  tbody.innerHTML = rows.map(r => `
      <div class="md-list-item">
        <div class="md-list-content">
          <div class="md-list-title">${playerLabel(r.players?.name, r.players?.nickname)}</div>
          <div class="md-list-subtitle">${fmtDate(withdrawalDate(r))} · ${fmt(r.chips_amount)} צ'</div>
        </div>
        <div class="md-list-trailing positive-color">₪${fmt(chipsToIls(r.chips_amount))}</div>
        <button class="md-icon-btn" onclick="deleteRecord('withdrawals','${r.id}','loadWithdrawalsTable')" title="מחק">🗑️</button>
      </div>`).join('');
}

async function loadWithdrawalsTable() {
  try {
    withdrawalRows = (await dbGet('withdrawals', '?order=created_at.desc&select=*,players:st_players(name,nickname)')) || [];
    renderWithdrawalRows();
  } catch (e) {
    showNotif('שגיאה בטעינת משיכות: ' + e.message, 'error');
  }
}

async function addWithdrawal() {
  const playerId = document.getElementById('wd-player').value;
  const date     = document.getElementById('wd-date').value;
  const chips    = parseFloat(document.getElementById('wd-chips').value);
  if (!playerId)           { showNotif('אנא בחר שחקן', 'error');               return; }
  if (!date)               { showNotif('אנא בחר תאריך', 'error');              return; }
  if (!chips || chips <= 0){ showNotif('אנא הזן כמות צ\'יפים תקינה', 'error'); return; }

  const ils = chipsToIls(chips);

  try {
    await dbPost('withdrawals', {
      player_id: playerId, withdrawal_date: date,
      amount_ils: ils, chips_amount: chips, created_by: getDisplayName(), created_at: now()
    });
    document.getElementById('wd-chips').value = '';
    clearPlayerAC('wd-player');
    showNotif('✅ משיכה נוספה');
    closeSheet('wd-sheet');
    await loadWithdrawalsTable();
    refreshBTSummary();
  } catch (e) {
    showNotif('שגיאה: ' + e.message, 'error');
  }
}

// — General Expenses —
const EXPENSE_CATEGORIES = { subscription: 'מנוי אפליקציה', event: 'אירוע', other: 'אחר' };

function expenseCategoryLabel(r) {
  const label = EXPENSE_CATEGORIES[r.category] || r.category || '—';
  return r.category === 'other' && r.other_description ? `${label}: ${r.other_description}` : label;
}

function toggleExpenseOther() {
  const isOther = document.getElementById('exp-category').value === 'other';
  document.getElementById('exp-other-wrap').style.display = isOther ? '' : 'none';
}

async function loadExpensesTable() {
  loadStandingExpenses();
  try {
    const data = await dbGet('blue_table_expenses', '?order=created_at.desc');
    const tbody = document.getElementById('exp-table-body');
    if (!data || !data.length) {
      tbody.innerHTML = '<div class="md-list-empty">אין רשומות בתקופה הנוכחית</div>';
      setText('bt-exp-summary', '');
      return;
    }
    tbody.innerHTML = data.map(r => `
      <div class="md-list-item">
        <div class="md-list-content">
          <div class="md-list-title">${escHtml(r.description || '—')}</div>
          <div class="md-list-subtitle">${fmtDate(r.created_at)} · ${escHtml(expenseCategoryLabel(r))}</div>
        </div>
        <div class="md-list-trailing negative-color">₪${fmt(r.amount_ils)}</div>
        ${r.event_item_id
          ? `<button class="md-icon-btn" onclick="openLinkedEventExpense('${r.event_item_id}')" title="עריכה דרך האירוע" aria-label="פתח את האירוע">↗</button>`
          : `<button class="md-icon-btn" onclick="deleteRecord('blue_table_expenses','${r.id}','loadExpensesTable')" title="מחק">🗑️</button>`}
      </div>`).join('');
    const total = data.reduce((s, r) => s + n(r.amount_ils), 0);
    setText('bt-exp-summary', `סה"כ: ₪${fmt(total)}`);
  } catch (e) {
    showNotif('שגיאה בטעינת הוצאות: ' + e.message, 'error');
  }
}

async function addExpense() {
  const desc     = document.getElementById('exp-desc').value.trim();
  const amount   = parseFloat(document.getElementById('exp-amount').value);
  const category = document.getElementById('exp-category').value;
  const otherDesc = document.getElementById('exp-other-desc').value.trim();

  if (!desc)                 { showNotif('אנא הזן תיאור', 'error');          return; }
  if (!amount || amount <= 0){ showNotif('אנא הזן סכום תקין', 'error');       return; }
  if (category === 'other' && !otherDesc) { showNotif('אנא פרט את סוג ההוצאה', 'error'); return; }

  try {
    await dbPost('blue_table_expenses', {
      description: desc, amount_ils: amount, category,
      other_description: category === 'other' ? otherDesc : null,
      created_by: getDisplayName(), created_at: now()
    });
    document.getElementById('exp-desc').value = '';
    document.getElementById('exp-amount').value = '';
    document.getElementById('exp-other-desc').value = '';
    document.getElementById('exp-category').value = 'subscription';
    toggleExpenseOther();
    showNotif('✅ הוצאה נוספה');
    closeSheet('exp-sheet');
    await loadExpensesTable();
    refreshBTSummary();
  } catch (e) {
    showNotif('שגיאה: ' + e.message, 'error');
  }
}

// Generated event expenses are managed only from their originating event.
async function openLinkedEventExpense(itemId) {
  try {
    const rows = await dbGet('event_expense_items', '?id=eq.' + encodeURIComponent(itemId) + '&select=event_id');
    if (!rows[0]) throw new Error('אירוע המקור לא נמצא');
    navState = 'page';
    _hideAll();
    document.getElementById('page-event-expenses').classList.add('active');
    _setBackBtn(true);
    window.scrollTo({ top: 0 });
    await window.EventExpenses.open(rows[0].event_id);
  } catch (e) { showNotif('לא ניתן לפתוח אירוע: ' + e.message, 'error'); }
}

// — Generic delete —
async function deleteRecord(table, id, reloadFnName) {
  try {
    await dbDelete(table, `?id=eq.${id}`);
    showNotif('✅ רשומה נמחקה');
    if (typeof window[reloadFnName] === 'function') await window[reloadFnName]();
    refreshBTSummary();
  } catch (e) {
    showNotif('שגיאה במחיקה: ' + e.message, 'error');
  }
}

// — Blue Table summary —
async function refreshBTSummary() {
  try {
    const [rb, tn, bn, ref, wd, exp] = await Promise.all([
      dbGet('blue_table_rakeback',   '?select=rakeback_amount'),
      dbGet('blue_table_tournaments','?select=prize_chips'),
      dbGet('blue_table_bonuses',    '?select=chips_amount'),
      dbGet('blue_table_referrals',  '?select=chips_amount'),
      dbGet('withdrawals',           '?select=amount_ils,chips_amount'),
      dbGet('blue_table_expenses',   '?select=amount_ils')
    ]);

    const sum = (arr, key) => (arr || []).reduce((s, r) => s + n(r[key]), 0);
    const sumRb    = sum(rb,  'rakeback_amount');
    const sumTn    = sum(tn,  'prize_chips');
    const sumBn    = sum(bn,  'chips_amount');
    const sumRef   = sum(ref, 'chips_amount');
    const sumWdIls   = sum(wd, 'amount_ils');
    const sumWdChips = sum(wd, 'chips_amount');
    const sumExp     = sum(exp, 'amount_ils');
    const totalChips = sumRb + sumTn + sumBn + sumRef;
    dashExpenseSums = { rb: sumRb, tn: sumTn, bn: sumBn, ref: sumRef, wd: sumWdChips, exp: sumExp };

    // Global summary bar
    setText('bt-total-ils',         '₪' + fmt(chipsToIls(totalChips)));
    setText('bt-total-withdrawals', '₪' + fmt(chipsToIls(sumWdChips)));

    // Per-tab summary rows (only if not already set by load functions)
    const upd = (id, txt) => { const el = document.getElementById(id); if (el && !el.textContent) el.textContent = txt; };
    upd('bt-rb-summary',  `סה"כ: ${fmt(sumRb)} צ' | ₪${fmt(chipsToIls(sumRb))}`);
    upd('bt-tn-summary',  `סה"כ: ${fmt(sumTn)} צ' | ₪${fmt(chipsToIls(sumTn))}`);
    upd('bt-bn-summary',  `סה"כ: ${fmt(sumBn)} צ' | ₪${fmt(chipsToIls(sumBn))}`);
    upd('bt-ref-summary', `סה"כ: ${fmt(sumRef)} צ' | ₪${fmt(chipsToIls(sumRef))}`);
    upd('bt-exp-summary', `סה"כ: ₪${fmt(sumExp)}`);
    setText('bt-exp-total', '₪' + fmt(sumExp));

    // Dashboard expenses card
    setText('val-expenses-ils', fmt(chipsToIls(totalChips)));
    mirrorControlPage(); // הסיכום נטען אסינכרונית — לשקף מחדש כשהוא מגיע (כרטיס ההוצאות במסך התרחישים)
  } catch {}
}

// ============================================================
// DASHBOARD — Blue Table Detail Modal
// ============================================================
function closeDashDetail() {
  dashDetailStack = [];
  document.getElementById('dash-detail-overlay')?.classList.remove('pd-style');
  closeSheet('dash-detail-overlay');
}


// ============================================================
// DASHBOARD — Stat card breakdown (what each number is made of)
// ============================================================
let dashExpenseSums = null; // chips per expense type, filled by refreshBTSummary()

function dashMoney(v) {
  return (v < 0 ? '-' : '') + '₪' + fmt(Math.abs(v));
}

function dashRow(label, value, { op = '+', sub = '', open = '', go = '' } = {}) {
  const opHtml  = op ? `<span class="dash-calc-op">${op}</span>` : '';
  const link    = open || go;
  const tag     = link ? 'button' : 'div';
  const attrs   = open ? ` type="button" onclick="openDashBTDetail('${open}', true)"`
                : go   ? ` type="button" onclick="${go}"` : '';
  const chevron = link ? '<span class="dash-calc-chevron" aria-hidden="true">‹</span>' : '';
  return `
    <${tag} class="md-list-item dash-calc-row${link ? ' dash-calc-link' : ''}${value === 0 ? ' is-zero' : ''}"${attrs}>
      <span class="md-list-content">
        <span class="md-list-title">${escHtml(label)}</span>
        ${sub ? `<span class="md-list-subtitle">${escHtml(sub)}</span>` : ''}
      </span>
      <span class="md-list-trailing">${opHtml}${dashMoney(value)}</span>
      ${chevron}
    </${tag}>`;
}

let dashLastResult = null; // התוצאה האחרונה שחושבה בחלונית — משמשת את כרטיס ההירו של מסך התרחישים
function dashResult(label, value) {
  dashLastResult = { label, value };
  const color = value >= 0 ? 'positive-color' : 'negative-color';
  return `
    <div class="md-list-item dash-calc-row dash-calc-result">
      <div class="md-list-content"><div class="md-list-title">${escHtml(label)}</div></div>
      <div class="md-list-trailing ${color}"><span class="dash-calc-op">=</span>${dashMoney(value)}</div>
    </div>`;
}

function dashFormula(text, note = '') {
  return `
    <div class="dash-formula">
      <div class="dash-formula-label">נוסחה</div>
      <div class="dash-formula-text">${escHtml(text)}</div>
      ${note ? `<div class="dash-formula-note">${escHtml(note)}</div>` : ''}
    </div>`;
}

function dashStatValues() {
  const cp = currentPeriod || {};
  const playerDebts = (players || []).filter(p => n(p.debt) > 0);
  const liquidParts = [
    ['Bit מאור',      n(cp.bit_maor)],
    ['Bit עידו',      n(cp.bit_ido)],
    ['Bit רוית',      n(cp.bit_ravit)],
    ['Bit דורין',     n(cp.bit_dorin)],
    ['PayBox מאור',   n(cp.paybox_maor), getPayboxSubtitle('maor')],
    ['PayBox עידו',   n(cp.paybox_ido),  getPayboxSubtitle('ido')],
    ['CashCash עידו', n(cp.cashcash_ido)],
    ['CashCash מאור', n(cp.cashcash_maor)]
  ];
  const extra       = liquidExtraParts(cp);
  const liquid      = liquidParts.reduce((s, p) => s + p[1], 0) + extra.total;
  const otherDebts  = otherPlayersDebtTotal();
  const debtTotal   = n(cp.debt_ido) + n(cp.debt_maor) + otherDebts;
  const total       = liquid + debtTotal;
  const bbPct       = getBBPercent();
  const cPct        = remainCounterPct;
  const counterIls  = chipsToIls(n(cp.counter));
  const badbeatIls  = chipsToIls(n(cp.badbeat) * bbPct / 100);
  const counterKeepIls = chipsToIls(n(cp.counter) * cPct / 100);
  const bbKeepIls      = badbeatIls;
  const profit      = effectiveProfit(cp, total - counterKeepIls - bbKeepIls);
  return { cp, playerDebts, liquidParts, extra, liquid, debtTotal, total, bbPct, cPct, counterIls, badbeatIls, counterKeepIls, bbKeepIls, profit, half: profit / 2 };
}

// עמודות נזיל נוסף קיימות? (select * מחזיר רק עמודות קיימות) — מאפשר שמירה רגילה גם לפני הרצת ה-SQL
function extraSchemaReady() {
  return !!(currentPeriod && Object.prototype.hasOwnProperty.call(currentPeriod, 'bank_maor'));
}
const EXTRA_SCHEMA_KEYS = ['bank_maor','bank_ido','pocket_maor','pocket_ravit','pocket_ido','pocket_dorin','bit_other_amount','bit_other_name','bit_other_team'];

// רווח ידני — עמודת current_period.manual_profit (nullable; NULL = חישוב אוטומטי, מתאפס בסגירת תקופה)
function manualProfitReady() {
  return !!(currentPeriod && Object.prototype.hasOwnProperty.call(currentPeriod, 'manual_profit'));
}
function getManualProfit(cp) {
  return (manualProfitReady() && cp && cp.manual_profit != null) ? n(cp.manual_profit) : null;
}
function effectiveProfit(cp, computed) {
  const m = getManualProfit(cp);
  return m != null ? m : computed;
}

function dashBadbeatCalcSub(cp, bbPct) {
  const raw = n(cp.badbeat);
  const partChips = raw * bbPct / 100;
  return `ערך BadBeat: ${fmt(raw)} צ' · ${fmt(raw)} × ${fmt(bbPct)}% = ${fmt(partChips)} צ'`;
}

function dashDebtRows(v, firstOp = '+') {
  return dashRow('חוב עידו', n(v.cp.debt_ido), { op: firstOp }) +
         dashRow('חוב מאור', n(v.cp.debt_maor)) +
         v.playerDebts.map(p => isDebtExcludedFromCalc(p)
    ? dashRow('חוב ' + (p.nickname || p.name), n(p.debt), { op: '', sub: 'חוב שחקן · לא נספר בחישובים' })
    : dashRow('חוב ' + (p.nickname || p.name), n(p.debt), { sub: 'חוב שחקן' })).join('');
}

// נזיל נוסף — רמות ניווט: כל רמה מחליפה את תוכן החלונית (לא נערמת), עם כפתור חזרה
const EXTRA_TEAMS = {
  maor:   { label: 'Team מאור' },
  ido:    { label: 'Team עידו' },
  branch: { label: 'השולחן (לאומי)' }
};
let dashDetailStack = [];

function dashExtraRows(x, key) {
  if (key === 'maor') return { rows: x.maor, total: x.maorTotal };
  if (key === 'ido')  return { rows: x.ido,  total: x.idoTotal };
  return { rows: x.branch, total: x.branchTotal };
}

function dashExtraSummaryHtml(x) {
  const mk = key => {
    const { total } = dashExtraRows(x, key);
    return dashRow('👥 ' + EXTRA_TEAMS[key].label, total, { go: `pushDashDetail({type:'extra-team',team:'${key}'})` });
  };
  return mk('maor') + mk('ido') + mk('branch');
}

function openDashStatDetail(type) {
  syncPdDetailMode();
  dashDetailStack = [{ type: type === 'extra' ? 'extra-summary' : type }];
  renderDashDetail();
  openSheet('dash-detail-overlay');
}
function pushDashDetail(view) {
  dashDetailStack.push(view);
  renderDashDetail();
}
function dashDetailBack() {
  if (dashDetailStack.length > 1) { dashDetailStack.pop(); renderDashDetail(); }
}
function updateDashBackBtn() {
  const b = document.getElementById('dash-detail-back');
  if (!b) return;
  const d = dashDetailStack.length;
  b.hidden = d < 2;
  if (d >= 2) {
    const below = dashDetailStack[d - 2];
    b.textContent = '\u2190 ' + (below.type === 'liquid' ? 'חזרה לכסף נזיל'
      : below.type === 'extra-summary' ? 'חזרה לנזיל נוסף'
      : below.type === 'expenses' ? 'חזרה לסיכום הוצאות' : 'חזרה');
  }
}
// — חלונית פירוט בגימור זכוכית למסך בקרה-תרחישים (אושר 14.11 10:51) —
// אותה חלונית ואותם נתונים; מחלקת pd-style מתווספת רק כשמסך התרחישים פעיל,
// והעיצוב הזכוכי מוגבל אליה ב-CSS. הדשבורד הישן לא משתנה.
const PD_DETAIL_ICONS = {
  wallet: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6" width="18" height="14" rx="3"/><path d="M3 10h18M16 15h2"/></svg>',
  coins: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="6" rx="7" ry="3"/><path d="M5 6v6c0 1.7 3.1 3 7 3s7-1.3 7-3V6"/><path d="M5 12v6c0 1.7 3.1 3 7 3s7-1.3 7-3v-6"/></svg>',
  chip: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="3.5"/><path d="M12 3.5v3M12 17.5v3M3.5 12h3M17.5 12h3"/></svg>',
  spade: '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor" aria-hidden="true"><path d="M12 3C9 7.5 5.5 10.5 5.5 13.7 5.5 16.1 7.4 18 9.7 18c.9 0 1.7-.3 2.3-.7-.2 1.4-.6 2.6-1.2 3.7h2.4c-.6-1.1-1-2.3-1.2-3.7.6.4 1.4.7 2.3.7 2.3 0 4.2-1.9 4.2-4.3C18.5 10.5 15 7.5 12 3z"/></svg>',
  chart: '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor" aria-hidden="true"><rect x="4" y="14" width="3.6" height="6" rx="1"/><rect x="10.2" y="10" width="3.6" height="10" rx="1"/><rect x="16.4" y="5" width="3.6" height="15" rx="1"/></svg>',
  user: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="3.5"/><path d="M5 20c1-3.5 3.5-5 7-5s6 1.5 7 5"/></svg>',
  receipt: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h12v18l-2-1.5L14 21l-2-1.5L10 21l-2-1.5L6 21z"/><path d="M9 8h6M9 12h6"/></svg>',
  bank: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 9.5 12 4l9 5.5"/><path d="M5 10v8M9.5 10v8M14.5 10v8M19 10v8M3.5 20.5h17"/></svg>',
  drop: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5c2.8 3.6 5.5 6.9 5.5 10a5.5 5.5 0 0 1-11 0c0-3.1 2.7-6.4 5.5-10z"/></svg>',
  list: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 6h12M8 12h12M8 18h12"/><circle cx="4.5" cy="6" r="1" fill="currentColor"/><circle cx="4.5" cy="12" r="1" fill="currentColor"/><circle cx="4.5" cy="18" r="1" fill="currentColor"/></svg>',
};
const PD_DETAIL_META = {
  'liquid':       { title: 'כסף נזיל',    sub: 'פירוט מקורות הכסף',              acc: 'cyan',   icon: 'wallet' },
  'total':        { title: 'סה"כ בקופה',  sub: 'נזיל + חובות',                   acc: 'purple', icon: 'coins' },
  'counter':      { title: 'Counter',      sub: 'המרה לש"ח',                      acc: 'amber',  icon: 'chip' },
  'badbeat-full': { title: 'BadBeat',      sub: 'לפי האחוז שנבחר',                acc: 'violet', icon: 'spade' },
  'profit':       { title: 'רווח כללי',    sub: 'חישוב התקופה',                   acc: 'green',  icon: 'chart' },
  'profit-ido':   { title: 'רווח עידו',    sub: 'חלוקה וחובות',                   acc: 'blue',   icon: 'user' },
  'profit-maor':  { title: 'רווח מאור',    sub: 'חלוקה וחובות',                   acc: 'blue',   icon: 'user' },
  'debts':        { title: 'סה"כ חובות',   sub: 'עידו + מאור + שחקנים',           acc: 'blue',   icon: 'user' },
  'expenses':     { title: 'סה"כ הוצאות',  sub: 'גנייה · טורנירים · בונוסים · הפניות', acc: 'pink', icon: 'receipt' },
  'leumi':        { title: 'בנק לאומי',    sub: 'יתרה שמוזנת ידנית',              acc: 'cyan',   icon: 'bank' },
  'extra-summary':{ title: 'נזיל נוסף',    sub: 'בנקים · כיסים · ביט אחר',        acc: 'teal',   icon: 'drop' },
  'extra-team':   { title: '',             sub: 'פירוט נזיל נוסף',                acc: 'teal',   icon: 'user' },
  'bt':           { title: '',             sub: 'רשומות התקופה',                  acc: 'purple', icon: 'list' },
};
function isPdDetail() {
  return !!document.getElementById('dash-detail-overlay')?.classList.contains('pd-style');
}
function syncPdDetailMode() {
  const ov = document.getElementById('dash-detail-overlay');
  if (!ov) return;
  ov.classList.toggle('pd-style', !!document.getElementById('page-control')?.classList.contains('active'));
}
function pdCleanTitle(raw) {
  return String(raw || '').replace(/^[^א-תA-Za-z0-9"]+/u, '');
}
function updatePdDetailChrome(view, rawTitle) {
  const head = document.getElementById('pd-detail-head');
  const hero = document.getElementById('pd-detail-hero');
  if (!head || !hero) return;
  if (!isPdDetail()) { head.hidden = true; hero.hidden = true; return; }
  const meta = PD_DETAIL_META[view.type] || {};
  let t = meta.title || pdCleanTitle(rawTitle);
  if (view.type === 'extra-team' && typeof EXTRA_TEAMS !== 'undefined' && EXTRA_TEAMS[view.team]) t = EXTRA_TEAMS[view.team].label;
  head.hidden = false;
  head.dataset.acc = meta.acc || 'purple';
  document.getElementById('pd-detail-icon').innerHTML = PD_DETAIL_ICONS[meta.icon] || '';
  setText('pd-detail-title', t);
  setText('pd-detail-sub', meta.sub || '');
  if (view.type === 'bt' || !dashLastResult) { hero.hidden = true; return; }
  hero.hidden = false;
  hero.dataset.acc = meta.acc || 'purple';
  setText('pd-detail-hero-label', dashLastResult.label);
  const hv = document.getElementById('pd-detail-hero-value');
  hv.textContent = '\u200e₪' + fmt(dashLastResult.value);
  hv.classList.toggle('neg', dashLastResult.value < 0);
}

function renderDashDetail() {
  const view = dashDetailStack[dashDetailStack.length - 1];
  if (!view) return; // שכבת הפירוט לא פתוחה (שמירה/איפוס ממסך התרחישים) — אין מה לרנדר
  const type = view.type;
  dashLastResult = null;
  const v = dashStatValues();
  let title = '', html = '';

  if (type === 'liquid') {
    title = '💰 כסף נזיל';
    html = dashFormula('Bit + PayBox + CashCash + נזיל נוסף') +
      v.liquidParts.map(([label, val, sub], i) => dashRow(label, val, { op: i ? '+' : '', sub })).join('') +
      dashRow('💧 נזיל נוסף', v.extra.total, { go: "pushDashDetail({type:'extra-summary'})" }) +
      dashResult('כסף נזיל', v.liquid);

  } else if (type === 'total') {
    title = '🏦 סה"כ בקופה';
    html = dashFormula('כסף נזיל + חוב עידו + חוב מאור + חובות שחקנים') +
      dashRow('כסף נזיל', v.liquid, { op: '', go: isPdDetail() ? "pushDashDetail({type:'liquid'})" : '' }) +
      dashDebtRows(v) +
      dashResult('סה"כ בקופה', v.total);

  } else if (type === 'counter') {
    title = '🎰 Counter';
    html = dashFormula(`Counter → ש"ח`, `יחס המרה: ${CHIPS_PER_SHEKEL} צ' = ₪1`) +
      dashRow('Counter', v.counterIls, { op: '', sub: `${fmt(v.cp.counter)} צ'` }) +
      dashResult('Counter בש"ח', v.counterIls);

  } else if (type === 'badbeat-full') {
    title = '🎰 BadBeat';
    html = dashFormula(`BadBeat × ${fmt(v.bbPct)}% → ש"ח`, `יחס המרה: ${CHIPS_PER_SHEKEL} צ' = ₪1 · הסכום המלא ללא אחוז: ${fmt(chipsToIls(n(v.cp.badbeat)))}`) +
      dashRow(`BadBeat × ${fmt(v.bbPct)}%`, v.badbeatIls, { op: '', sub: dashBadbeatCalcSub(v.cp, v.bbPct) }) +
      dashResult('BadBeat בש"ח לפי האחוז', v.badbeatIls);

  } else if (type === 'profit') {
    title = '📈 רווח כללי';
    html = dashFormula(`סה"כ בקופה − Counter × ${fmt(v.cPct)}% − BadBeat × ${fmt(v.bbPct)}%`, `יחס המרה: ${CHIPS_PER_SHEKEL} צ' = ₪1`) +
      dashRow('סה"כ בקופה', v.total, { op: '' }) +
      dashRow(`Counter × ${fmt(v.cPct)}%`, v.counterKeepIls, { op: '−', sub: `${fmt(v.cp.counter)} צ' · להשארה במועדון` }) +
      dashRow(`BadBeat × ${fmt(v.bbPct)}%`, v.bbKeepIls, { op: '−', sub: dashBadbeatCalcSub(v.cp, v.bbPct) }) +
      dashResult('רווח כללי (חישוב)', v.total - v.counterKeepIls - v.bbKeepIls);
    const manualP = getManualProfit(v.cp);
    if (manualP != null) html += dashResult('רווח מוצג (ערך ידני)', manualP);
    html += `
      <div class="dash-formula">
        <div class="dash-formula-label">רווח ידני</div>
        <div class="manual-input manual-profit-row">
          <input type="number" id="manual-profit-input" placeholder="0" inputmode="decimal" enterkeyhint="done" autocomplete="off" value="${manualP != null ? manualP : ''}">
          <button type="button" class="manual-profit-btn" onclick="saveManualProfit()">שמור</button>
          ${manualP != null ? '<button type="button" class="manual-profit-btn manual-profit-reset" onclick="resetManualProfit()">איפוס</button>' : ''}
        </div>
        ${manualP != null ? '<div class="dash-formula-note">מוצג ערך ידני — החלוקה וההתקזזות לפי ערך זה</div>' : ''}
      </div>`;

  } else if (type === 'profit-ido' || type === 'profit-maor') {
    const isIdo = type === 'profit-ido';
    const name  = isIdo ? 'עידו' : 'מאור';
    const debt  = n(isIdo ? v.cp.debt_ido : v.cp.debt_maor);
    title = '👤 רווח ' + name;
    html = dashFormula(`רווח כללי ÷ 2, ולאחר חובות: פחות חוב ${name}`) +
      dashRow('רווח כללי', v.profit, { op: '' }) +
      dashResult(`רווח ${name} (÷ 2)`, v.half) +
      dashRow('חוב ' + name, debt, { op: '−' }) +
      dashResult(`רווח ${name} לאחר חובות`, v.half - debt);

  } else if (type === 'debts') {
    title = '⚖️ סה"כ חובות';
    html = dashFormula('חוב עידו + חוב מאור + חובות שחקנים') +
      dashDebtRows(v, '') +
      dashResult('סה"כ חובות', v.debtTotal);

  } else if (type === 'expenses') {
    title = '🧾 סה"כ הוצאות';
    const s = dashExpenseSums;
    html = dashFormula('החזרי גנייה + טורנירים + בונוסים + חבר מביא חבר', 'לחיצה על שורה מציגה את הרשומות שלה') +
      (s
        ? dashRow('💸 החזרי גנייה', chipsToIls(s.rb), { op: '', sub: `${fmt(s.rb)} צ'`, open: 'rb' }) +
          dashRow('🏆 טורנירים', chipsToIls(s.tn), { sub: `${fmt(s.tn)} צ'`, open: 'tn' }) +
          dashRow('🎁 בונוסים', chipsToIls(s.bn), { sub: `${fmt(s.bn)} צ'`, open: 'bn' }) +
          dashRow('🤝 חבר מביא חבר', chipsToIls(s.ref), { sub: `${fmt(s.ref)} צ'`, open: 'ref' }) +
          dashResult('סה"כ הוצאות', chipsToIls(s.rb + s.tn + s.bn + s.ref)) +
          '<div class="dash-calc-section">לא נכללות בסה"כ</div>' +
          dashRow('💳 משיכות', chipsToIls(s.wd), { op: '', sub: `${fmt(s.wd)} צ'`, open: 'wd' }) +
          dashRow('🧾 הוצאות כלליות', s.exp, { op: '', open: 'exp' })
        : '<div class="md-list-empty">טוען נתונים…</div>');

  } else if (type === 'leumi') {
    title = '🏦 בנק לאומי';
    html = dashFormula('יתרה שמוזנת ידנית בטאב נזיל נוסף', 'משוייך לסניף — נספר בכסף נזיל, בסה"כ בקופה וברווח') +
      dashResult('יתרה', n(v.cp.bank_leumi));

  } else if (type === 'extra' || type === 'extra-summary') {
    title = '💧 נזיל נוסף';
    html = dashFormula('בנק מאור/עידו + כיסים פרטיים + ביט אחר + בנק לאומי') +
      dashExtraSummaryHtml(v.extra) +
      dashResult('נזיל נוסף', v.extra.total);

  } else if (type === 'extra-team') {
    const team = EXTRA_TEAMS[view.team] ? view.team : 'maor';
    const det  = dashExtraRows(v.extra, team);
    const label = EXTRA_TEAMS[team].label;
    title = '👥 ' + label;
    html = dashFormula('פירוט נזיל נוסף של ' + label) +
      (det.rows.length
        ? det.rows.map((r, i) => dashRow(r[0], r[1], { op: i ? '+' : '', sub: 'נזיל נוסף' })).join('')
        : '<div class="md-list-empty">אין סכומים ב-Team זה כרגע</div>') +
      dashResult('סה"כ ' + label, det.total);

  } else {
    return;
  }

  dashDetailSeq++;
  setText('dash-detail-title', title);
  document.getElementById('dash-detail-body').innerHTML = html;
  updatePdDetailChrome(view, title);
  updateDashBackBtn();
  document.querySelector('#dash-detail-overlay .dash-detail-sheet').scrollTop = 0;
}

let dashDetailSeq = 0; // bumps on every sheet change so a late fetch can't overwrite newer content

async function openDashBTDetail(type, fromExpenses = false) {
  const cfg = {
    rb:  { title: '💸 החזרי גנייה',   table: 'blue_table_rakeback',   qs: '?order=created_at.desc&select=*,players(name,nickname)' },
    tn:  { title: '🏆 טורנירים',       table: 'blue_table_tournaments', qs: '?order=created_at.desc&select=*,players(name,nickname)' },
    bn:  { title: '🎁 בונוסים',        table: 'blue_table_bonuses',     qs: '?order=created_at.desc&select=*,players(name,nickname)' },
    ref: { title: '🤝 חבר מביא חבר',   table: 'blue_table_referrals',  qs: '?order=created_at.desc&select=id,chips_amount,created_at,referring_player_id,referred_player_id' },
    wd:  { title: '💳 משיכות',         table: 'withdrawals',            qs: '?order=created_at.desc&select=*,players(name,nickname)' },
    exp: { title: '🧾 הוצאות כלליות',  table: 'blue_table_expenses',   qs: '?order=created_at.desc' },
  }[type];
  if (!cfg) return;
  syncPdDetailMode();

  const seq = ++dashDetailSeq;
  setText('dash-detail-title', cfg.title);
  if (fromExpenses) dashDetailStack.push({ type: 'bt', bt: type });
  else dashDetailStack = [{ type: 'bt', bt: type }];
  updateDashBackBtn();
  const body = document.getElementById('dash-detail-body');
  document.querySelector('#dash-detail-overlay .dash-detail-sheet').scrollTop = 0;
  openSheet('dash-detail-overlay');  // handles display:flex + .open class + animation
  updatePdDetailChrome({ type: 'bt' }, cfg.title);
  body.innerHTML = '<div class="md-list-empty">טוען נתונים…</div>';

  try {
    const data = await dbGet(cfg.table, cfg.qs);
    if (seq !== dashDetailSeq) return;
    if (!data || !data.length) {
      body.innerHTML = '<div class="md-list-empty">אין רשומות בתקופה הנוכחית</div>';
      return;
    }

    if (type === 'rb') {
      body.innerHTML = data.map(r => `
        <div class="md-list-item">
          <div class="md-list-content">
            <div class="md-list-title">${playerLabel(r.players?.name, r.players?.nickname)}</div>
            <div class="md-list-subtitle">${fmtDate(r.created_at)} · גנייה: ${fmt(r.rake_taken)} צ' · ${fmt(r.rakeback_percent)}%</div>
          </div>
          <div class="md-list-trailing chips-color">${fmt(r.rakeback_amount)} צ'</div>
        </div>`).join('');
    } else if (type === 'tn') {
      body.innerHTML = data.map(r => `
        <div class="md-list-item">
          <div class="md-list-content">
            <div class="md-list-title">${playerLabel(r.players?.name, r.players?.nickname)}</div>
            <div class="md-list-subtitle">${fmtDate(r.created_at)} · ${r.tournament_type === 'omaha' ? 'אומהה' : 'הולדם'}</div>
          </div>
          <div class="md-list-trailing chips-color">${fmt(r.prize_chips)} צ'</div>
        </div>`).join('');
    } else if (type === 'bn') {
      body.innerHTML = data.map(r => `
        <div class="md-list-item">
          <div class="md-list-content">
            <div class="md-list-title">${playerLabel(r.players?.name, r.players?.nickname)}</div>
            <div class="md-list-subtitle">${fmtDate(r.created_at)}${r.note ? ' · ' + escHtml(r.note) : ''}</div>
          </div>
          <div class="md-list-trailing chips-color">${fmt(r.chips_amount)} צ'</div>
        </div>`).join('');
    } else if (type === 'ref') {
      body.innerHTML = data.map(r => {
        const from = players.find(p => p.id === r.referring_player_id);
        const to   = players.find(p => p.id === r.referred_player_id);
        return `
        <div class="md-list-item">
          <div class="md-list-content">
            <div class="md-list-title">${playerLabel(from?.name, from?.nickname)} ← ${playerLabel(to?.name, to?.nickname)}</div>
            <div class="md-list-subtitle">${fmtDate(r.created_at)}</div>
          </div>
          <div class="md-list-trailing chips-color">${fmt(r.chips_amount)} צ'</div>
        </div>`;
      }).join('');
    } else if (type === 'wd') {
      body.innerHTML = data.map(r => `
        <div class="md-list-item">
          <div class="md-list-content">
            <div class="md-list-title">${playerLabel(r.players?.name, r.players?.nickname)}</div>
            <div class="md-list-subtitle">${fmtDate(withdrawalDate(r))} · ${fmt(r.chips_amount)} צ'</div>
          </div>
          <div class="md-list-trailing positive-color">₪${fmt(chipsToIls(r.chips_amount))}</div>
        </div>`).join('');
    } else if (type === 'exp') {
      body.innerHTML = data.map(r => `
        <div class="md-list-item">
          <div class="md-list-content">
            <div class="md-list-title">${escHtml(r.description || '—')}</div>
            <div class="md-list-subtitle">${fmtDate(r.created_at)} · ${escHtml(expenseCategoryLabel(r))}</div>
          </div>
          <div class="md-list-trailing negative-color">₪${fmt(r.amount_ils)}</div>
        </div>`).join('');
    }
  } catch (e) {
    if (seq !== dashDetailSeq) return;
    body.innerHTML = '<div class="md-list-empty">שגיאה בטעינת הנתונים</div>';
  }
}

// ============================================================
// QUICK ADD-PLAYER (inline shortcut from tn/bn/wd/rb/ref/pd/npd sheets)
// ============================================================
let _quickAddPlayerTarget = null; // key of QUICK_ADD_PLAYER_INPUTS

// Maps each quick-add target to the hidden input id of the field to auto-select
const QUICK_ADD_PLAYER_INPUTS = {
  'tn': 'tn-player',
  'bn': 'bn-player',
  'wd': 'wd-player',
  'rb': 'rb-player',
  'ref-from': 'ref-from',
  'ref-to': 'ref-to',
  'pd': 'pd-player',
  'npd': 'npd-player'
};

function openQuickAddPlayer(target) {
  _quickAddPlayerTarget = target;
  setVal('qap-name', '');
  setVal('qap-nickname', '');
  setVal('qap-rb', '60');
  openSheet('quick-player-overlay');
}

function closeQuickAddPlayer() {
  closeSheet('quick-player-overlay');
}

async function saveQuickPlayer() {
  const name     = (document.getElementById('qap-name')?.value || '').trim();
  const nickname = (document.getElementById('qap-nickname')?.value || '').trim();
  const rb       = parseFloat(document.getElementById('qap-rb')?.value) || 60;
  if (!name) { showNotif('שם חובה', 'error'); return; }

  try {
    const result = await dbPost('players', { name, nickname: nickname || null, rakeback_percent: rb, created_at: now() });
    if (result && result[0]) {
      players.push(result[0]);

      // Auto-select the new player in the source form
      const t = _quickAddPlayerTarget;
      const inputId = t && QUICK_ADD_PLAYER_INPUTS[t];
      if (inputId) {
        const wrap = document.getElementById(`${inputId}-wrap`);
        if (wrap) {
          wrap.querySelector('.player-ac-input').value = nickname || name;
          document.getElementById(inputId).value = result[0].id;
          acPlayerData[inputId] = result[0];
          if (inputId === 'rb-player') updateRakebackCalc();
        }
      }
    }
    closeQuickAddPlayer();
    showNotif('✅ שחקן נוסף בהצלחה');
  } catch (e) {
    showNotif('שגיאה: ' + e.message, 'error');
  }
}

// ============================================================
// PAGE 4 — DEBTS
// ============================================================
async function loadDebts() {
  const cp = currentPeriod || {};
  setText('debt-ido-display',  fmt(n(cp.debt_ido)));
  setText('debt-maor-display', fmt(n(cp.debt_maor)));

  try { players = (await dbGet('players', '?order=name.asc')) || []; } catch {}
  initAllPlayerACs();
  renderOtherPlayerDebts();
}

// Debts of these players are tracked for display only - never counted in any
// financial calculation (סה"כ בקופה, רווח, התקזזות, סה"כ חובות).
const DEBT_EXCLUDED_FROM_CALC_IDS = ['705b49cc-f59e-4056-b613-3219fd135565']; // רונן קאש קאש
function isDebtExcludedFromCalc(p) {
  return DEBT_EXCLUDED_FROM_CALC_IDS.includes(p && p.id);
}

function otherPlayersDebtTotal() {
  return (players || []).reduce((s, p) => s + (!isDebtExcludedFromCalc(p) && n(p.debt) > 0 ? n(p.debt) : 0), 0);
}

function cofferPlayerDebtName(p) {
  return p.nickname || p.name;
}

// Owners' debts are tracked on current_period, not as player rows — exclude them
// from player debt metadata (date/note) and due-date reminders.
function isOwnerPlayer(p) {
  const owners = ['מאור', 'עידו'];
  return owners.includes((p.name || '').trim()) || owners.includes((p.nickname || '').trim());
}

function cofferDebtDescription(action, name, amount, newVal) {
  if (action === 'add')      return `נוסף ₪${fmt(amount)} לחוב ${name} → ₪${fmt(newVal)}`;
  if (action === 'subtract') return `הופחת ₪${fmt(amount)} מחוב ${name} → ₪${fmt(newVal)}`;
  if (action === 'clear')    return `חוב ${name} סולק במלואו`;
  return `חוב ${name} עודכן → ₪${fmt(newVal)}`;
}

async function updatePlayerCofferDebt(playerId, newVal, action, inputAmount) {
  const p = players.find(pl => pl.id === playerId);
  if (!p) return false;
  newVal = Math.max(0, n(newVal));
  const oldVal = n(p.debt);
  if (newVal === oldVal && action !== 'clear') {
    showNotif('אין שינוי ביתרה', 'error');
    return false;
  }
  const name = cofferPlayerDebtName(p);
  const description = cofferDebtDescription(action, name, inputAmount, newVal);
  try {
    await dbPatch('players', `?id=eq.${playerId}`, { debt: newVal });
    p.debt = newVal;
    try {
      await dbPost('coffer_debt_log', {
        player_id: playerId,
        action,
        amount: n(inputAmount),
        old_balance: oldVal,
        new_balance: newVal,
        description,
        created_by: getDisplayName(),
        created_at: now()
      });
    } catch {}
    const toast = action === 'clear'
      ? `✅ חוב ${name} סולק`
      : `✅ חוב ${name} עודכן → ₪${fmt(newVal)}`;
    showNotif(toast);
    renderOtherPlayerDebts();
    loadDashboard();
    return true;
  } catch (e) {
    showNotif('שגיאה בעדכון חוב: ' + e.message, 'error');
    return false;
  }
}

function renderOtherPlayerDebts() {
  const container = document.getElementById('other-debts-grid');
  if (!container) return;
  const withDebt = (players || []).filter(p => n(p.debt) > 0)
    .sort((a, b) => n(b.debt) - n(a.debt) || cofferPlayerDebtName(a).localeCompare(cofferPlayerDebtName(b), 'he'));
  if (!withDebt.length) {
    container.innerHTML = '<div class="md-list-empty">אין שחקנים עם חובות פעילים</div>';
    return;
  }
  container.innerHTML = withDebt.map(p => {
    const label = escHtml(cofferPlayerDebtName(p));
    const sub   = (p.nickname && p.name)
      ? `<div class="md-list-subtitle">${escHtml(p.name)}</div>`
      : '';
    const metaParts = [];
    if (!isOwnerPlayer(p)) {
      if (p.debt_due_date) metaParts.push(`📅 יסגור עד ${fmtDate(p.debt_due_date)}`);
      if (p.note) metaParts.push(escHtml(p.note));
    }
    if (isDebtExcludedFromCalc(p)) metaParts.unshift('לא נספר בחישובים · לתצוגה בלבד');
    const meta = metaParts.length
      ? `<div class="md-list-subtitle pdebt-meta">${metaParts.join(' · ')}</div>`
      : '';
    return `
    <div class="md-list-item pdebt-row">
      <div class="pdebt-row-head">
        <div class="md-list-content">
          <div class="md-list-title">${label}</div>
          ${sub}
          ${meta}
        </div>
        <div class="pdebt-row-amount"><span class="debt-currency">₪</span>${fmt(p.debt)}</div>
        ${isOwnerPlayer(p) ? '' : `<button type="button" class="md-icon-btn" onclick="openPlayerDebtMeta('${p.id}')" title="תאריך סילוק והערה" aria-label="תאריך סילוק והערה">✏️</button>`}
        <button type="button" class="md-icon-btn" onclick="confirmClearCofferPlayerDebt('${p.id}')" title="סילוק מלא" aria-label="סילוק מלא">✕</button>
      </div>
      <div class="manual-input pdebt-row-controls">
        <input type="number" id="cdebt-amt-${p.id}" placeholder="סכום..." step="0.01" min="0" inputmode="decimal">
        <button type="button" class="btn btn-success btn-sm" onclick="cofferPlayerDebtAdd('${p.id}')">+</button>
        <button type="button" class="btn btn-danger btn-sm" onclick="cofferPlayerDebtSub('${p.id}')">−</button>
      </div>
    </div>`;
  }).join('');
}

// ============================================================
// PLAYER DEBT SETTLEMENT DATE + NOTE (optional, per player)
// ============================================================
let _pdebtMetaPlayerId = null;
let _pdebtMetaSaving = false;
let _cofferDebtSheetSaving = false;

function openPlayerDebtMeta(playerId, afterDebtAdd = false) {
  const p = (players || []).find(pl => pl.id === playerId);
  if (!p) return;
  if (_pdebtMetaSaving) return;
  _pdebtMetaPlayerId = playerId;
  setText('pdm-title', 'תאריך סילוק והערה');
  setText('pdm-player-name', cofferPlayerDebtName(p));
  setText('pdm-status', afterDebtAdd ? 'החוב נשמר. אפשר להוסיף תאריך והערה, או לסגור ללא שינוי.' : '');
  document.getElementById('pdm-status').hidden = !afterDebtAdd;
  document.getElementById('pdm-skip').style.display = afterDebtAdd ? '' : 'none';
  setText('pdm-close', afterDebtAdd ? 'סגור' : 'ביטול');
  setVal('pdm-date', p.debt_due_date || '');
  setVal('pdm-note', p.note || '');
  openSheet('pdebt-meta-sheet');
}

async function savePlayerDebtMeta() {
  if (_pdebtMetaSaving) return;
  const playerId = _pdebtMetaPlayerId;
  if (!playerId) return;
  const dateVal = (document.getElementById('pdm-date')?.value || '').trim();
  const noteVal = (document.getElementById('pdm-note')?.value || '').trim();
  _pdebtMetaSaving = true;
  const buttons = document.querySelectorAll('#pdebt-meta-sheet button');
  buttons.forEach(btn => btn.disabled = true);
  try {
    await dbPatch('players', `?id=eq.${playerId}`, {
      debt_due_date: dateVal || null,
      note:          noteVal || null
    });
    const p = (players || []).find(pl => pl.id === playerId);
    if (p) { p.debt_due_date = dateVal || null; p.note = noteVal || null; }
    renderOtherPlayerDebts();
    closeSheet('pdebt-meta-sheet');
    showNotif('✅ נשמר');
  } catch (e) {
    showNotif('שגיאה: ' + e.message, 'error');
  } finally {
    _pdebtMetaSaving = false;
    buttons.forEach(btn => btn.disabled = false);
  }
}

function cofferPlayerDebtRowAmount(playerId) {
  const el = document.getElementById('cdebt-amt-' + playerId);
  const amount = parseFloat(el?.value);
  if (!amount || amount <= 0) {
    showNotif('אנא הזן סכום תקין', 'error');
    return null;
  }
  return amount;
}

async function cofferPlayerDebtAdd(playerId) {
  const amount = cofferPlayerDebtRowAmount(playerId);
  if (amount == null) return;
  const p = players.find(pl => pl.id === playerId);
  if (!p) return;
  await updatePlayerCofferDebt(playerId, n(p.debt) + amount, 'add', amount);
}

async function cofferPlayerDebtSub(playerId) {
  const amount = cofferPlayerDebtRowAmount(playerId);
  if (amount == null) return;
  const p = players.find(pl => pl.id === playerId);
  if (!p) return;
  await updatePlayerCofferDebt(playerId, n(p.debt) - amount, 'subtract', amount);
}

function confirmClearCofferPlayerDebt(playerId) {
  const p = players.find(pl => pl.id === playerId);
  if (!p) return;
  const name = cofferPlayerDebtName(p);
  document.getElementById('confirm-title').textContent = 'סילוק חוב';
  document.getElementById('confirm-msg').textContent =
    `האם לסגור את החוב של ${name} במלואו? השחקן יוסר מרשימת החובות הפעילים.`;
  document.getElementById('confirm-ok').textContent = 'סילוק מלא';
  document.getElementById('confirm-ok').onclick = async () => {
    closeConfirm();
    await updatePlayerCofferDebt(playerId, 0, 'clear', n(p.debt));
  };
  document.getElementById('confirm-overlay').style.display = 'flex';
}

async function sheetCofferPlayerDebt(action) {
  if (_cofferDebtSheetSaving) return;
  const playerId = document.getElementById('pd-player').value;
  const inputEl  = document.getElementById('pd-player-amount');
  const amount   = parseFloat(inputEl.value);
  if (!playerId)              { showNotif('אנא בחר שחקן', 'error');     return; }
  if (!amount || amount <= 0) { showNotif('אנא הזן סכום תקין', 'error'); return; }

  const p = players.find(pl => pl.id === playerId);
  if (!p) return;
  const newVal = action === 'add'
    ? n(p.debt) + amount
    : n(p.debt) - amount;

  _cofferDebtSheetSaving = true;
  const buttons = document.querySelectorAll('#debt-sheet button');
  buttons.forEach(btn => btn.disabled = true);
  try {
    const ok = await updatePlayerCofferDebt(playerId, newVal, action, amount);
    if (!ok) return;
    inputEl.value = '';
    clearPlayerAC('pd-player');
    closeSheet('debt-sheet');
    if (action === 'add' && !isOwnerPlayer(p)) openPlayerDebtMeta(playerId, true);
  } finally {
    _cofferDebtSheetSaving = false;
    buttons.forEach(btn => btn.disabled = false);
  }
}

function confirmClearPartnerDebt(person) {
  const label = person === 'ido' ? 'עידו' : 'מאור';
  const current = n(currentPeriod[`debt_${person}`]);
  if (current <= 0) {
    showNotif(`אין חוב פעיל ל${label}`, 'error');
    return;
  }
  document.getElementById('confirm-title').textContent = 'סילוק חוב';
  document.getElementById('confirm-msg').textContent =
    `האם לסגור את חוב ${label} במלואו (₪${fmt(current)})?`;
  document.getElementById('confirm-ok').textContent = 'סילוק מלא';
  document.getElementById('confirm-ok').onclick = async () => {
    closeConfirm();
    await _updateDebt(person, 0);
  };
  document.getElementById('confirm-overlay').style.display = 'flex';
}

async function quickDebt(person, amount) {
  const field  = `debt_${person}`;
  const newVal = Math.max(0, n(currentPeriod[field]) + amount);
  await _updateDebt(person, newVal);
}

async function manualDebt(person, sign) {
  const inputEl = document.getElementById(`debt-${person}-manual`);
  const amount  = parseFloat(inputEl.value);
  if (!amount || amount <= 0) { showNotif('אנא הזן סכום תקין', 'error'); return; }
  const field  = `debt_${person}`;
  const newVal = Math.max(0, n(currentPeriod[field]) + sign * amount);
  await _updateDebt(person, newVal);
  inputEl.value = '';
}

async function _updateDebt(person, newVal) {
  const field = `debt_${person}`;
  const delta = newVal - n(currentPeriod[field]);
  try {
    await dbPatch('current_period', '?id=eq.1', { [field]: newVal, updated_at: now() });
    currentPeriod[field] = newVal;
    setText(`debt-${person}-display`, fmt(newVal));

    // Keep funds page readonly fields in sync if they exist
    const fundsEl = document.getElementById(`funds-debt_${person}`);
    if (fundsEl) fundsEl.value = newVal;

    showNotif(`✅ חוב ${person === 'ido' ? 'עידו' : 'מאור'} עודכן → ₪${fmt(newVal)}`);

    if (delta !== 0) {
      try {
        await dbPost('debt_log', { person, amount: delta, created_by: getDisplayName(), created_at: now() });
      } catch {}
    }
    loadDashboard();
  } catch (e) {
    showNotif('שגיאה בעדכון חוב: ' + e.message, 'error');
  }
}

// — Debt log —
let debtLogFilter = null; // null = all, 'ido', 'maor', 'players'

async function openDebtLog() {
  debtLogFilter = null;
  document.getElementById('debt-log-overlay').style.display = 'flex';
  // Refresh player debts too, so the cards behind the popup can't disagree with the log
  try { players = (await dbGet('players', '?order=name.asc')) || []; renderOtherPlayerDebts(); } catch {}
  await loadDebtLogData();
}

function setDebtLogFilter(person) {
  debtLogFilter = person;
  document.querySelectorAll('#debt-log-filter .chart-toggle-btn').forEach(b =>
    b.classList.toggle('active', b.dataset.person === (person || 'all'))
  );
  loadDebtLogData();
}

function renderCofferDebtLogLine(r) {
  const oldB  = n(r.old_balance);
  const newB  = n(r.new_balance);
  const delta = newB - oldB;
  if (r.action === 'clear') {
    return `חוב סולק — <span class="debt-log-old">₪${fmt(oldB)}</span> ← <strong>₪0</strong>`;
  }
  const oldHtml = oldB > 0
    ? `<span class="debt-log-old">₪${fmt(oldB)}</span>`
    : `<span class="debt-log-zero">₪0</span>`;
  const deltaHtml = delta !== 0
    ? ` <span class="${delta > 0 ? 'debt-log-delta-pos' : 'debt-log-delta-neg'}">(${delta > 0 ? '+' : ''}₪${fmt(delta)})</span>`
    : '';
  return `היה ${oldHtml} עודכן ל <strong>₪${fmt(newB)}</strong>${deltaHtml}`;
}

function renderPartnerDebtLogLine(r) {
  const amt   = n(r.amount);
  const sign  = amt >= 0 ? '+' : '';
  const color = amt >= 0 ? 'debt-log-delta-pos' : 'debt-log-delta-neg';
  return `<span class="${color}">${sign}₪${fmt(amt)}</span> לחוב ${r.person === 'ido' ? 'עידו' : 'מאור'}`;
}

async function loadDebtLogData() {
  const body = document.getElementById('debt-log-body');
  body.innerHTML = '<div class="md-list-empty">טוען נתונים...</div>';

  try {
    let entries = [];

    if (debtLogFilter !== 'players') {
      const partnerQ = debtLogFilter
        ? `?person=eq.${debtLogFilter}&order=created_at.desc&limit=10`
        : '?order=created_at.desc&limit=10';
      const partnerRows = await dbGet('debt_log', partnerQ);
      entries = entries.concat((partnerRows || []).map(r => ({ kind: 'partner', at: r.created_at, row: r })));
    }

    if (!debtLogFilter || debtLogFilter === 'players') {
      try {
        const playerRows = await dbGet('coffer_debt_log', '?order=created_at.desc&limit=10&select=*,players(name,nickname)');
        entries = entries.concat((playerRows || []).map(r => ({ kind: 'player', at: r.created_at, row: r })));
      } catch (playerErr) {
        if (debtLogFilter === 'players') throw playerErr;
      }
    }

    entries.sort((a, b) => new Date(b.at) - new Date(a.at));
    entries = entries.slice(0, 10);

    if (!entries.length) {
      body.innerHTML = '<div class="md-list-empty">אין פעולות</div>';
      return;
    }

    body.innerHTML = entries.map(({ kind, row: r }) => {
      if (kind === 'partner') {
        const name = r.person === 'ido' ? 'עידו' : 'מאור';
        return `
        <div class="md-list-item">
          <div class="md-list-content">
            <div class="md-list-title debt-log-player">${name}</div>
            <div class="md-list-subtitle debt-log-detail">${renderPartnerDebtLogLine(r)}</div>
            <div class="md-list-subtitle">${fmtDateTime(r.created_at)}${r.created_by ? ' · ' + escHtml(r.created_by) : ''}</div>
          </div>
        </div>`;
      }
      const playerName = r.players
        ? escHtml(r.players.nickname || r.players.name || '—')
        : '—';
      const mainLine = r.old_balance != null
        ? renderCofferDebtLogLine(r)
        : escHtml(r.description || '');
      return `
      <div class="md-list-item">
        <div class="md-list-content">
          <div class="md-list-title debt-log-player">${playerName}</div>
          <div class="md-list-subtitle debt-log-detail">${mainLine}</div>
          <div class="md-list-subtitle">${fmtDateTime(r.created_at)}${r.created_by ? ' · ' + escHtml(r.created_by) : ''}</div>
        </div>
      </div>`;
    }).join('');
  } catch (e) {
    body.innerHTML = `<div class="md-list-empty">שגיאה בטעינת הנתונים: ${escHtml(e.message)}</div>`;
  }
}

function closeDebtLog(e) {
  if (e && e.target !== document.getElementById('debt-log-overlay')) return;
  document.getElementById('debt-log-overlay').style.display = 'none';
}

// ============================================================
// PAGE — PLAYER DEBTS (חובות לשחקנים)
// ============================================================
async function loadPlayerDebts() {
  try { players = (await dbGet('players', '?order=name.asc')) || []; } catch {}
  initAllPlayerACs();
  renderPlayerDebtsPage();
}

function playerDebtName(p) {
  return p.nickname || p.name;
}

function playerDebtDescription(action, name, amount, newVal) {
  if (action === 'add')      return `נוסף ₪${fmt(amount)} לחוב ל${name} → ₪${fmt(newVal)}`;
  if (action === 'subtract') return `הופחת ₪${fmt(amount)} מחוב ל${name} → ₪${fmt(newVal)}`;
  if (action === 'clear')    return `חוב ל${name} סולק במלואו`;
  return `חוב ל${name} עודכן → ₪${fmt(newVal)}`;
}

async function updateOwedToPlayer(playerId, newVal, action, inputAmount) {
  const p = players.find(pl => pl.id === playerId);
  if (!p) return false;
  newVal = Math.max(0, n(newVal));
  const oldVal = n(p.owed_to_player);
  if (newVal === oldVal && action !== 'clear') {
    showNotif('אין שינוי ביתרה', 'error');
    return false;
  }
  const name = playerDebtName(p);
  const description = playerDebtDescription(action, name, inputAmount, newVal);
  try {
    await dbPatch('players', `?id=eq.${playerId}`, { owed_to_player: newVal });
    p.owed_to_player = newVal;
    try {
      await dbPost('player_debt_log', {
        player_id: playerId,
        action,
        amount: n(inputAmount),
        old_balance: oldVal,
        new_balance: newVal,
        description,
        created_by: getDisplayName(),
        created_at: now()
      });
    } catch {}
    const toast = action === 'clear'
      ? `✅ חוב ל${name} סולק`
      : `✅ חוב ל${name} עודכן → ₪${fmt(newVal)}`;
    showNotif(toast);
    renderPlayerDebtsPage();
    return true;
  } catch (e) {
    showNotif('שגיאה בעדכון חוב: ' + e.message, 'error');
    return false;
  }
}

function renderPlayerDebtsPage() {
  const container = document.getElementById('player-debts-list');
  if (!container) return;
  const withDebt = (players || []).filter(p => n(p.owed_to_player) > 0)
    .sort((a, b) => n(b.owed_to_player) - n(a.owed_to_player) || playerDebtName(a).localeCompare(playerDebtName(b), 'he'));
  if (!withDebt.length) {
    container.innerHTML = '<div class="md-list-empty">אין לנו שחקנים עם חובות פעילים</div>';
    return;
  }
  container.innerHTML = withDebt.map(p => {
    const label = escHtml(p.nickname || p.name);
    const sub   = (p.nickname && p.name)
      ? `<div class="md-list-subtitle">${escHtml(p.name)}</div>`
      : '';
    return `
    <div class="md-list-item pdebt-row">
      <div class="pdebt-row-head">
        <div class="md-list-content">
          <div class="md-list-title">${label}</div>
          ${sub}
        </div>
        <div class="pdebt-row-amount"><span class="debt-currency">₪</span>${fmt(p.owed_to_player)}</div>
        <button type="button" class="md-icon-btn" onclick="confirmClearPlayerDebt('${p.id}')" title="סילוק מלא" aria-label="סילוק מלא">✕</button>
      </div>
      <div class="manual-input pdebt-row-controls">
        <input type="number" id="pdebt-amt-${p.id}" placeholder="סכום..." step="0.01" min="0" inputmode="decimal">
        <button type="button" class="btn btn-success btn-sm" onclick="playerDebtAdd('${p.id}')">+</button>
        <button type="button" class="btn btn-danger btn-sm" onclick="playerDebtSub('${p.id}')">−</button>
      </div>
    </div>`;
  }).join('');
}

function playerDebtRowAmount(playerId) {
  const el = document.getElementById('pdebt-amt-' + playerId);
  const amount = parseFloat(el?.value);
  if (!amount || amount <= 0) {
    showNotif('אנא הזן סכום תקין', 'error');
    return null;
  }
  return amount;
}

async function playerDebtAdd(playerId) {
  const amount = playerDebtRowAmount(playerId);
  if (amount == null) return;
  const p = players.find(pl => pl.id === playerId);
  if (!p) return;
  await updateOwedToPlayer(playerId, n(p.owed_to_player) + amount, 'add', amount);
}

async function playerDebtSub(playerId) {
  const amount = playerDebtRowAmount(playerId);
  if (amount == null) return;
  const p = players.find(pl => pl.id === playerId);
  if (!p) return;
  await updateOwedToPlayer(playerId, n(p.owed_to_player) - amount, 'subtract', amount);
}

function confirmClearPlayerDebt(playerId) {
  const p = players.find(pl => pl.id === playerId);
  if (!p) return;
  const name = playerDebtName(p);
  document.getElementById('confirm-title').textContent = 'סילוק חוב';
  document.getElementById('confirm-msg').textContent =
    `האם לסגור את החוב ל${name} במלואו? השחקן יוסר מרשימת החובות הפעילים.`;
  document.getElementById('confirm-ok').textContent = 'סילוק מלא';
  document.getElementById('confirm-ok').onclick = async () => {
    closeConfirm();
    await updateOwedToPlayer(playerId, 0, 'clear', n(p.owed_to_player));
  };
  document.getElementById('confirm-overlay').style.display = 'flex';
}

async function sheetNewPlayerDebt(action) {
  const playerId = document.getElementById('npd-player').value;
  const inputEl  = document.getElementById('npd-player-amount');
  const amount   = parseFloat(inputEl.value);
  if (!playerId)              { showNotif('אנא בחר שחקן', 'error');     return; }
  if (!amount || amount <= 0) { showNotif('אנא הזן סכום תקין', 'error'); return; }

  const p = players.find(pl => pl.id === playerId);
  if (!p) return;
  const newVal = action === 'add'
    ? n(p.owed_to_player) + amount
    : n(p.owed_to_player) - amount;

  const ok = await updateOwedToPlayer(playerId, newVal, action, amount);
  if (!ok) return;
  inputEl.value = '';
  clearPlayerAC('npd-player');
  closeSheet('player-debt-sheet');
}

async function openPlayerDebtLog() {
  document.getElementById('player-debt-log-overlay').style.display = 'flex';
  await loadPlayerDebtLogData();
}

async function loadPlayerDebtLogData() {
  const body = document.getElementById('player-debt-log-body');
  body.innerHTML = '<div class="md-list-empty">טוען נתונים...</div>';
  try {
    const data = await dbGet('player_debt_log', '?order=created_at.desc&limit=10&select=*,players(name,nickname)');
    if (!data || !data.length) {
      body.innerHTML = '<div class="md-list-empty">אין פעולות</div>';
      return;
    }
    body.innerHTML = data.map(r => {
      const playerName = r.players
        ? escHtml(r.players.nickname || r.players.name || '—')
        : '—';

      let mainLine;
      if (r.old_balance != null) {
        // Rich before/after display
        const oldB  = n(r.old_balance);
        const newB  = n(r.new_balance);
        const delta = newB - oldB;

        if (r.action === 'clear') {
          mainLine = `חוב סולק — <span class="debt-log-old">₪${fmt(oldB)}</span> ← <strong>₪0</strong>`;
        } else {
          const oldHtml = oldB > 0
            ? `<span class="debt-log-old">₪${fmt(oldB)}</span>`
            : `<span class="debt-log-zero">₪0</span>`;
          const deltaHtml = delta !== 0
            ? ` <span class="${delta > 0 ? 'debt-log-delta-pos' : 'debt-log-delta-neg'}">(${delta > 0 ? '+' : ''}₪${fmt(delta)})</span>`
            : '';
          mainLine = `היה ${oldHtml} עודכן ל <strong>₪${fmt(newB)}</strong>${deltaHtml}`;
        }
      } else {
        // Fallback for old records without old_balance
        mainLine = escHtml(r.description || '');
      }

      return `
      <div class="md-list-item">
        <div class="md-list-content">
          <div class="md-list-title debt-log-player">${playerName}</div>
          <div class="md-list-subtitle debt-log-detail">${mainLine}</div>
          <div class="md-list-subtitle">${fmtDateTime(r.created_at)}${r.created_by ? ' · ' + escHtml(r.created_by) : ''}</div>
        </div>
      </div>`;
    }).join('');
  } catch (e) {
    body.innerHTML = `<div class="md-list-empty">שגיאה בטעינת הנתונים: ${escHtml(e.message)}</div>`;
  }
}

function closePlayerDebtLog(e) {
  if (e && e.target !== document.getElementById('player-debt-log-overlay')) return;
  document.getElementById('player-debt-log-overlay').style.display = 'none';
}

// ============================================================
// PAGE 5 — HISTORY & GRAPHS
// ============================================================
async function loadHistory() {
  try {
    const data = await dbGet('history', '?order=period_end.desc');
    historyData = data || [];
    renderHistoryTable(historyData);
    renderYearFilterButtons();
    renderProfitChart();
  } catch (e) {
    showNotif('שגיאה בטעינת היסטוריה: ' + e.message, 'error');
  }
}

function renderHistoryTable(data) {
  const tbody = document.getElementById('history-table-body');
  if (!data.length) {
    tbody.innerHTML = '<div class="md-list-empty">אין נתוני היסטוריה</div>';
    return;
  }
  tbody.innerHTML = data.map(r => {
    const profitColor    = n(r.profit_total) >= 0 ? 'positive-color' : 'negative-color';
    const perPersonColor = (n(r.profit_total) / 2) >= 0 ? 'positive-color' : 'negative-color';
    const expensesIls    = chipsToIls(r.total_expenses_chips, historyRatio(r));
    return `
    <div class="md-list-item" style="cursor:pointer" onclick='openPeriodDetail(${JSON.stringify(r).replace(/'/g,"&#39;")})'>
      <div class="md-list-content">
        <div class="md-list-title">${fmtDate(r.period_end)}</div>
        <div class="md-list-subtitle">הוצ' ₪${fmt(expensesIls)} · משיכות ₪${fmt(r.total_withdrawals_ils)}${r.notes ? ' · ' + r.notes : ''}</div>
      </div>
      <div style="text-align:left;flex-shrink:0">
        <div class="md-list-trailing ${profitColor}">₪${fmt(r.profit_total)}</div>
        <div style="font-size:11px;color:var(--text-secondary);text-align:left">לאחד: <span class="${perPersonColor}">₪${fmt(n(r.profit_total)/2)}</span></div>
      </div>
    </div>`;
  }).join('');
}

function setChartMode(mode) {
  chartMode = mode;
  document.getElementById('chart-mode-person')?.classList.toggle('active', mode === 'person');
  document.getElementById('chart-mode-total')?.classList.toggle('active',  mode === 'total');
  renderProfitChart();
}

function setChartFilter(months) {
  chartMonths = months;
  chartYear   = null;
  ['3','6','12','all'].forEach(k => {
    const el = document.getElementById('chart-filter-' + k);
    if (el) el.classList.toggle('active', k === (months === null ? 'all' : String(months)));
  });
  document.querySelectorAll('#chart-year-group .chart-toggle-btn').forEach(b => b.classList.remove('active'));
  renderProfitChart();
}

function renderYearFilterButtons() {
  const container = document.getElementById('chart-year-group');
  if (!container) return;
  const years = [...new Set(
    historyData.map(r => r.period_end && new Date(r.period_end).getFullYear()).filter(Boolean)
  )].sort((a, b) => a - b);
  container.innerHTML = years.map(y =>
    `<button class="chart-toggle-btn${chartYear === y ? ' active' : ''}" onclick="setChartYear(${y})">${y}</button>`
  ).join('');
}

function setChartYear(year) {
  chartYear   = year;
  chartMonths = null;
  document.querySelectorAll('#chart-year-group .chart-toggle-btn').forEach(b =>
    b.classList.toggle('active', b.textContent.trim() === String(year))
  );
  ['3','6','12','all'].forEach(k => document.getElementById('chart-filter-' + k)?.classList.remove('active'));
  renderProfitChart();
}

function renderProfitChart() {
  const ctx = document.getElementById('profit-chart');
  if (!ctx) return;

  if (profitChart) { profitChart.destroy(); profitChart = null; }
  if (!historyData.length) return;

  // Sort ascending by date
  let sorted = [...historyData].sort((a, b) => new Date(a.period_end) - new Date(b.period_end));

  // Apply year or month filter (mutually exclusive)
  if (chartYear !== null) {
    sorted = sorted.filter(r => r.period_end && new Date(r.period_end).getFullYear() === chartYear);
  } else if (chartMonths !== null) {
    const cutoff = new Date();
    cutoff.setMonth(cutoff.getMonth() - chartMonths);
    sorted = sorted.filter(r => new Date(r.period_end) >= cutoff);
  }

  const isPersonMode = chartMode === 'person';
  const labels  = sorted.map(r => r.period_end ? fmtDate(r.period_end) : '');
  const profits = sorted.map(r => isPersonMode ? n(r.profit_total) / 2 : n(r.profit_total));

  // Cumulative sum
  const cumulative = profits.reduce((sum, v) => sum + v, 0);
  const cumulEl = document.getElementById('chart-cumulative');
  if (cumulEl) {
    cumulEl.textContent = '₪' + fmt(cumulative);
    cumulEl.style.color = cumulative >= 0 ? 'var(--positive)' : 'var(--negative)';
  }

  const chartLabel = isPersonMode ? 'רווח לאחד (₪)' : 'רווח כולל (₪)';

  profitChart = new Chart(ctx, {
    type: 'line',
    data: {
      labels,
      datasets: [{
        label: chartLabel,
        data: profits,
        borderColor: '#6c63ff',
        backgroundColor: 'rgba(108,99,255,0.08)',
        borderWidth: 2.5,
        pointBackgroundColor: profits.map(v => v >= 0 ? '#00d4aa' : '#ff4757'),
        pointRadius: 6,
        pointHoverRadius: 8,
        tension: 0.35,
        fill: true
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: c => '₪' + fmt(c.raw)
          }
        }
      },
      scales: {
        x: {
          ticks: { color: '#9090b0', font: { family: 'Heebo' } },
          grid:  { color: '#2a2a45' }
        },
        y: {
          ticks: { color: '#9090b0', font: { family: 'Heebo' }, callback: v => '₪' + fmt(v) },
          grid:  { color: '#2a2a45' }
        }
      }
    }
  });
}

function autoSplitProfit() {
  const total = parseFloat(document.getElementById('hist-profit-total').value) || 0;
  setVal('hist-profit-ido',  (total / 2).toFixed(2));
  setVal('hist-profit-maor', (total / 2).toFixed(2));
}

async function importHistory() {
  const start    = document.getElementById('hist-start').value;
  const end      = document.getElementById('hist-end').value;
  const expenses = parseFloat(document.getElementById('hist-expenses').value) || 0;
  const wds      = parseFloat(document.getElementById('hist-withdrawals').value) || 0;
  const pTotal   = parseFloat(document.getElementById('hist-profit-total').value) || 0;
  const pIdo     = parseFloat(document.getElementById('hist-profit-ido').value) || 0;
  const pMaor    = parseFloat(document.getElementById('hist-profit-maor').value) || 0;
  const notes    = document.getElementById('hist-notes').value.trim();

  if (!end) { showNotif('אנא הזן תאריך סיום', 'error'); return; }

  try {
    await dbPost('history', {
      period_start: start || null,
      period_end: end,
      total_expenses_chips: expenses,
      total_withdrawals_ils: wds,
      profit_total: pTotal,
      profit_ido: pIdo,
      profit_maor: pMaor,
      entry_type: 'manual_import',
      closed_by: getDisplayName(),
      notes: notes || null
    });

    ['hist-start','hist-end','hist-expenses','hist-withdrawals',
     'hist-profit-total','hist-profit-ido','hist-profit-maor','hist-notes']
      .forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });

    showNotif('✅ תקופה היסטורית נשמרה');
    await loadHistory();
  } catch (e) {
    showNotif('שגיאה בשמירה: ' + e.message, 'error');
  }
}

async function deleteHistory(id) {
  try {
    await dbDelete('history', `?id=eq.${id}`);
    showNotif('✅ רשומה נמחקה מההיסטוריה');
    await loadHistory();
  } catch (e) {
    showNotif('שגיאה במחיקה: ' + e.message, 'error');
  }
}

// ============================================================
// PERIOD DETAIL MODAL
// ============================================================
function openPeriodDetail(r) {
  const title = document.getElementById('pd-title');
  const body  = document.getElementById('pd-body');
  if (!title || !body) return;

  title.textContent = `פרטי תקופה — ${r.period_end ? fmtDate(r.period_end) : ''}`;

  const section = (icon, label, html) =>
    html ? `<div class="pd-section"><div class="pd-section-title">${icon} ${label}</div>${html}</div>` : '';

  const miniTable = (headers, rows) => {
    if (!rows || !rows.length) return '<p class="pd-empty">אין רשומות</p>';
    const ths = headers.map(h => `<th>${h}</th>`).join('');
    const trs = rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('');
    return `<div class="table-container"><table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table></div>`;
  };

  // Counter + BadBeat
  const _hRatio = historyRatio(r);
  const counterHtml = r.counter_snapshot
    ? `<div class="pd-stat">Counter: <strong>${fmt(n(r.counter_snapshot))} צ'</strong> = <strong>₪${fmt(chipsToIls(r.counter_snapshot, _hRatio))}</strong></div>`
    : '';
  const bbSnap = n(r.badbeat_snapshot);
  const badBeatHtml = bbSnap > 0
    ? `<div class="pd-stat">BadBeat: <strong>${fmt(bbSnap)} צ'</strong> = <strong>₪${fmt(chipsToIls(bbSnap, _hRatio))}</strong></div>`
    : '';

  // תרחיש משיכה שנקבע בסגירה (snapshot אינפורמטיבי — סימולציה בלבד)
  const scn = r.scenario_snapshot;
  const scnHtml = scn
    ? `<div class="pd-section"><div class="pd-section-title">✨ תרחיש משיכה שנקבע בסגירה</div>` +
      `<div class="pd-stat pd-scn-sim">סימולציה בלבד — לא בוצעה משיכה בפועל</div>` +
      `<div class="pd-stat">סכום המשיכה בתרחיש: <strong>₪${fmt(scn.simulated_withdrawal_ils)}</strong></div>` +
      (scn.requested_target_ils != null
        ? `<div class="pd-stat">יעד מבוקש: <strong>₪${fmt(scn.requested_target_ils)}</strong>` +
          (scn.status === 'infeasible' ? ` — <span class="negative-color">חריג מהזמין בתרחיש: ₪${fmt(scn.delta_ils)}</span>` :
           scn.status === 'rounded' ? ` — הפרש עיגול: ${scn.delta_ils >= 0 ? '+' : '−'}₪${fmt(Math.abs(scn.delta_ils))}` : '') +
          `</div>` : '') +
      `<div class="pd-stat">קאונטר נשאר: <strong>${scn.counter_pct}%</strong> = <strong>₪${fmt(scn.counter_kept_ils)}</strong></div>` +
      `<div class="pd-stat">BadBeat נשאר: <strong>${scn.bb_pct}%</strong> = <strong>₪${fmt(scn.bb_kept_ils)}</strong></div>` +
      (n(scn.extra_retained_ils) > 0 ? `<div class="pd-stat">מזומן נוסף נשאר בקופה: <strong>₪${fmt(scn.extra_retained_ils)}</strong></div>` : '') +
      `</div>`
    : '';

  // Summary
  const summaryHtml = `<div class="pd-stat-grid">
    <div class="pd-stat-item"><span>רווח כולל</span><strong class="${n(r.profit_total)>=0?'positive-color':'negative-color'}">₪${fmt(r.profit_total)}</strong></div>
    <div class="pd-stat-item"><span>רווח לאחד</span><strong class="${n(r.profit_total)>=0?'positive-color':'negative-color'}">₪${fmt(n(r.profit_total)/2)}</strong></div>
    <div class="pd-stat-item"><span>הוצאות</span><strong>₪${fmt(chipsToIls(r.total_expenses_chips, _hRatio))}</strong></div>
    <div class="pd-stat-item"><span>משיכות</span><strong>₪${fmt(r.total_withdrawals_ils)}</strong></div>
    <div class="pd-stat-item"><span>הוצאות כלליות</span><strong>₪${fmt(n(r.total_general_expenses_ils))}</strong></div>
  </div>`;

  // Withdrawals
  const wdHtml = miniTable(
    ['שחקן','סכום (₪)','תאריך'],
    (r.detail_withdrawals || []).map(x => [x.player, `₪${fmt(x.amount_ils)}`, x.date ? fmtDate(x.date) : ''])
  );

  // Rakeback
  const rbHtml = miniTable(
    ['שחקן','צ\'יפים','₪'],
    (r.detail_rakeback || []).map(x => [x.player, fmt(x.rakeback_chips), `₪${fmt(x.rakeback_ils)}`])
  );

  // Tournaments
  const tnHtml = miniTable(
    ['שחקן','פרס (צ\')','פרס (₪)'],
    (r.detail_tournaments || []).map(x => [x.player, fmt(x.prize_chips), `₪${fmt(x.prize_ils)}`])
  );

  // Bonuses
  const bnHtml = miniTable(
    ['שחקן','צ\'יפים','₪','הערה'],
    (r.detail_bonuses || []).map(x => [x.player, fmt(x.chips), `₪${fmt(x.ils)}`, x.note || '—'])
  );

  // Referrals
  const refHtml = miniTable(
    ['מפנה','מופנה','צ\'יפים'],
    (r.detail_referrals || []).map(x => [x.referring, x.referred, fmt(x.chips)])
  );

  // הזנת כספים (funds_detail) — פירוט מלא של כל השדות כפי שהיו בסגירה
  const fundsHtml = (() => {
    const fd = r.funds_detail;
    if (!fd) return '<p class="pd-empty">פירוט הזנת כספים לא נשמר בתקופה זו</p>';
    const rows = FUNDS_ILS_FIELDS
      .filter(([k]) => fd[k] != null)
      .map(([k, label]) => [label, `₪${fmt(n(fd[k]))}`]);
    if (fd.bit_other_amount != null)
      rows.push([fd.bit_other_name || 'ביט אחר', `₪${fmt(n(fd.bit_other_amount))}`]);
    if (fd.counter != null)
      rows.push(['קאונטר', `${fmt(n(fd.counter))} צ' = ₪${fmt(chipsToIls(n(fd.counter), _hRatio))}`]);
    if (fd.badbeat != null)
      rows.push(['BadBeat', `${fmt(n(fd.badbeat))} צ' = ₪${fmt(chipsToIls(n(fd.badbeat), _hRatio))}`]);
    if (fd.rake_app != null)
      rows.push(['Total Rake (App)', `₪${fmt(n(fd.rake_app))}`]);
    return miniTable(['שדה','סכום'], rows);
  })();

  // General expenses
  const expHtml = miniTable(
    ['תיאור','מהות','סכום (₪)'],
    (r.detail_expenses || []).map(x => [x.description || '—', expenseCategoryLabel(x), `₪${fmt(x.amount_ils)}`])
  );

  body.innerHTML =
    summaryHtml +
    ((counterHtml || badBeatHtml) ? `<div class="pd-section">${counterHtml}${badBeatHtml}</div>` : '') +
    section('💰','הזנת כספים',      fundsHtml) +
    scnHtml +
    section('💳','משיכות',         wdHtml)  +
    section('💸','החזר גנייה',     rbHtml)  +
    section('🏆','טורנירים',       tnHtml)  +
    section('🎁','בונוס צ\'יפים',  bnHtml)  +
    section('🤝','חבר מביא חבר',  refHtml) +
    section('🧾','הוצאות כלליות', expHtml);

  document.getElementById('period-detail-overlay').style.display = 'flex';
}

function closePeriodDetail(e) {
  if (e && e.target !== document.getElementById('period-detail-overlay')) return;
  document.getElementById('period-detail-overlay').style.display = 'none';
}

// ============================================================
// PLAYER STATS MODAL
// ============================================================
async function openPlayerStats(playerId, playerName) {
  const title = document.getElementById('ps-title');
  const body  = document.getElementById('ps-body');
  if (!title || !body) return;

  title.textContent = playerName || 'סטטיסטיקות שחקן';
  body.innerHTML = '<div class="pd-empty">טוען נתונים...</div>';
  openSheet('player-stats-overlay');

  try {
    const allHistory = await dbGet('history',
      '?order=period_end.desc&select=period_end,chips_per_shekel,detail_rakeback,detail_tournaments,detail_bonuses,detail_referrals,detail_withdrawals');

    psState = { playerName, year: null, fromDate: null, toDate: null, rows: collectPlayerStatRows(allHistory || [], playerName) };
    renderPlayerStatsBody();
  } catch (e) {
    body.innerHTML = `<div class="pd-empty">שגיאה: ${e.message}</div>`;
  }
}

let psState = { playerName: '', year: null, fromDate: null, toDate: null, rows: [] };

function collectPlayerStatRows(history, playerName) {
  const rows = [];
  const matchName = s => s && s.toLowerCase() === playerName.toLowerCase();

  history.forEach(h => {
    const date = h.period_end || '';
    const ratio = historyRatio(h);

    (h.detail_withdrawals || []).filter(x => matchName(x.player)).forEach(x => {
      rows.push({ date, category: 'משיכה', detail: `₪${fmt(x.amount_ils)}`, wdIls: n(x.amount_ils) });
    });
    (h.detail_rakeback || []).filter(x => matchName(x.player)).forEach(x => {
      const chips = n(x.rakeback_chips);
      const ils = (x.rakeback_ils != null && x.rakeback_ils !== '') ? n(x.rakeback_ils) : chipsToIls(chips, ratio);
      rows.push({ date, category: 'החזר גנייה', detail: psMoneyChips(ils, chips), rbIls: ils, rbChips: chips });
    });
    (h.detail_tournaments || []).filter(x => matchName(x.player)).forEach(x => {
      const chips = n(x.prize_chips);
      const ils = (x.prize_ils != null && x.prize_ils !== '') ? n(x.prize_ils) : chipsToIls(chips, ratio);
      rows.push({ date, category: 'טורניר', detail: psMoneyChips(ils, chips), tnIls: ils, tnChips: chips });
    });
    (h.detail_bonuses || []).filter(x => matchName(x.player)).forEach(x => {
      const chips = n(x.chips);
      const ils = (x.ils != null && x.ils !== '') ? n(x.ils) : chipsToIls(chips, ratio);
      const noteTxt = x.note ? ` — ${x.note}` : '';
      rows.push({ date, category: 'בונוס', detail: psMoneyChips(ils, chips) + noteTxt, bnIls: ils, bnChips: chips });
    });
    (h.detail_referrals || []).filter(x => matchName(x.referring) || matchName(x.referred)).forEach(x => {
      const role = matchName(x.referring) ? `הפנה את ${x.referred}` : `הופנה ע"י ${x.referring}`;
      rows.push({ date, category: 'חבר מביא חבר', detail: `${role} — ${fmt(x.chips)} צ'` });
    });
  });
  return rows;
}

function psRowYear(date) {
  if (!date) return null;
  const y = parseInt(String(date).slice(0, 4), 10);
  return Number.isFinite(y) ? y : null;
}

function psFilteredRows() {
  return (psState.rows || []).filter(r => {
    const d = r.date || '';
    if (psState.fromDate && d < psState.fromDate) return false;
    if (psState.toDate && d > psState.toDate) return false;
    if (!psState.fromDate && !psState.toDate && psState.year != null) {
      return psRowYear(d) === psState.year;
    }
    return true;
  });
}

function psMoneyChips(ils, chips) {
  return `₪${fmt(ils)}<small class="ps-chips"> (${fmt(chips)} צ')</small>`;
}

function setPsYear(year) {
  if (year == null || year === '') {
    psState.year = null;
    psState.fromDate = null;
    psState.toDate = null;
  } else {
    psState.year = Number(year);
    psState.fromDate = year + '-01-01';
    psState.toDate = year + '-12-31';
  }
  renderPlayerStatsBody();
}

function setPsRange(from, to) {
  psState.fromDate = from || null;
  psState.toDate = to || null;
  const fy = psState.fromDate && psState.fromDate.slice(0, 4);
  const ty = psState.toDate && psState.toDate.slice(0, 4);
  psState.year = (fy && fy === ty && psState.fromDate === fy + '-01-01' && psState.toDate === ty + '-12-31')
    ? Number(fy) : null;
  renderPlayerStatsBody();
}

function renderPlayerStatsBody() {
  const body = document.getElementById('ps-body');
  if (!body) return;

  const allRows = psState.rows || [];
  const years = [...new Set(allRows.map(r => psRowYear(r.date)).filter(Boolean))].sort((a, b) => b - a);

  const rows = psFilteredRows();
  const totals = rows.reduce((t, r) => {
    t.wdIls += n(r.wdIls);
    t.rbIls += n(r.rbIls);
    t.rbChips += n(r.rbChips);
    t.tnIls += n(r.tnIls);
    t.tnChips += n(r.tnChips);
    t.bnIls += n(r.bnIls);
    t.bnChips += n(r.bnChips);
    return t;
  }, { wdIls: 0, rbIls: 0, rbChips: 0, tnIls: 0, tnChips: 0, bnIls: 0, bnChips: 0 });

  const noRange = !psState.fromDate && !psState.toDate;
  const yearBtns = [`<button type="button" class="ps-chip${psState.year == null && noRange ? ' active' : ''}" onclick="setPsYear(null)">הכל</button>`]
    .concat(years.map(y => `<button type="button" class="ps-chip${psState.year === y ? ' active' : ''}" onclick="setPsYear(${y})">${y}</button>`))
    .join('');

  const filtersHtml = `<div class="ps-filters">
    <div class="ps-chip-row">${yearBtns}</div>
    <div class="ps-range">
      <label class="ps-range-field">מ
        <input type="date" id="ps-from" value="${escHtml(psState.fromDate || '')}" onchange="setPsRange(this.value, document.getElementById('ps-to').value)">
      </label>
      <label class="ps-range-field">עד
        <input type="date" id="ps-to" value="${escHtml(psState.toDate || '')}" onchange="setPsRange(document.getElementById('ps-from').value, this.value)">
      </label>
    </div>
  </div>`;

  const totalsHtml = `<div class="ps-stat-grid">
    <div class="ps-stat"><span>סה"כ משיכות</span><strong>₪${fmt(totals.wdIls)}</strong></div>
    <div class="ps-stat"><span>החזר גנייה</span><strong>${psMoneyChips(totals.rbIls, totals.rbChips)}</strong></div>
    <div class="ps-stat"><span>טורנירים</span><strong>${psMoneyChips(totals.tnIls, totals.tnChips)}</strong></div>
    <div class="ps-stat"><span>בונוסים</span><strong>${psMoneyChips(totals.bnIls, totals.bnChips)}</strong></div>
  </div>`;

  let listHtml = '';
  if (rows.length) {
    listHtml = `<div class="ps-history-label">היסטוריה מפורטת</div>
      <div class="ps-history">${rows.map(r => `
        <div class="ps-row">
          <div class="ps-row-meta">
            <span class="ps-date">${fmtDate(r.date)}</span>
            <span class="ps-cat">${r.category}</span>
          </div>
          <div class="ps-detail">${r.detail}</div>
        </div>`).join('')}</div>`;
  } else {
    listHtml = `<div class="pd-empty">${allRows.length ? 'אין נתונים לסינון שנבחר' : 'אין נתונים היסטוריים לשחקן זה עדיין'}</div>`;
  }

  body.innerHTML = filtersHtml + totalsHtml + listHtml;
}

function closePlayerStats() {
  closeSheet('player-stats-overlay');
}

// ============================================================
// PAGE 6 — PLAYERS
// ============================================================
const WITHDRAWAL_LABELS = {
  bit:           '💳 ביט',
  paybox:        '📱 פייבוקס',
  cashcash:      '💰 קאשקאש',
  bank_transfer: '🏦 העברה בנקאית'
};

async function loadPlayers() {
  try {
    players = (await dbGet('players', '?order=name.asc')) || [];
    renderPlayersTable();
  } catch (e) {
    showNotif('שגיאה בטעינת שחקנים: ' + e.message, 'error');
  }
}

function getPlayersSearchQuery() {
  return (document.getElementById('players-search')?.value || '').trim().toLowerCase();
}

function getFilteredPlayers() {
  const q = getPlayersSearchQuery();
  if (!q) return [...players];
  return players.filter(p =>
    (p.name || '').toLowerCase().includes(q) ||
    (p.nickname || '').toLowerCase().includes(q)
  );
}

function filterPlayersList() {
  renderPlayersTable();
}

function renderPlayersTable() {
  const tbody      = document.getElementById('players-table-body');
  const cardsBody  = document.getElementById('players-cards-body');
  const countEl    = document.getElementById('players-count');
  const filtered   = getFilteredPlayers();
  const q          = getPlayersSearchQuery();

  if (countEl) {
    countEl.textContent = q ? `${filtered.length}/${players.length}` : String(players.length);
  }

  if (!players.length) {
    tbody.innerHTML     = '<tr><td colspan="6" class="empty-state">אין שחקנים רשומים</td></tr>';
    cardsBody.innerHTML = '<div class="empty-state">אין שחקנים רשומים</div>';
    return;
  }

  if (!filtered.length) {
    tbody.innerHTML     = '<tr><td colspan="6" class="empty-state">לא נמצאו שחקנים תואמים</td></tr>';
    cardsBody.innerHTML = '<div class="empty-state">לא נמצאו שחקנים תואמים</div>';
    return;
  }

  // — Desktop table rows —
  tbody.innerHTML = filtered.map(p => {
    const rb    = rakebackCellLabel(p);
    const wdLbl = WITHDRAWAL_LABELS[p.preferred_withdrawal] || '—';
    return `
    <tr id="pr-${p.id}">
      <td><strong>${escHtml(p.name)}</strong></td>
      <td style="color:var(--text-secondary)">${escHtml(p.nickname || '—')}</td>
      <td>${rb}</td>
      <td>${wdLbl}</td>
      <td style="color:var(--text-muted)">${fmtDate(p.created_at)}</td>
      <td>
        <div class="action-row">
          <button class="btn btn-secondary btn-xs" onclick="openEditModal('${p.id}')">✏️ ערוך</button>
          <button class="btn btn-secondary btn-xs" onclick="openPlayerStats('${p.id}','${escHtml(p.nickname||p.name)}')">📊</button>
          <button class="btn btn-danger btn-xs" onclick="deletePlayer('${p.id}')">🗑️</button>
        </div>
      </td>
    </tr>`;
  }).join('');

  // — Mobile player cards —
  cardsBody.innerHTML = filtered.map(p => {
    const rb    = rakebackCellLabel(p);
    const wdLbl = WITHDRAWAL_LABELS[p.preferred_withdrawal] || '—';
    return `
    <div class="md-list-item" style="flex-direction:column;align-items:stretch;gap:8px">
      <div style="display:flex;align-items:center;gap:10px">
        <div class="md-list-content">
          <div class="md-list-title">${escHtml(p.name)}${p.nickname ? ` <span style="font-weight:400;color:var(--text-secondary)">"${escHtml(p.nickname)}"</span>` : ''}</div>
          <div class="md-list-subtitle">החזר גנייה: ${rb} · ${wdLbl}</div>
        </div>
        <button class="md-icon-btn" style="color:var(--text-secondary);font-size:15px" onclick="openPlayerStats('${p.id}','${escHtml(p.nickname||p.name)}')" title="סטטיסטיקות">📊</button>
        <button class="md-icon-btn" style="color:var(--accent);font-size:15px" onclick="openEditModal('${p.id}')" title="ערוך">✏️</button>
        <button class="md-icon-btn" onclick="deletePlayer('${p.id}')" title="מחק">🗑️</button>
      </div>
    </div>`;
  }).join('');
}

function openAddPlayerModal() {
  const existing = document.getElementById('add-player-modal');
  if (existing) existing.remove();

  const modal = document.createElement('div');
  modal.id = 'add-player-modal';
  modal.className = 'confirm-overlay';
  modal.innerHTML = `
    <div class="confirm-dialog" style="max-width:480px;text-align:right">
      <h3 style="color:var(--accent);margin-bottom:20px">➕ הוסף שחקן חדש</h3>
      <div class="form-group">
        <label>שם מלא <span class="required">*</span></label>
        <input type="text" id="ap-name" placeholder="ישראל ישראלי"
               onkeydown="if(event.key==='Enter') addPlayer()">
      </div>
      <div class="form-group">
        <label>כינוי</label>
        <input type="text" id="ap-nickname" placeholder="ניק / שם בשולחן...">
      </div>
      <div class="form-group">
        <label>אחוז החזר גנייה (%)</label>
        <input type="number" id="ap-rakeback" placeholder="0" min="0" max="100">
        <span class="field-hint">השאר ריק אם אין החזר גנייה</span>
      </div>
      <div class="form-group">
        <label>החזר גנייה בתוקף עד</label>
        <input type="date" id="ap-rakeback-until">
        <span class="field-hint">השאר ריק אם ללא תאריך תפוגה</span>
      </div>
      <div class="form-group">
        <label>אופן משיכה מועדף</label>
        <select id="ap-withdrawal">
          <option value="bit">💳 ביט</option>
          <option value="paybox">📱 פייבוקס</option>
          <option value="cashcash">💰 קאשקאש</option>
          <option value="bank_transfer">🏦 העברה בנקאית</option>
        </select>
      </div>
      <div class="confirm-buttons" style="margin-top:20px">
        <button class="btn btn-success" onclick="addPlayer()">➕ הוסף שחקן</button>
        <button class="btn btn-secondary" onclick="closeAddPlayerModal()">ביטול</button>
      </div>
    </div>`;
  document.body.appendChild(modal);
  document.getElementById('ap-name').focus();
}

function closeAddPlayerModal() {
  document.getElementById('add-player-modal')?.remove();
}

// Edit modal
function openEditModal(id) {
  const p = players.find(pl => pl.id === id);
  if (!p) return;

  // Remove existing modal if any
  const existing = document.getElementById('edit-player-modal');
  if (existing) existing.remove();

  const modal = document.createElement('div');
  modal.id = 'edit-player-modal';
  modal.className = 'confirm-overlay';
  modal.innerHTML = `
    <div class="confirm-dialog" style="max-width:480px;text-align:right">
      <h3 style="color:var(--accent);margin-bottom:20px">✏️ עריכת שחקן</h3>
      <div class="form-group">
        <label>שם מלא <span class="required">*</span></label>
        <input type="text" id="ep-name" value="${escHtml(p.name)}" placeholder="שם מלא...">
      </div>
      <div class="form-group">
        <label>כינוי</label>
        <input type="text" id="ep-nickname" value="${escHtml(p.nickname || '')}" placeholder="כינוי / ניק...">
      </div>
      <div class="form-group">
        <label>אחוז החזר גנייה (%)</label>
        <input type="number" id="ep-rakeback" value="${p.rakeback_percent ?? ''}" min="0" max="100" placeholder="השאר ריק אם אין">
      </div>
      <div class="form-group">
        <label>החזר גנייה בתוקף עד</label>
        <input type="date" id="ep-rakeback-until" value="${p.rakeback_until || ''}">
        <span class="field-hint">השאר ריק אם ללא תאריך תפוגה</span>
      </div>
      <div class="form-group">
        <label>אופן משיכה מועדף</label>
        <select id="ep-withdrawal">
          <option value="bit"           ${p.preferred_withdrawal==='bit'           ?'selected':''}>💳 ביט</option>
          <option value="paybox"        ${p.preferred_withdrawal==='paybox'        ?'selected':''}>📱 פייבוקס</option>
          <option value="cashcash"      ${p.preferred_withdrawal==='cashcash'      ?'selected':''}>💰 קאשקאש</option>
          <option value="bank_transfer" ${p.preferred_withdrawal==='bank_transfer' ?'selected':''}>🏦 העברה בנקאית</option>
        </select>
      </div>
      <div class="confirm-buttons" style="margin-top:20px">
        <button class="btn btn-success" onclick="savePlayer('${id}')">💾 שמור</button>
        <button class="btn btn-secondary" onclick="document.getElementById('edit-player-modal').remove()">ביטול</button>
      </div>
    </div>`;
  document.body.appendChild(modal);
  document.getElementById('ep-name').focus();
}

async function savePlayer(id) {
  const name       = document.getElementById('ep-name')?.value.trim();
  const nickname   = document.getElementById('ep-nickname')?.value.trim() || null;
  const rbVal      = document.getElementById('ep-rakeback')?.value;
  const rb         = rbVal !== '' ? parseFloat(rbVal) : null;
  const rbUntil    = document.getElementById('ep-rakeback-until')?.value || null;
  const withdrawal = document.getElementById('ep-withdrawal')?.value || 'bit';

  if (!name) { showNotif('אנא הזן שם שחקן', 'error'); return; }
  if (rb !== null && (isNaN(rb) || rb < 0 || rb > 100)) {
    showNotif('אחוז החזר חייב להיות 0–100', 'error'); return;
  }

  try {
    await dbPatch('players', `?id=eq.${id}`, {
      name, nickname, rakeback_percent: rb, rakeback_until: rbUntil, preferred_withdrawal: withdrawal
    });
    const p = players.find(pl => pl.id === id);
    if (p) Object.assign(p, { name, nickname, rakeback_percent: rb, rakeback_until: rbUntil, preferred_withdrawal: withdrawal });

    document.getElementById('edit-player-modal')?.remove();
    renderPlayersTable();
    showNotif('✅ שחקן עודכן בהצלחה');
  } catch (e) {
    showNotif('שגיאה: ' + e.message, 'error');
  }
}

async function addPlayer() {
  const name       = document.getElementById('ap-name')?.value.trim();
  const nickname   = document.getElementById('ap-nickname')?.value.trim() || null;
  const rbVal      = document.getElementById('ap-rakeback')?.value;
  const rb         = rbVal !== '' ? parseFloat(rbVal) : null;
  const rbUntil    = document.getElementById('ap-rakeback-until')?.value || null;
  const withdrawal = document.getElementById('ap-withdrawal')?.value || 'bit';

  if (!name) { showNotif('אנא הזן שם שחקן', 'error'); return; }
  if (rb !== null && (isNaN(rb) || rb < 0 || rb > 100)) {
    showNotif('אחוז החזר חייב להיות 0–100', 'error'); return;
  }

  try {
    const result = await dbPost('players', {
      name, nickname, rakeback_percent: rb, rakeback_until: rbUntil,
      preferred_withdrawal: withdrawal, created_at: now()
    });
    if (result && result[0]) players.push(result[0]);

    closeAddPlayerModal();
    renderPlayersTable();
    showNotif('✅ שחקן נוסף בהצלחה');
  } catch (e) {
    showNotif('שגיאה: ' + e.message, 'error');
  }
}

async function deletePlayer(id) {
  try {
    await dbDelete('players', `?id=eq.${id}`);
    players = players.filter(p => p.id !== id);
    renderPlayersTable();
    showNotif('✅ שחקן נמחק');
  } catch (e) {
    showNotif('שגיאה: ' + e.message, 'error');
  }
}

// ============================================================
// CLOSE PERIOD
// ============================================================

// פרטי הזנת כספים שנשמרים בסגירה (funds_detail בהיסטוריה)
let fundsDetailReady = false; // true after probing that history has the funds_detail column
async function probeFundsDetailColumn() {
  try { await dbGet('history', '?select=funds_detail&limit=1'); fundsDetailReady = true; }
  catch (e) { fundsDetailReady = false; }
}
const FUNDS_ILS_FIELDS = [
  ['bit_maor','ביט מאור'],['bit_ido','ביט עידו'],['bit_ravit','ביט רוית'],['bit_dorin','ביט דורין'],
  ['paybox_maor','פייבוקס מאור'],['paybox_ido','פייבוקס עידו'],
  ['cashcash_maor','מזומן מאור'],['cashcash_ido','מזומן עידו'],
  ['bank_maor','בנק מאור'],['bank_ido','בנק עידו'],['bank_leumi','בנק לאומי'],
  ['pocket_maor','כיס פרטי מאור'],['pocket_ido','כיס פרטי עידו'],
  ['pocket_ravit','כיס פרטי רוית'],['pocket_dorin','כיס פרטי דורין']
];
function fundsEntriesTotal(fd) {
  let s = n(fd.bit_other_amount);
  for (const [k] of FUNDS_ILS_FIELDS) s += n(fd[k]);
  return s;
}
// ברירת מחדל לתאריך פתיחת תקופה: שני ימי חמישי אחורה, בלי לספור את יום הסגירה עצמו
function defaultPeriodStart() {
  const d = new Date();
  do { d.setDate(d.getDate() - 1); } while (d.getDay() !== 4);
  d.setDate(d.getDate() - 7);
  return israelDateStr(d);
}

function confirmClosePeriod() {
  document.getElementById('confirm-title').textContent = '⚠️ סגירת תקופה';
  document.getElementById('confirm-msg').innerHTML =
    'פעולה זו תשמור את נתוני התקופה הנוכחית בהיסטוריה ותאפס את כל הנתונים.<br>' +
    '<strong style="color:var(--negative)">פעולה זו בלתי הפיכה!</strong><br><br>' +
    '<label for="close-period-start-date">תאריך תחילת התקופה</label><br>' +
    `<input type="date" id="close-period-start-date" max="${yesterday()}" value="${defaultPeriodStart()}">`;
  document.getElementById('confirm-ok').onclick = () => {
    const dateVal = document.getElementById('close-period-start-date')?.value;
    if (!dateVal)          { showNotif('אנא הזן תאריך תחילת תקופה', 'error');        return; }
    if (dateVal >= today()){ showNotif('התאריך חייב להיות קטן מהיום הנוכחי', 'error'); return; }
    closeConfirm();
    closePeriod(dateVal);
  };
  document.getElementById('confirm-overlay').style.display = 'flex';
}

function closeConfirm() {
  document.getElementById('confirm-overlay').style.display = 'none';
  const ok = document.getElementById('confirm-ok');
  if (ok) ok.textContent = 'אשר';
}

let eventCloseAttemptId = null; // Keep the archive RPC id stable if its response is lost.
async function closePeriod(periodStart) {
  showNotif('⏳ מבצע סגירת תקופה...', 'info');
  try {
    // 1. Fetch full detail from all blue tables (with player names)
    const [rb, tn, bn, ref, wd, exp] = await Promise.all([
      dbGet('blue_table_rakeback',   '?select=*,players(name,nickname)&order=created_at.asc'),
      dbGet('blue_table_tournaments','?select=*,players(name,nickname)&order=created_at.asc'),
      dbGet('blue_table_bonuses',    '?select=*,players(name,nickname)&order=created_at.asc'),
      dbGet('blue_table_referrals',  '?select=id,chips_amount,created_at,referring_player_id,referred_player_id'),
      dbGet('withdrawals',           '?select=*,players(name,nickname)&order=created_at.asc'),
      dbGet('blue_table_expenses',   '?order=created_at.asc')
    ]);

    const sumField    = (arr, key) => (arr || []).reduce((s, r) => s + n(r[key]), 0);
    const playerLabel = p => p?.nickname || p?.name || '—';

    // Build JSONB detail snapshots
    const detailRakeback = (rb || []).map(r => ({
      player: playerLabel(r.players),
      rakeback_chips: n(r.rakeback_amount),
      rakeback_ils:   chipsToIls(r.rakeback_amount),
      date: israelDateFromTimestamp(r.created_at)
    }));

    const detailTournaments = (tn || []).map(r => ({
      player:      playerLabel(r.players),
      prize_chips: n(r.prize_chips),
      prize_ils:   chipsToIls(r.prize_chips),
      date: israelDateFromTimestamp(r.created_at)
    }));

    const detailBonuses = (bn || []).map(r => ({
      player:      playerLabel(r.players),
      chips:       n(r.chips_amount),
      ils:         chipsToIls(r.chips_amount),
      note:        r.note || '',
      date: israelDateFromTimestamp(r.created_at)
    }));

    const detailReferrals = (ref || []).map(r => {
      const from = players.find(p => p.id === r.referring_player_id);
      const to   = players.find(p => p.id === r.referred_player_id);
      return {
        referring: playerLabel(from),
        referred:  playerLabel(to),
        chips:     n(r.chips_amount),
        date: israelDateFromTimestamp(r.created_at)
      };
    });

    const detailWithdrawals = (wd || []).map(r => ({
      player: playerLabel(r.players),
      amount_ils: n(r.amount_ils),
      method: r.method || '',
      date: israelDateFromTimestamp(r.created_at)
    }));

    const detailExpenses = (exp || []).map(r => ({
      description: r.description,
      category: r.category,
      other_description: r.other_description || '',
      amount_ils: n(r.amount_ils),
      date: israelDateFromTimestamp(r.created_at)
    }));

    const totalExpenses = sumField(rb,'rakeback_amount') + sumField(tn,'prize_chips') +
                          sumField(bn,'chips_amount')    + sumField(ref,'chips_amount');
    const totalWd = (wd || []).reduce((s, r) => s + chipsToIls(r.chips_amount), 0);
    const totalGeneralExpenses = sumField(exp, 'amount_ils');

    const cp     = currentPeriod;
    // צילום מלא של שדות הזנת כספים לפני האיפוס (נשמר כ-funds_detail בשורת ההיסטוריה)
    const fundsDetail = {
      bit_maor: n(cp.bit_maor), bit_ido: n(cp.bit_ido), bit_ravit: n(cp.bit_ravit), bit_dorin: n(cp.bit_dorin),
      paybox_maor: n(cp.paybox_maor), paybox_ido: n(cp.paybox_ido),
      cashcash_maor: n(cp.cashcash_maor), cashcash_ido: n(cp.cashcash_ido),
      counter: n(cp.counter), badbeat: n(cp.badbeat), rake_app: n(cp.rake_app),
      bank_leumi: n(cp.bank_leumi),
      ...(extraSchemaReady() ? {
        bank_maor: n(cp.bank_maor), bank_ido: n(cp.bank_ido),
        pocket_maor: n(cp.pocket_maor), pocket_ravit: n(cp.pocket_ravit),
        pocket_ido: n(cp.pocket_ido), pocket_dorin: n(cp.pocket_dorin),
        bit_other_amount: n(cp.bit_other_amount),
        bit_other_name: cp.bit_other_name || '', bit_other_team: cp.bit_other_team || ''
      } : {})
    };
    // הרווח שנשמר בהיסטוריה = הרווח המוצג כרגע (מחושב לפי הסליידרים, או ערך ידני)
    const profitTotal = calcPeriodFigures(cp).profit;
    const profitHalf  = profitTotal / 2;

    // 2. Save full snapshot to history
    eventCloseAttemptId = eventCloseAttemptId || crypto.randomUUID();
    await sbRpc('event_expense_close_snapshot', { p_operation_id: eventCloseAttemptId, p_expenses: exp || [], p_history: {
      period_start:          periodStart || null,
      period_end:            today(),
      total_expenses_chips:  totalExpenses,
      total_withdrawals_ils: totalWd,
      total_general_expenses_ils: totalGeneralExpenses,
      profit_total:          profitTotal,
      profit_ido:            profitHalf,
      profit_maor:           profitHalf,
      entry_type:            'regular',
      closed_by:             getDisplayName(),
      notes:                 null,
      counter_snapshot:      n(cp.counter),
      badbeat_snapshot:      n(cp.badbeat),
      detail_rakeback:       detailRakeback,
      detail_tournaments:    detailTournaments,
      detail_bonuses:        detailBonuses,
      detail_referrals:      detailReferrals,
      detail_withdrawals:    detailWithdrawals,
      detail_expenses:       detailExpenses,
      // נשלח רק אם העמודה קיימת ב-DB (אחרת ה-RPC דוחה את הסגירה)
      ...(fundsDetailReady ? { funds_detail: fundsDetail } : {}),
      chips_per_shekel:      CHIPS_PER_SHEKEL,
      rake_app:              n(cp.rake_app),
      ...(extraSchemaReady() ? {
        liquid_extra_maor:     liquidExtraParts(cp).maorTotal,
        liquid_extra_ido:      liquidExtraParts(cp).idoTotal,
        liquid_extra_branch:   liquidExtraParts(cp).branchTotal
      } : {})
    }});

    // 3. Reset current_period — debts are intentionally kept
    const resetData = {
      bit_maor: 0, bit_ido: 0, bit_ravit: 0, bit_dorin: 0,
      paybox_maor: 0, paybox_ido: 0, cashcash_ido: 0, cashcash_maor: 0,
      counter: 0, rake_app: 0, badbeat: 0,
      // נזיל נוסף — מתאפס בסגירת תקופה כולל לאומי (אושר ע"י מאור 5.11.26)
      bank_leumi: 0,
      // רווח ידני מתאפס בסגירת תקופה (הרווח שמוצג באותו רגע נשמר בהיסטוריה)
      ...(manualProfitReady() ? { manual_profit: null } : {}),
      // תקופה חדשה — הסליידרים חוזרים לברירת המחדל 100% (עמודה ריקה = 100%)
      ...(sliderPersistReady() ? { bb_keep_percent: null, counter_keep_percent: null } : {}),
      ...(extraSchemaReady() ? {
        bank_maor: 0, bank_ido: 0,
        pocket_maor: 0, pocket_ravit: 0, pocket_ido: 0, pocket_dorin: 0,
        bit_other_amount: 0  // השם והשיוך של ביט אחר נשמרים בין תקופות
      } : {}),
      updated_at: now()
    };
    await dbPatch('current_period', '?id=eq.1', resetData);
    Object.assign(currentPeriod, resetData);
    // תקופה חדשה — הסליידרים חוזרים לברירת המחדל 100%
    remainCounterPct = 100;
    bbSliderPct = 100;

    // 4. Delete all blue table records for this period
    await Promise.all([
      dbDelete('blue_table_rakeback',   '?id=not.is.null'),
      dbDelete('blue_table_tournaments','?id=not.is.null'),
      dbDelete('blue_table_bonuses',    '?id=not.is.null'),
      dbDelete('blue_table_referrals',  '?id=not.is.null'),
      dbDelete('withdrawals',           '?id=not.is.null')
      // General expenses were archived/deleted atomically by the scoped snapshot RPC.
      // Records added after that snapshot are intentionally not deleted.
    ]);

    eventCloseAttemptId = null;
    showNotif('✅ התקופה נסגרה ונשמרה בהיסטוריה!');
    await loadDashboard();

    // 5. Send WhatsApp summary to the other partner
    try {
      const phones    = { ido: '972559877777', maor: PARTNER_PHONES.maor };
      const recipient = getCurrentUser() === 'ido' ? phones.maor : phones.ido;
      const waMsg     = encodeURIComponent(
        `סיכום תקופה 🎰 השולחן החברי\n` +
        `━━━━━━━━━━━━━━\n` +
        `📅 תאריך: ${today()}\n` +
        `💰 רווח כולל: ₪${fmt(profitTotal)}\n` +
        `👤 רווח לאחד: ₪${fmt(profitHalf)}\n` +
        `💸 סה"כ משיכות: ₪${fmt(totalWd)}\n` +
        `📊 סה"כ הוצאות: ${fmt(totalExpenses)} צ' (₪${fmt(chipsToIls(totalExpenses))})\n` +
        `🧾 הוצאות כלליות: ₪${fmt(totalGeneralExpenses)}\n` +
        (n(cp.rake_app) > 0 ? (() => {
          const rakeWa = n(cp.rake_app);
          const gapWa  = profitTotal - rakeWa;
          const pctWa  = (Math.abs(gapWa) / rakeWa * 100).toFixed(1);
          return `🎯 Total Rake (App): ₪${fmt(rakeWa)} | פער: ${gapWa >= 0 ? '+' : ''}₪${fmt(gapWa)} (${pctWa}%)\n`;
        })() : '') +
        `━━━━━━━━━━━━━━\n` +
        `נסגר ע"י: ${getDisplayName()}`
      );
      window.open(`https://wa.me/${recipient}?text=${waMsg}`, '_blank');
    } catch {}

  } catch (e) {
    showNotif('שגיאה בסגירת תקופה: ' + e.message, 'error');
  }
}

// ============================================================
// MOBILE — logout from bottom bar
// ============================================================
function toggleSidebar() {} // kept for safety, no longer used
function closeSidebar()  {} // kept for safety, no longer used

// ============================================================
// PAYBOX SUBTITLES — localStorage (editable labels per paybox)
// ============================================================
const PAYBOX_SUBTITLE_DEFAULTS = { maor: 'השולחן החברי', ido: 'השולחן החברי 2' };

function getPayboxSubtitle(who) {
  return localStorage.getItem('payboxSubtitle_' + who) || PAYBOX_SUBTITLE_DEFAULTS[who];
}

function savePayboxSubtitle(who, text) {
  const val = text.trim();
  if (val) localStorage.setItem('payboxSubtitle_' + who, val);
  else localStorage.removeItem('payboxSubtitle_' + who);
}

function initPayboxSubtitles() {
  ['maor', 'ido'].forEach(who => {
    const el = document.getElementById('paybox-' + who + '-subtitle');
    if (!el) return;
    el.textContent = getPayboxSubtitle(who);
    el.addEventListener('blur', () => savePayboxSubtitle(who, el.textContent));
    el.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); el.blur(); } });
  });
}

// ============================================================
// PAGE 7 — SETTLEMENT (התקזזות)
// ============================================================
function loadSettlementPage() {
  const cp = currentPeriod || {};

  // Populate team tiles
  const bitIdo     = n(cp.bit_ido);
  const bitDorin   = n(cp.bit_dorin);
  const bitMaor    = n(cp.bit_maor);
  const bitRavit   = n(cp.bit_ravit);
  const payboxMaor = n(cp.paybox_maor);
  const payboxIdo  = n(cp.paybox_ido);

  setText('st-bit-ido',   '₪' + fmt(bitIdo));
  setText('st-bit-dorin', '₪' + fmt(bitDorin));
  setText('st-bit-maor',  '₪' + fmt(bitMaor));
  setText('st-bit-ravit', '₪' + fmt(bitRavit));

  // PayBox rows — fixed per team, always included (like Bit)
  setText('st-paybox-ido-val',  '₪' + fmt(payboxIdo));
  setText('st-paybox-maor-val', '₪' + fmt(payboxMaor));

  setText('st-cashcash-ido',  '₪' + fmt(n(cp.cashcash_ido)));
  setText('st-cashcash-maor', '₪' + fmt(n(cp.cashcash_maor)));

  // Profit per partner — הרווח המוצג (חישוב לפי הסליידרים, או ערך ידני) חלקי 2
  const profitEach = calcPeriodFigures(cp).profit / 2;

  setText('st-profit-each', '₪' + fmt(profitEach));

  // Team totals — Bit + PayBox + CashCash per team (PayBox always included)
  const _x       = liquidExtraParts(cp);
  const teamIdo  = bitIdo  + bitDorin + payboxIdo  + n(cp.cashcash_ido)  + _x.idoTotal;
  const teamMaor = bitMaor + bitRavit + payboxMaor + n(cp.cashcash_maor) + _x.maorTotal;

  setText('st-total-ido',  '₪' + fmt(teamIdo));
  setText('st-total-maor', '₪' + fmt(teamMaor));

  // Available per team — Bit + PayBox + נזיל נוסף של אותו Team
  // (אושר ע"י מאור 5.11.26: הבנקים והכיסים נכללים בחישוב ההעברה; לאומי נשאר בסניף, מחוץ לחלוקה)
  const availIdo  = bitIdo + bitDorin + payboxIdo + _x.idoTotal;
  const availMaor = bitMaor + bitRavit + payboxMaor + _x.maorTotal;
  const bothCovered = availIdo >= profitEach && availMaor >= profitEach;

  // A transfer is proposed only to cover the short partner's shortfall, and
  // only when the giving partner keeps at least his own share afterwards
  // (total available >= 2 x share). Otherwise no transfer can make both
  // whole, so none is proposed.
  const totalAvail = availIdo + availMaor;
  const canCover   = totalAvail >= profitEach * 2;
  let transfer = 0;
  if (!bothCovered && canCover) {
    transfer = availMaor < profitEach ? profitEach - availMaor      // Ido covers Maor's shortfall
                                      : -(profitEach - availIdo);   // Maor covers Ido's shortfall
  }
  renderSettlementResult(transfer, profitEach, bothCovered, canCover, totalAvail);
}

function openSettlementTeam(team) {
  const cp = currentPeriod || {};
  const x  = liquidExtraParts(cp);
  const isMaor = team === 'maor';
  const rows = isMaor
    ? [['Bit מאור', n(cp.bit_maor), 0], ['Bit רוית', n(cp.bit_ravit), 0], ['PayBox מאור', n(cp.paybox_maor), 0], ['CashCash מאור', n(cp.cashcash_maor), 0], ...x.maor.map(r => [r[0], r[1], 1])]
    : [['Bit עידו', n(cp.bit_ido), 0], ['Bit דורין', n(cp.bit_dorin), 0], ['PayBox עידו', n(cp.paybox_ido), 0], ['CashCash עידו', n(cp.cashcash_ido), 0], ...x.ido.map(r => [r[0], r[1], 1])];
  const total = rows.reduce((s, r) => s + r[1], 0);
  setText('st-team-title', isMaor ? '👥 Team מאור — פירוט' : '👥 Team עידו — פירוט');
  document.getElementById('st-team-body').innerHTML =
    rows.map(r => `
      <div class="md-list-item dash-calc-row${r[1] === 0 ? ' is-zero' : ''}">
        <span class="md-list-content">
          <span class="md-list-title">${escHtml(r[0])}${r[2] ? ' <span class="st-new-tag">נזיל נוסף</span>' : ''}</span>
        </span>
        <span class="md-list-trailing"><span class="dash-calc-op">+</span>${dashMoney(r[1])}</span>
      </div>`).join('') +
    dashResult('סה"כ ' + (isMaor ? 'Team מאור' : 'Team עידו'), total);
  openSheet('st-team-overlay');
}

function renderSettlementResult(transfer, profitEach, bothCovered, canCover, totalAvail) {
  const label  = document.getElementById('st-result-label');
  const amount = document.getElementById('st-result-amount');
  const sub    = document.getElementById('st-result-sub');
  if (!label || !amount || !sub) return;

  const abs = Math.abs(transfer);

  let subHtml = '';
  if (bothCovered) {
    label.textContent  = 'אין צורך בהעברות';
    amount.textContent = '✓';
    amount.style.color = 'var(--positive)';
    subHtml            = `לכל שותף יש מספיק ביתרות שלו (ביט, פייבוקס ונזיל נוסף)<br>` +
                         `כל שותף מושך <strong>₪${fmt(profitEach)}</strong> מהיתרות שלו, והשאר נשאר בקופה`;
  } else if (!canCover) {
    label.textContent  = 'אין מספיק ביתרות הזמינות לשני החלקים';
    amount.textContent = '⚠️';
    amount.style.color = 'var(--warning)';
    subHtml            = `זמין (ביט, פייבוקס ונזיל נוסף): <strong>₪${fmt(totalAvail)}</strong> מתוך <strong>₪${fmt(profitEach * 2)}</strong> לשני השותפים<br>` +
                         `ההפרש נמצא ב-CashCash, בבנק לאומי ובחובות שלא נגבו — לא מוצעת העברה`;
  } else if (abs < 0.5) {
    label.textContent  = 'אין צורך בהעברות';
    amount.textContent = '✓';
    amount.style.color = 'var(--positive)';
    subHtml            = 'כל שותף ימשוך את יתרתו ישירות';
  } else if (transfer > 0) {
    label.textContent  = 'עידו מעביר למאור';
    amount.textContent = '₪' + fmt(abs);
    amount.style.color = 'var(--warning)';
    subHtml            = `עידו מעביר למאור <strong>₪${fmt(abs)}</strong> מתוך היתרות הזמינות<br>` +
                         `עידו ימשוך לעצמו <strong>₪${fmt(profitEach)}</strong> מהיתרות שלו`;
  } else {
    label.textContent  = 'מאור מעביר לעידו';
    amount.textContent = '₪' + fmt(abs);
    amount.style.color = 'var(--accent)';
    subHtml            = `מאור מעביר לעידו <strong>₪${fmt(abs)}</strong> מתוך היתרות הזמינות<br>` +
                         `מאור ימשוך לעצמו <strong>₪${fmt(profitEach)}</strong> מהיתרות שלו`;
  }

  sub.innerHTML = subHtml;
}

// ============================================================
// UTILITIES
// ============================================================
function n(v)   { return parseFloat(v) || 0; }

const ISRAEL_TZ = 'Asia/Jerusalem';

function israelOffsetString(date = new Date()) {
  const tz = new Intl.DateTimeFormat('en-US', {
    timeZone: ISRAEL_TZ,
    timeZoneName: 'longOffset'
  }).formatToParts(date).find(p => p.type === 'timeZoneName')?.value || 'GMT+2';
  if (tz === 'GMT') return '+00:00';
  const m = tz.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
  if (!m) return '+02:00';
  return `${m[1]}${String(m[2]).padStart(2, '0')}:${String(m[3] || '0').padStart(2, '0')}`;
}

function israelLocalISO(date = new Date()) {
  return date.toLocaleString('sv-SE', { timeZone: ISRAEL_TZ }).replace(' ', 'T') + israelOffsetString(date);
}

function israelDateStr(date = new Date()) {
  return date.toLocaleDateString('en-CA', { timeZone: ISRAEL_TZ });
}

function israelDateFromTimestamp(str) {
  if (!str) return '';
  return israelDateStr(new Date(str));
}

function now()  { return israelLocalISO(); }
function today(){ return israelDateStr(); }
function yesterday() {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return israelDateStr(d);
}

function fmt(num) {
  const v = parseFloat(num) || 0;
  return v.toLocaleString('he-IL', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
}

function fmtDate(str) {
  if (!str) return '—';
  const m = String(str).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return m[3] + '-' + m[2] + '-' + m[1];
  try {
    const parts = new Date(str).toLocaleDateString('en-GB', {
      day: '2-digit', month: '2-digit', year: 'numeric',
      timeZone: ISRAEL_TZ
    }).split('/');
    return parts.length === 3 ? parts[0] + '-' + parts[1] + '-' + parts[2] : str;
  } catch { return str; }
}

function fmtDateTime(str) {
  if (!str) return '—';
  try {
    const time = new Date(str).toLocaleTimeString('he-IL', {
      hour: '2-digit', minute: '2-digit',
      hour12: false, timeZone: ISRAEL_TZ
    });
    return fmtDate(str) + ' ' + time;
  } catch {
    return fmtDate(str);
  }
}

function setText(id, val) {
  const el = document.getElementById(id);
  if (el) el.textContent = val;
}

function setVal(id, val) {
  const el = document.getElementById(id);
  if (el) el.value = val;
}

function escHtml(s) {
  return String(s)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

function playerLabel(name, nickname) {
  if (!name && !nickname) return '—';
  const primary   = escHtml(nickname || name);
  const secondary = nickname ? `<span class="player-label-sub">${escHtml(name)}</span>` : '';
  return `<span class="player-label-main">${primary}</span>${secondary}`;
}

// ============================================================
// INIT
// ============================================================
function initMobileKeyboardFix() {
  const root = document.getElementById('management-section');
  const setInset = () => {
    const vv = window.visualViewport;
    const kb = vv ? Math.max(0, window.innerHeight - vv.height - vv.offsetTop) : 0;
    document.documentElement.style.setProperty('--keyboard-inset', kb + 'px');
  };
  window.visualViewport?.addEventListener('resize', setInset);
  window.visualViewport?.addEventListener('scroll', setInset);
  setInset();

  if (!root) return;
  root.addEventListener('focusin', (e) => {
    const t = e.target;
    if (!(t instanceof HTMLElement) || !t.matches('input, textarea, select')) return;
    const scrollHost = t.closest('.md-sheet, .fm-card, .page.active, .confirm-dialog') || t;
    requestAnimationFrame(() => {
      setTimeout(() => {
        t.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' });
        if (scrollHost !== t && scrollHost instanceof HTMLElement) {
          const top = t.getBoundingClientRect().top - scrollHost.getBoundingClientRect().top + scrollHost.scrollTop - 72;
          scrollHost.scrollTop = Math.max(0, top);
        }
      }, 320);
    });
  }, true);
}

document.addEventListener('DOMContentLoaded', () => {
  initAuth();
  initMobileKeyboardFix();

  const backBtn = document.getElementById('back-btn');
  if (backBtn) backBtn.addEventListener('click', goBack);
});
// ------------------------------------------------------------
// EXPORT HISTORY → EXCEL (.xlsx)
// ------------------------------------------------------------
function exportHistoryToExcel() {
  if (typeof XLSX === 'undefined') {
    showNotif('ספריית האקסל לא נטענה — נסה לרענן את הדף', 'error');
    return;
  }
  if (!historyData || !historyData.length) {
    showNotif('אין נתוני היסטוריה לייצוא', 'error');
    return;
  }

  const catLabel = { subscription: 'מנוי אפליקציה', event: 'אירוע', other: 'אחר' };

  // מיון עולה לפי תאריך סגירה
  const rows = [...historyData].sort((a, b) => new Date(a.period_end) - new Date(b.period_end));

  // --- גיליון 1: סיכום תקופות (כולל שדות שלא מוצגים בטבלה) ---
  const summary = rows.map(r => ({
    'תאריך פתיחה': r.period_start || '',
    'תאריך סגירה': r.period_end || '',
    'סוג רשומה': r.entry_type === 'manual_import' ? 'ייבוא ידני' : 'רגיל',
    "הוצאות טבלה (צ'יפים)": n(r.total_expenses_chips),
    'הוצאות טבלה (₪)': chipsToIls(r.total_expenses_chips, historyRatio(r)),
    'הוצאות כלליות (₪)': n(r.total_general_expenses_ils),
    'משיכות (₪)': n(r.total_withdrawals_ils),
    'רווח כללי (₪)': n(r.profit_total),
    'רווח לאחד (₪)': n(r.profit_total) / 2,
    'רווח עידו (₪)': n(r.profit_ido),
    'רווח מאור (₪)': n(r.profit_maor),
    "ספירת צ'יפים": n(r.counter_snapshot),
    'נסגר ע"י': r.closed_by || '',
    'הערות': r.notes || ''
  }));

  const wb = XLSX.utils.book_new();
  const wsSummary = XLSX.utils.json_to_sheet(summary);
  styleSheet(wsSummary, summary);
  XLSX.utils.book_append_sheet(wb, wsSummary, 'סיכום תקופות');

  // --- גיליונות פירוט: שיטוח הנתונים מכל התקופות (מתויג לפי תקופה) ---
  const rakeback = [], tournaments = [], bonuses = [], referrals = [], withdrawals = [], expenses = [];

  rows.forEach(r => {
    const pe = r.period_end || '';
    (r.detail_rakeback || []).forEach(d => rakeback.push({
      'תקופה': pe, 'שחקן': d.player, "גנייה (צ'יפים)": n(d.rakeback_chips),
      'החזר (₪)': n(d.rakeback_ils), 'תאריך': d.date || ''
    }));
    (r.detail_tournaments || []).forEach(d => tournaments.push({
      'תקופה': pe, 'שחקן': d.player, "פרס (צ'יפים)": n(d.prize_chips),
      'פרס (₪)': n(d.prize_ils), 'תאריך': d.date || ''
    }));
    (r.detail_bonuses || []).forEach(d => bonuses.push({
      'תקופה': pe, 'שחקן': d.player, "צ'יפים": n(d.chips),
      '₪': n(d.ils), 'הערה': d.note || '', 'תאריך': d.date || ''
    }));
    (r.detail_referrals || []).forEach(d => referrals.push({
      'תקופה': pe, 'מביא': d.referring, 'מובא': d.referred,
      "צ'יפים": n(d.chips), 'תאריך': d.date || ''
    }));
    (r.detail_withdrawals || []).forEach(d => withdrawals.push({
      'תקופה': pe, 'שחקן': d.player, 'סכום (₪)': n(d.amount_ils),
      'אמצעי': d.method || '', 'תאריך': d.date || ''
    }));
    (r.detail_expenses || []).forEach(d => expenses.push({
      'תקופה': pe, 'תיאור': d.description || '',
      'מהות': catLabel[d.category] || d.category || '',
      'פירוט אחר': d.other_description || '',
      'סכום (₪)': n(d.amount_ils), 'תאריך': d.date || ''
    }));
  });

  const addSheet = (data, name) => {
    if (!data.length) return; // דילוג על גיליונות ריקים
    const ws = XLSX.utils.json_to_sheet(data);
    styleSheet(ws, data);
    XLSX.utils.book_append_sheet(wb, ws, name);
  };
  addSheet(rakeback, 'החזרי גנייה');
  addSheet(tournaments, 'טורנירים');
  addSheet(bonuses, 'בונוסים');
  addSheet(referrals, 'חבר מביא חבר');
  addSheet(withdrawals, 'משיכות');
  addSheet(expenses, 'הוצאות');

  try {
    XLSX.writeFile(wb, `היסטוריה_השולחן_החברי_${today()}.xlsx`);
    showNotif('✅ קובץ האקסל הורד');
  } catch (e) {
    showNotif('שגיאה בייצוא: ' + e.message, 'error');
  }
}

// RTL + רוחב עמודות אוטומטי לגיליון מיוצא
function styleSheet(ws, data) {
  ws['!views'] = [{ RTL: true }];
  if (data && data.length) {
    const keys = Object.keys(data[0]);
    ws['!cols'] = keys.map(k => {
      let max = k.length;
      data.forEach(row => {
        const v = row[k] == null ? '' : String(row[k]);
        if (v.length > max) max = v.length;
      });
      return { wch: Math.min(Math.max(max + 2, 8), 40) };
    });
  }
}

// ============================================================
// ישיבות — shared tasks & talking points between the partners
// ============================================================
let mtKind  = 'tasks';
let mtItems = [];
let mtReady = true;
let mtSendId = null;

function mtEsc(s) {
  return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

async function loadMeetings() {
  try {
    mtItems = await dbGet('meeting_items', '?order=created_at.asc');
    mtReady = true;
  } catch (e) {
    mtItems = [];
    mtReady = false;
  }
  const warn = document.getElementById('mt-schema-warn');
  if (warn) warn.hidden = mtReady;
  const input = document.getElementById('mt-new-text');
  const btn = document.getElementById('mt-add-btn');
  if (input) input.disabled = !mtReady;
  if (btn) btn.disabled = !mtReady;
  mtRender();
}

function mtSwitch(kind) {
  mtKind = kind;
  document.getElementById('mt-tab-tasks')?.classList.toggle('active', kind === 'tasks');
  document.getElementById('mt-tab-topics')?.classList.toggle('active', kind === 'topics');
  mtRender();
}

function mtRender() {
  const list = document.getElementById('mt-list');
  if (!list) return;
  const kindKey = mtKind === 'tasks' ? 'task' : 'topic';
  const items = mtItems.filter(it => it.kind === kindKey);
  if (!items.length) {
    list.innerHTML = `<div class="md-list-empty">${mtReady ? 'אין פריטים עדיין' : ''}</div>`;
    return;
  }
  list.innerHTML = items.map(it => `
    <div class="mt-item${it.done ? ' done' : ''}" onclick="mtToggle('${it.id}')">
      <span class="mt-author ${it.author === 'ido' ? 'ido' : 'maor'}">${USER_DISPLAY[it.author] || ''}</span>
      <span class="mt-item-text">${mtEsc(it.body)}</span>
      ${kindKey === 'task' ? `<button type="button" class="mt-send" title="שלח בוואטסאפ" onclick="event.stopPropagation(); mtOpenSend('${it.id}')">➤</button>` : ''}
      ${it.done ? `<button type="button" class="mt-del" onclick="event.stopPropagation(); mtDelete('${it.id}')">מחק</button>` : ''}
    </div>`).join('');
}

async function mtAdd() {
  const input = document.getElementById('mt-new-text');
  const body = (input?.value || '').trim();
  if (!body || !mtReady) return;
  try {
    const row = await dbPost('meeting_items', { kind: mtKind === 'tasks' ? 'task' : 'topic', body, author: getCurrentUser() || '' });
    if (row && row[0]) mtItems.push(row[0]); else await loadMeetings();
    input.value = '';
    mtRender();
  } catch (e) {
    showNotif('שגיאה בהוספה: ' + e.message, 'error');
  }
}

async function mtToggle(id) {
  const it = mtItems.find(x => x.id === id);
  if (!it) return;
  it.done = !it.done;
  mtRender();
  try {
    await dbPatch('meeting_items', `?id=eq.${id}`, { done: it.done });
  } catch (e) {
    it.done = !it.done;
    mtRender();
    showNotif('שגיאה בעדכון: ' + e.message, 'error');
  }
}

async function mtDelete(id) {
  const keep = mtItems;
  mtItems = mtItems.filter(x => x.id !== id);
  mtRender();
  try {
    await dbDelete('meeting_items', `?id=eq.${id}`);
  } catch (e) {
    mtItems = keep;
    mtRender();
    showNotif('שגיאה במחיקה: ' + e.message, 'error');
  }
}

function mtOpenSend(id) {
  mtSendId = id;
  const it = mtItems.find(x => x.id === id);
  const el = document.getElementById('mt-popup-task');
  if (el) el.textContent = it ? it.body : '';
  document.getElementById('mt-send-overlay').hidden = false;
}

function mtCloseSend() {
  document.getElementById('mt-send-overlay').hidden = true;
  mtSendId = null;
}

function mtSendTo(who) {
  const it = mtItems.find(x => x.id === mtSendId);
  if (!it || !PARTNER_PHONES[who]) { mtCloseSend(); return; }
  const text = encodeURIComponent('משימה מהשולחן 🗒️\n' + it.body);
  window.open(`https://wa.me/${PARTNER_PHONES[who]}?text=${text}`, '_blank');
  mtCloseSend();
}

// ============================================================
// מנויים חודשיים — standing monthly expenses, auto-applied on app open
// ============================================================
const STANDING_FIRST_MONTH = '2026-11';
let seRows = null;

function currentMonthIL() {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit' }).formatToParts(new Date());
  return `${parts.find(p => p.type === 'year').value}-${parts.find(p => p.type === 'month').value}`;
}

function monthsSince(firstMonth) {
  let [y, m] = firstMonth.split('-').map(Number);
  const [cy, cm] = currentMonthIL().split('-').map(Number);
  const out = [];
  while (y < cy || (y === cy && m <= cm)) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    if (++m > 12) { m = 1; y++; }
  }
  return out;
}

async function applyStandingExpenses() {
  try {
    await sbRpc('apply_standing_expenses', { p_months: monthsSince(STANDING_FIRST_MONTH) });
  } catch (e) { /* standing table not created yet - stay silent */ }
}

async function loadStandingExpenses() {
  const wrap = document.getElementById('se-section');
  if (!wrap) return;
  try {
    seRows = await dbGet('standing_expenses', '?order=created_at.asc');
  } catch (e) {
    seRows = null;
    wrap.innerHTML = '';
    return;
  }
  if (!seRows.length) { wrap.innerHTML = ''; return; }
  wrap.innerHTML = `<div class="fm-cat-label" style="border:none;padding-bottom:0;margin-bottom:6px">📅 מנויים חודשיים</div>` +
    seRows.map(r => `
      <div class="se-item${r.active ? '' : ' stopped'}">
        <div class="se-info">
          <div class="se-name">${mtEsc(r.label)}</div>
          <div class="se-sub">₪${fmt(r.amount_ils)} · מתווסף אוטומטית בתחילת כל חודש</div>
        </div>
        <button type="button" class="se-stop" onclick="seToggle('${r.id}', ${r.active ? 'false' : 'true'})">${r.active ? 'הפסק' : 'הפעל מחדש'}</button>
      </div>`).join('');
}

async function seToggle(id, activate) {
  try {
    const body = { active: activate };
    if (activate) body.since_month = currentMonthIL(); // no retroactive charges for stopped months
    await dbPatch('standing_expenses', `?id=eq.${id}`, body);
    if (activate) await applyStandingExpenses();
    await loadStandingExpenses();
    await loadExpensesTable();
    refreshBTSummary();
    showNotif(activate ? '✅ המנוי הופעל מחדש' : '✅ המנוי הופסק - רישומים עתידיים ייעצרו');
  } catch (e) {
    showNotif('שגיאה בעדכון המנוי: ' + e.message, 'error');
  }
}

/* BadBeat slider note — tiny tappable "i" toggle */
function toggleDashBBNote(ev) {
  if (ev) ev.stopPropagation();
  const note = document.getElementById('dash-bb-slider-note');
  const btn = document.getElementById('dash-bb-note-btn');
  if (!note) return;
  note.hidden = !note.hidden;
  if (btn) btn.setAttribute('aria-expanded', note.hidden ? 'false' : 'true');
}

/* Card note — tiny tappable "i" toggle (stops the card's own tap action) */
function toggleStatNote(ev, id) {
  if (ev) { ev.stopPropagation(); ev.preventDefault(); }
  const el = document.getElementById(id);
  if (el) el.hidden = !el.hidden;
}
