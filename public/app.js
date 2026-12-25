const $ = (id) => document.getElementById(id);
const NAMES = { instagram: 'Instagram', facebook: 'Facebook', tiktok: 'TikTok' };
const STATUS = {
  waiting: 'scheduled', sending: 'going out now', posted: 'posted', inbox: 'sent to your TikTok inbox', failed: 'failed', missed: 'missed',
};
const REFRESH_MS = 20_000;
let brands = [];

async function api(path, body) {
  const response = await fetch(path, body && {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

function element(tag, properties = {}, ...children) {
  const node = Object.assign(document.createElement(tag), properties);
  node.append(...children);
  return node;
}

const currentBrand = () => brands.find((b) => b.id === $('brand').value);

// Times are already in the account's timezone, so they are shown as written, never converted.
const showTime = (local) =>
  new Date(`${local.slice(0, 16)}Z`).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });

function problem(text) {
  $('problem').textContent = text ?? '';
  $('problem').hidden = !text;
}

function message(text, kind = '') {
  $('message').textContent = text;
  $('message').className = kind;
}

/** A button that sends one request, then reloads what is on screen. */
function actionButton(label, path, body, after) {
  const button = element('button', { type: 'button', className: 'quiet', textContent: label });
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      await api(path, body);
      problem();
    } catch (error) {
      problem(error.message);
    }
    await after();
  });
  return button;
}

function showBrand() {
  const { accounts, timezone, direct } = currentBrand();
  $('networks').replaceChildren(...Object.keys(NAMES).map((network) => {
    const connected = network in accounts;
    const box = element('input', {
      type: 'checkbox', name: 'network', value: network, checked: connected, disabled: !connected,
    });
    return element('label', {}, box, ` ${NAMES[network]}${connected ? '' : ' (not connected)'}`);
  }));
  $('zone').textContent = `Time zone: ${timezone.replaceAll('_', ' ')}`;
  $('direct-note').hidden = !direct;
  $('metricool-note').hidden = Boolean(direct);
  return loadUpcoming();
}

function upcomingItem(post) {
  const networks = post.networks.map(({ network, status }) => (NAMES[network] ?? network) + (status ? `: ${STATUS[status]}` : ''));
  const item = element('li', {},
    element('strong', { textContent: showTime(post.when) + (post.draft ? ' (draft)' : '') }),
    element('span', { className: 'hint', textContent: networks.join(', ') }),
    element('p', { textContent: post.text || 'No caption' }));
  for (const { network, status, note } of post.networks) {
    if (note) item.append(element('p', { className: status === 'inbox' ? 'hint' : 'error', textContent: `${NAMES[network]}: ${note}` }));
  }
  if (post.canCancel) item.append(actionButton('Cancel this post', '/api/cancel', { id: post.id }, loadUpcoming));
  return item;
}

async function loadUpcoming({ quiet = false } = {}) {
  const list = $('upcoming');
  const note = (text) => list.replaceChildren(element('li', { textContent: text }));
  const brand = currentBrand().id;
  if (!quiet) note('Loading…');
  try {
    const posts = await api(`/api/posts?brand=${encodeURIComponent(brand)}`);
    if (brand !== $('brand').value) return;
    if (posts.length) list.replaceChildren(...posts.map(upcomingItem));
    else note('Nothing scheduled.');
  } catch (error) {
    note(error.message);
  }
}

function showServices(services) {
  $('services').replaceChildren(...services.map(({ id, name, configured, connected }) => {
    const item = element('li', {}, element('strong', { textContent: name }));
    if (connected) {
      item.append(element('span', { className: 'hint', textContent: 'Connected' }),
        actionButton('Disconnect', '/api/disconnect', { service: id }, load));
    } else if (configured) {
      item.append(element('p', {}, element('a', { className: 'button', href: `/connect/${id}`, textContent: 'Connect' })));
    } else {
      item.append(element('span', { className: 'hint', textContent: 'Needs setup first. See “Post without Metricool” in the README.' }));
    }
    return item;
  }));
  $('connections').hidden = false;
}

async function load() {
  try {
    const state = await api('/api/state');
    const selected = $('brand').value;
    brands = state.brands;
    showServices(state.services);
    if (state.problem) problem(state.problem);
    $('app').hidden = !brands.length;
    if (brands.length) {
      $('brand').replaceChildren(...brands.map((b) => new Option(b.name, b.id)));
      if (brands.some((b) => b.id === selected)) $('brand').value = selected;
      $('brand-row').hidden = brands.length === 1;
      await showBrand();
    }
  } catch (error) {
    problem(error.message);
  } finally {
    $('loading').hidden = true;
  }
}

$('form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const checked = (name) => [...document.querySelectorAll(`input[name=${name}]:checked`)].map((i) => i.value);
  $('submit').disabled = true;
  message('Scheduling…');
  try {
    const { when } = await api('/api/posts', {
      brand: $('brand').value, text: $('text').value, when: $('when').value,
      networks: checked('network'), format: checked('format')[0], media: $('media').value.split('\n'),
      madeWithAi: $('ai').checked,
    });
    $('text').value = $('media').value = '';
    $('ai').checked = false;
    $('count').textContent = '0';
    message(`Scheduled for ${showTime(when)}.`, 'success');
    await loadUpcoming();
  } catch (error) {
    message(error.message, 'error');
  } finally {
    $('submit').disabled = false;
  }
});

$('text').addEventListener('input', () => { $('count').textContent = $('text').value.trim().length; });
$('brand').addEventListener('change', showBrand);

// Direct posts change state while the page is open.
setInterval(() => {
  if (!document.hidden && currentBrand()?.direct) loadUpcoming({ quiet: true });
}, REFRESH_MS);

const signInProblem = new URLSearchParams(location.search).get('problem');
if (signInProblem) {
  problem(signInProblem);
  history.replaceState(null, '', '/');
}
load();
