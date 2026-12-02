/**
 * The Wuzie Sender popup, a card over WhatsApp Web (content.js frames this page): sign in, then the dashboard's own
 * pages in a frame - the New campaign wizard and the campaigns with their reports - so they are the dashboard's
 * exactly, Storage and all. The wizard's "Send with: WhatsApp Web" hands the campaign to dashboard.js (which also
 * runs in that frame), and content.js sends it from this tab.
 *
 * The frame signs in with this extension's session through the dashboard's #token= handoff (web/src/app/core/auth.ts).
 */

const $ = (id) => document.getElementById(id);

let token = null;

async function api(path, { method = 'GET' } = {}) {
    let res;
    try {
        res = await fetch(`${API_BASE}/api${path}`, { method, headers: { authorization: `Bearer ${token}` } });
    } catch {
        throw new Error('Could not reach Wuzie. Check your internet connection.');
    }
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
        await signOut(false);
        throw new Error('Your session ended. Sign in again.');
    }
    if (!res.ok) throw new Error(data.errors?.[0] ?? `Wuzie answered ${res.status}.`);
    return data;
}

function showSignedIn(signedIn) {
    $('login').hidden = signedIn;
    for (const id of ['tabs', 'avatar', 'footer', 'stage']) $(id).hidden = !signedIn;
    // The sign-in card carries the brand itself.
    document.querySelector('header .logo').hidden = !signedIn;
}

function setWho(name) {
    $('who').textContent = name ?? '';
    $('avatar').textContent = (name ?? '').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
}

