const $ = (id) => document.getElementById(id);
const NAMES = { instagram: 'Instagram', facebook: 'Facebook', tiktok: 'TikTok' };
let brands = [];

async function api(path, body) {
  const response = await fetch(path, body && {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status });
  return result;
}

const currentBrand = () => brands.find((b) => b.id === $('brand').value);

// Times are already in the brand's timezone, so they are shown as written, never converted.
const showTime = (local) =>
  new Date(`${local.slice(0, 16)}Z`).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });

function showConnect() {
  $('app').hidden = $('disconnect').hidden = true;
  $('connect').hidden = false;
}

function problem(text) {
  $('problem').textContent = text;
  $('problem').hidden = !text;
}

function message(text, kind = '') {
  $('message').textContent = text;
  $('message').className = kind;
}

function showBrand() {
  const { accounts, timezone } = currentBrand();
  $('networks').replaceChildren(...Object.keys(NAMES).map((network) => {
    const label = document.createElement('label');
    const box = Object.assign(document.createElement('input'), {
      type: 'checkbox', name: 'network', value: network,
      checked: network in accounts, disabled: !(network in accounts),
    });
    label.append(box, ` ${NAMES[network]}${network in accounts ? '' : ' (not connected in Metricool)'}`);
    return label;
  }));
  $('zone').textContent = `Time zone: ${timezone.replaceAll('_', ' ')}`;
  return loadUpcoming();
}

async function loadUpcoming() {
  const list = $('upcoming');
  const note = (text) => {
    const item = document.createElement('li');
    item.textContent = text;
    list.replaceChildren(item);
  };
  const brand = currentBrand().id;
  note('Loading…');
  try {
    const posts = await api(`/api/posts?brand=${encodeURIComponent(brand)}`);
    if (brand !== $('brand').value) return;
    if (!posts.length) return note('Nothing scheduled in the next 60 days.');
    list.replaceChildren(...posts.map((post) => {
      const item = document.createElement('li');
      const time = document.createElement('strong');
      time.textContent = showTime(post.when) + (post.draft ? ' (draft)' : '');
      const networks = document.createElement('span');
      networks.className = 'hint';
      networks.textContent = post.networks.map((n) => NAMES[n] ?? n).join(', ');
      const text = document.createElement('p');
      text.textContent = post.text || 'No caption';
      item.append(time, networks, text);
      return item;
    }));
  } catch (error) {
    note(error.message);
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
    message(`Scheduled for ${showTime(when.dateTime)}.`, 'success');
    await loadUpcoming();
  } catch (error) {
    message(error.message, 'error');
  } finally {
    $('submit').disabled = false;
  }
});

$('text').addEventListener('input', () => { $('count').textContent = $('text').value.trim().length; });
$('brand').addEventListener('change', showBrand);
$('disconnect').addEventListener('click', async () => {
  await api('/api/disconnect', {});
  showConnect();
});

if (new URLSearchParams(location.search).get('signin') === 'failed') {
  problem('Metricool was not connected. Try again.');
  history.replaceState(null, '', '/');
}

try {
  brands = await api('/api/brands');
  if (brands.length) {
    $('brand').replaceChildren(...brands.map((b) => new Option(b.name, b.id)));
    $('brand-row').hidden = brands.length === 1;
    $('app').hidden = $('disconnect').hidden = false;
    showBrand();
  } else {
    problem('Your Metricool account has no brands yet. Add one in Metricool, then reload this page.');
  }
} catch (error) {
  if (error.status === 401) showConnect();
  else problem(error.message);
} finally {
  $('loading').hidden = true;
}
