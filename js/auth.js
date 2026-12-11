/**
 * Accounts + paid access gate.
 *
 * - Session token lives in localStorage, sent as `Authorization: Bearer`.
 * - Passwords are hashed server-side (PBKDF2); this file never stores them.
 * - The Chart tab stays free. Scalp + Trade needs a signed-in account with
 *   active paid access (or an admin).
 * - Payment today: PayPal, then an access code is redeemed here. No card data
 *   ever touches this app.
 */

const SESSION_KEY = 'kalshi_session_v1';
const PRICE_LABEL = '$20 / 12 months';

const state = {
  ready: false,
  signedIn: false,
  user: null,
  network: null,
  pendingTab: null,
};

let els = {};
let onAccessChange = () => {};

function $(id) {
  return document.getElementById(id);
}

function token() {
  try {
    return localStorage.getItem(SESSION_KEY) || '';
  } catch (_) {
    return '';
  }
}

function setToken(t) {
  try {
    if (t) localStorage.setItem(SESSION_KEY, t);
    else localStorage.removeItem(SESSION_KEY);
  } catch (_) {
    /* private mode: session lasts until reload */
  }
}

async function api(path, opts = {}) {
  const headers = { Accept: 'application/json', ...(opts.headers || {}) };
  if (opts.body) headers['Content-Type'] = 'application/json';
  const t = token();
  if (t) headers.Authorization = `Bearer ${t}`;
  const res = await fetch(`/api/auth${path}`, {
    method: opts.method || (opts.body ? 'POST' : 'GET'),
    headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch (_) {
    data = { ok: false, error: `HTTP ${res.status}` };
  }
  if (!res.ok && data && !data.error) data.error = `HTTP ${res.status}`;
  return { status: res.status, data };
}

export function hasAccess() {
  if (!state.signedIn || !state.user) return false;
  if (state.user.isAdmin) return true;
  return (state.user.paidUntil || 0) > Date.now();
}

export function currentUser() {
  return state.user;
}

export function onAccess(cb) {
  onAccessChange = typeof cb === 'function' ? cb : () => {};
}

function fmtDate(ms) {
  if (!ms) return '—';
  try {
    return new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  } catch (_) {
    return '—';
  }
}

function message(text, kind = 'info') {
  if (!els.msg) return;
  els.msg.textContent = text || '';
  els.msg.className = `auth-msg ${kind}`;
  els.msg.classList.toggle('hidden', !text);
}

function showTab(which) {
  const login = which === 'login';
  els.loginForm.classList.toggle('hidden', !login);
  els.registerForm.classList.toggle('hidden', login);
  els.authTabs.classList.toggle('hidden', false);
  els.accountPanel.classList.add('hidden');
  document.querySelectorAll('.auth-tab').forEach((b) => {
    b.classList.toggle('active', b.dataset.authTab === which);
  });
  message('');
}

function showAccount() {
  els.loginForm.classList.add('hidden');
  els.registerForm.classList.add('hidden');
  els.authTabs.classList.add('hidden');
  els.accountPanel.classList.remove('hidden');
  message('');
  renderAccount();
}

function renderAccount() {
  if (!els.accountPanel) return;
  if (!state.signedIn || !state.user) {
    showTab('login');
    return;
  }
  const u = state.user;
  const paid = hasAccess();
  els.who.textContent = u.isAdmin && u.username !== 'admin' ? `${u.username} · admin` : u.username;
  els.whoEmail.textContent = u.email || '';

  if (u.isAdmin) {
    els.status.textContent = 'Admin — full access';
    els.status.className = 'acct-status good';
  } else if (paid) {
    els.status.textContent = `Paid access · through ${fmtDate(u.paidUntil)}`;
    els.status.className = 'acct-status good';
  } else {
    els.status.textContent = 'No paid access yet';
    els.status.className = 'acct-status bad';
  }

  els.payBox.classList.toggle('hidden', paid);
  els.adminBox.classList.toggle('hidden', !u.isAdmin);
  els.network.textContent = state.network
    ? `Devices on this network: ${state.network.accountsOnNetwork} of ${state.network.limit}`
    : '';
}

function open(reason) {
  if (!els.modal) return;
  els.modal.classList.remove('hidden');
  document.body.classList.add('auth-open');
  if (reason) message(reason, 'warn');
  if (state.signedIn) showAccount();
  else showTab('login');
  setTimeout(() => {
    const focus = state.signedIn ? els.redeemCode : els.loginUser;
    if (focus) focus.focus();
  }, 40);
}

function close() {
  if (!els.modal) return;
  els.modal.classList.add('hidden');
  document.body.classList.remove('auth-open');
}

function updateLockUi() {
  const btn = document.querySelector('.tab-btn[data-tab="scalp"]');
  if (!btn) return;
  btn.classList.toggle('locked', !hasAccess());
  const badge = btn.querySelector('.lock-badge');
  if (!hasAccess() && !badge) {
    const s = document.createElement('span');
    s.className = 'lock-badge';
    s.textContent = '🔒';
    btn.appendChild(s);
  } else if (hasAccess() && badge) {
    badge.remove();
  }
  document.querySelectorAll('.account-btn').forEach((btn) => {
    btn.classList.toggle('signed-in', state.signedIn);
    btn.title = state.signedIn ? `Signed in as ${state.user.username}` : 'Sign in';
    if (btn.id === 'account-btn-scalp') btn.textContent = state.signedIn ? state.user.username : 'Sign in';
  });
  onAccessChange(hasAccess(), state.user);
}

async function refresh() {
  const { data } = await api('/me');
  if (data && data.ok && data.signedIn) {
    state.signedIn = true;
    state.user = data.user;
    state.network = data.network || null;
  } else {
    state.signedIn = false;
    state.user = null;
    state.network = null;
    if (data && data.signedIn === false) setToken('');
  }
  state.ready = true;
  updateLockUi();
  if (!state.signedIn) {
    const active = document.querySelector('.tab-btn.active');
    if (active && active.dataset.tab === 'scalp') {
      const chartBtn = document.querySelector('.tab-btn[data-tab="chart"]');
      if (chartBtn) chartBtn.click();
      open('Your session ended. Sign in again to use Scalp + Trade.');
    }
  }
  if (!els.modal || els.modal.classList.contains('hidden')) return;
  if (state.signedIn) showAccount();
  else showTab('login');
}

async function submitLogin(e) {
  e.preventDefault();
  const username = els.loginUser.value.trim();
  const password = els.loginPass.value;
  if (!username || !password) return;
  els.loginBtn.disabled = true;
  els.loginBtn.textContent = 'Signing in…';
  const { data } = await api('/login', { body: { username, password } });
  els.loginBtn.disabled = false;
  els.loginBtn.textContent = 'Sign in';
  if (!data || !data.ok) {
    message((data && data.error) || 'Sign in failed.', 'bad');
    return;
  }
  setToken(data.session.token);
  state.signedIn = true;
  state.user = data.user;
  els.loginPass.value = '';
  await refresh();
  if (hasAccess()) {
    message('Signed in. Scalp + Trade unlocked.', 'good');
    const target = state.pendingTab;
    state.pendingTab = null;
    setTimeout(() => {
      close();
      if (target) target.click();
    }, 500);
  } else {
    showAccount();
    message('Signed in — an access code is needed to unlock Scalp + Trade.', 'warn');
  }
}

async function submitRegister(e) {
  e.preventDefault();
  const username = els.regUser.value.trim();
  const email = els.regEmail.value.trim();
  const password = els.regPass.value;
  if (!username || !email || password.length < 8) {
    message('Username, email, and a password of 8+ characters are required.', 'bad');
    return;
  }
  els.regBtn.disabled = true;
  els.regBtn.textContent = 'Creating…';
  const { data } = await api('/register', { body: { username, password, email } });
  els.regBtn.disabled = false;
  els.regBtn.textContent = 'Create account';
  if (!data || !data.ok) {
    message((data && data.error) || 'Registration failed.', 'bad');
    return;
  }
  setToken(data.session.token);
  state.signedIn = true;
  state.user = data.user;
  els.regPass.value = '';
  await refresh();
  showAccount();
  message('Account created. Redeem an access code to unlock Scalp + Trade.', 'good');
}

async function submitRedeem() {
  const code = els.redeemCode.value.trim();
  if (!code) return;
  els.redeemBtn.disabled = true;
  els.redeemBtn.textContent = 'Checking…';
  const { data } = await api('/redeem', { body: { code } });
  els.redeemBtn.disabled = false;
  els.redeemBtn.textContent = 'Redeem';
  if (!data || !data.ok) {
    message((data && data.error) || 'Code failed.', 'bad');
    return;
  }
  els.redeemCode.value = '';
  state.user = data.user;
  await refresh();
  showAccount();
  message(`Access extended by ${data.days} days.`, 'good');
  const target = state.pendingTab;
  state.pendingTab = null;
  if (target && hasAccess()) {
    setTimeout(() => {
      close();
      target.click();
    }, 600);
  }
}

async function submitPassword() {
  const current = els.pwCurrent.value;
  const next = els.pwNext.value;
  if (!current || next.length < 8) {
    message('Enter your current password and a new one of 8+ characters.', 'bad');
    return;
  }
  const { data } = await api('/password', { body: { current, next } });
  if (!data || !data.ok) {
    message((data && data.error) || 'Password change failed.', 'bad');
    return;
  }
  els.pwCurrent.value = '';
  els.pwNext.value = '';
  message('Password updated.', 'good');
}

async function sendTicket() {
  const messageText = els.ticketMsg.value.trim();
  if (messageText.length < 5) {
    message('Describe the problem in a few words first.', 'bad');
    return;
  }
  els.ticketBtn.disabled = true;
  els.ticketBtn.textContent = 'Sending…';
  const { data } = await api('/support', {
    body: {
      message: messageText,
      email: state.user && state.user.email,
      username: state.user && state.user.username,
    },
  });
  els.ticketBtn.disabled = false;
  els.ticketBtn.textContent = 'Send ticket';
  if (!data || !data.ok) {
    message((data && data.error) || 'Ticket failed.', 'bad');
    return;
  }
  els.ticketMsg.value = '';
  els.ticketOut.classList.remove('hidden');
  els.ticketOut.innerHTML = '';
  const line = document.createElement('div');
  line.textContent = `Ticket ${data.ticket} created.`;
  const link = document.createElement('a');
  link.href = data.mailto;
  link.textContent = 'Email a copy';
  link.className = 'support-link';
  els.ticketOut.appendChild(line);
  els.ticketOut.appendChild(link);
  message('Ticket saved. Email support if it is urgent.', 'good');
}

async function makeCode() {
  els.codeBtn.disabled = true;
  const { data } = await api('/code', { body: { days: 365, note: 'admin generated' } });
  els.codeBtn.disabled = false;
  if (!data || !data.ok) {
    message((data && data.error) || 'Could not create a code.', 'bad');
    return;
  }
  els.codeOut.textContent = data.code;
  els.codeOut.classList.remove('hidden');
  message('Give the code to the buyer. It works once and expires in 30 days.', 'good');
}

async function doLogout() {
  await api('/logout', { method: 'POST' });
  setToken('');
  state.signedIn = false;
  state.user = null;
  state.network = null;
  await refresh();
  showTab('login');
  message('Signed out.', 'info');
}

function wire() {
  els = {
    modal: $('auth-modal'),
    close: $('auth-close'),
    authTabs: $('auth-tabs'),
    loginForm: $('auth-login-form'),
    registerForm: $('auth-register-form'),
    accountPanel: $('auth-account'),
    msg: $('auth-msg'),
    loginUser: $('login-user'),
    loginPass: $('login-pass'),
    loginBtn: $('login-btn'),
    regUser: $('reg-user'),
    regEmail: $('reg-email'),
    regPass: $('reg-pass'),
    regBtn: $('reg-btn'),
    who: $('acct-who'),
    whoEmail: $('acct-email'),
    status: $('acct-status'),
    network: $('acct-network'),
    payBox: $('acct-pay'),
    adminBox: $('acct-admin'),
    redeemCode: $('redeem-code'),
    redeemBtn: $('redeem-btn'),
    pwCurrent: $('pw-current'),
    pwNext: $('pw-next'),
    pwBtn: $('pw-btn'),
    logoutBtn: $('logout-btn'),
    codeBtn: $('code-btn'),
    codeOut: $('code-out'),
    ticketMsg: $('ticket-msg'),
    ticketBtn: $('ticket-btn'),
    ticketOut: $('ticket-out'),
  };
  if (!els.modal) return;

  els.close.addEventListener('click', close);
  els.modal.addEventListener('click', (e) => {
    if (e.target === els.modal) close();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !els.modal.classList.contains('hidden')) close();
  });

  document.querySelectorAll('.auth-tab').forEach((b) => {
    b.addEventListener('click', () => showTab(b.dataset.authTab));
  });

  els.loginForm.addEventListener('submit', submitLogin);
  els.registerForm.addEventListener('submit', submitRegister);
  els.redeemBtn.addEventListener('click', submitRedeem);
  els.redeemCode.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitRedeem();
    }
  });
  els.pwBtn.addEventListener('click', submitPassword);
  els.logoutBtn.addEventListener('click', doLogout);
  els.codeBtn.addEventListener('click', makeCode);
  if (els.ticketBtn) els.ticketBtn.addEventListener('click', sendTicket);

  document.querySelectorAll('.account-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      open();
      if (state.signedIn) showAccount();
      else showTab('login');
    });
  });

  const supportLinks = document.querySelectorAll('[data-open-support]');
  supportLinks.forEach((el) => {
    el.addEventListener('click', (e) => {
      e.preventDefault();
      const subject = encodeURIComponent('Kalshi Scalp Overlay Support');
      const user = state.user ? `${state.user.username} / ${state.user.email || 'no email'}` : 'not signed in';
      const bodyTxt = encodeURIComponent(`\n\n---\nAccount: ${user}\nPage: ${location.href}`);
      window.location.href = `mailto:robbab4851@gmail.com?subject=${subject}&body=${bodyTxt}`;
    });
  });

  // Gate the Scalp + Trade tab.
  document.addEventListener(
    'click',
    (e) => {
      const btn = e.target.closest && e.target.closest('.tab-btn[data-tab="scalp"]');
      if (!btn) return;
      if (hasAccess()) return;
      e.preventDefault();
      e.stopPropagation();
      state.pendingTab = btn;
      open(state.signedIn ? 'Scalp + Trade needs active access. Redeem a code below.' : 'Sign in to unlock Scalp + Trade.');
    },
    true,
  );
}

export async function initAuth() {
  wire();
  updateLockUi();
  await refresh();
  // Keep paid status honest across long sessions.
  setInterval(refresh, 5 * 60 * 1000);
  return { hasAccess, user: () => state.user };
}

export const auth = {
  init: initAuth,
  hasAccess,
  user: currentUser,
  onAccess,
  open,
  refresh,
  price: PRICE_LABEL,
};