// ------------------------------------------------------------------- frame --
/** Shows a dashboard page ("campaign", "campaigns", "campaigns/12") in the frame and marks its tab. */
function openPage(page) {
    const frame = $('app');
    frame.classList.remove('ready');
    frame.src = `${APP_BASE}/${page}#token=${encodeURIComponent(token)}`;
    markTab(page);
}
function markTab(page) {
    const section = page.replace(/^\//, '').split(/[/?#]/)[0];
    for (const tab of document.querySelectorAll('.tab[data-page]')) {
        tab.setAttribute('aria-selected', String(section === tab.dataset.page));
    }
}
// The dashboard says where it went (web/src/app/app.ts): after Send it opens the campaign's report.
window.addEventListener('message', (event) => {
    if (event.source === $('app').contentWindow && event.origin === APP_BASE && event.data?.type === 'wuzie:page') {
        markTab(String(event.data.path ?? ''));
    }
});
$('app').addEventListener('load', () => {
    sendTheme();
    $('app').classList.add('ready');
});

// ------------------------------------------------------------------- theme --
// Light or dark for this popup and the dashboard in its frame (web/src/app/app.ts listens for wuzie:theme).
// Until the theme button is used: Chrome's own light or dark, read by content.js (this frame's media query follows
// WhatsApp Web's theme instead).
let theme = new URLSearchParams(location.search).get('scheme')
    ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
/**
 * From the theme button it is the dashboard's wave (web/src/app/core/store.ts applyTheme): the new theme grows as a
 * circle from the button. With the dashboard framed, the wave runs in the frame, from this button: Chrome draws a
 * cross-origin frame live through this page's own transition, and a second wave here started a beat earlier than the
 * frame's, so the bars around it fade along instead. Signed out, this page waves itself. A load or reduced motion
 * switches at once.
 */
function applyTheme(next, wave = false) {
    theme = next;
    $('theme').setAttribute('aria-label', theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
    const root = document.documentElement;
    const set = () => { root.dataset.theme = theme; };
    if (!wave || !document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) {
        set();
        sendTheme();
        return;
    }
    const button = $('theme').getBoundingClientRect();
    const x = button.left + button.width / 2;
    const y = button.top + button.height / 2;
    if (!$('stage').hidden) {
        root.classList.add('fading');
        set();
        setTimeout(() => root.classList.remove('fading'), 700);
        const frame = $('app').getBoundingClientRect();
        sendTheme({ x: x - frame.left, y: y - frame.top });
        return;
    }
    const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
    document.startViewTransition(set).ready.then(() => root.animate(
        { clipPath: [`circle(0 at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
        { duration: 700, easing: 'cubic-bezier(0.16, 1, 0.3, 1)', pseudoElement: '::view-transition-new(root)' },
    ));
    sendTheme();
}
/** `from`: the button, in the frame's own coordinates, for the frame's wave (web/src/app/app.ts). */
const sendTheme = (from) => $('app').contentWindow?.postMessage({ type: 'wuzie:theme', mode: theme, ...from }, APP_BASE);
$('theme').addEventListener('click', () => {
    applyTheme(theme === 'dark' ? 'light' : 'dark', true);
    chrome.storage.local.set({ theme });
});
chrome.storage.local.get('theme').then((stored) => applyTheme(stored.theme ?? theme));
for (const tab of document.querySelectorAll('.tab[data-page]')) {
    tab.addEventListener('click', () => openPage(tab.dataset.page));
}
$('more').addEventListener('click', () => chrome.tabs.create({ url: `${APP_BASE}/home#token=${encodeURIComponent(token)}` }));
$('collapse').addEventListener('click', () => chrome.storage.local.set({ panelOpen: false }));

// ------------------------------------------------------------------ sign in --
function showLoginError(message) {
    $('login-error-text').textContent = message;
    $('login-error').hidden = !message;
}
$('eye').addEventListener('click', () => {
    const show = $('password').type === 'password';
    $('password').type = show ? 'text' : 'password';
    $('eye').setAttribute('aria-pressed', String(show));
    $('eye').setAttribute('aria-label', show ? 'Hide password' : 'Show password');
});
$('forgot').addEventListener('click', () => {
    const open = $('forgot-note').hidden;
    $('forgot-note').hidden = !open;
    $('forgot').setAttribute('aria-expanded', String(open));
});
$('login-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    showLoginError('');
    const button = $('go');
    button.disabled = true;
    button.firstElementChild.textContent = 'Signing in…';
    try {
        const res = await fetch(`${API_BASE}/api/auth/login`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ email: $('email').value, password: $('password').value }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.errors?.[0] ?? `Wuzie answered ${res.status}.`);
        if (!data.tenant) throw new Error('Sign in with a business account, not the platform admin.');
        token = data.token;
        await chrome.storage.local.set({ token, who: data.tenant.name });
        $('password').value = '';
        await route();
    } catch (err) {
        showLoginError(err.message);
    } finally {
        button.disabled = false;
        button.firstElementChild.textContent = 'Sign in';
    }
});

async function signOut(tellServer = true) {
    if (tellServer && token) await api('/auth/logout', { method: 'POST' }).catch(() => {});
    token = null;
    await chrome.storage.local.remove(['token', 'who']);
    setWho('');
    $('app').removeAttribute('src');
    showSignedIn(false);
}
$('logout').addEventListener('click', () => signOut());

function showQuota({ left }) {
    $('quota').hidden = left === null || left === undefined;
    $('quota').classList.toggle('out', left === 0);
    $('quota').textContent = left === 0 ? 'No messages left' : `${left} messages left`;
}

// Signed in from the dashboard ("New campaign") while this panel was open.
chrome.storage.onChanged.addListener((changes) => {
    if (changes.token?.newValue && changes.token.newValue !== token) route();
});

// -------------------------------------------------------------------- start --
async function route() {
    const stored = await chrome.storage.local.get(['token', 'who', 'job']);
    token = stored.token ?? null;
    if (!token) return showSignedIn(false);
    setWho(stored.who);
    showSignedIn(true);
    // A campaign sending from this tab: open its report, which shows the progress live.
    const job = stored.job;
    const sending = job?.campaignId != null && ['running', 'paused'].includes(job.state);
    openPage(sending ? `campaigns/${job.campaignId}` : 'campaign');
    // Checks the session (api() signs out on 401) and fills the name for a sign-in handed over by the dashboard.
    api('/auth/me').then((me) => {
        if (!me.tenant) return;
        setWho(me.tenant.name);
        chrome.storage.local.set({ who: me.tenant.name });
    }).catch(() => {});
    api('/campaign/extension/quota').then(showQuota).catch(() => {});
}

$('version').textContent = `v${chrome.runtime.getManifest().version}`;
$('login-ver').textContent = `Wuzie Sender v${chrome.runtime.getManifest().version}`;
route();
