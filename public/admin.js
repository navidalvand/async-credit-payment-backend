'use strict';
// Tiny same-origin admin client. Keep credentials in the password field, never browser storage.
const $ = id => document.getElementById(id);
// Account and transaction listings maintain separate pagination cursors.
let skip = 0;
let txSkip = 0;
let selected = '';
const take = 50;
const show = (id, data) => {
  $(id).textContent = JSON.stringify(data, null, 2);
};
// Build DOM nodes and use textContent so user-provided values cannot inject HTML.

function table(id, rows, keys, choose) {
  const t = document.createElement('table');
  const h = t.insertRow();
  for (const key of keys) {
    const th = document.createElement('th');
    th.textContent = key;
    h.append(th);
  }
  for (const row of rows) {
    const r = t.insertRow();
    for (const key of keys)
      r.insertCell().textContent = String(row[key] ?? '');
    if (choose) {
      const b = document.createElement('button');
      b.textContent = 'Select';
      b.onclick = () => {
        $('user').value = row.id;
        run(details);
      };
      r.insertCell().append(b);
    }
  }
  $(id).replaceChildren(t);
}
// All privileged requests carry the bearer token. Reuse an idempotency key for a retry.

async function api(path, method = 'GET', body, key) {
  const headers = { Authorization: `Bearer ${$('token').value}` };
  if (body)
    headers['Content-Type'] = 'application/json';
  if (key)
    headers['Idempotency-Key'] = key;
  const r = await fetch('/v1/admin' + path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });
  const data = await r.json();
  if (!r.ok)
    throw Error(`${r.status}: ${JSON.stringify(data.message)}`);
  return data;
}
// Centralize loading and error feedback without hiding API failures.

async function run(fn) {
  try {
    $('status').textContent = 'Loading…';
    await fn();
    $('status').textContent = 'Ready';
  } catch (e) {
    $('status').textContent = e.message;
  }
}
const bind = (id, fn) => {
  $(id).onclick = () => run(fn);
};

async function users() {
  const rows = await api(`/users?skip=${skip}&take=${take}`);
  table('users', rows, ['id', 'name', 'balance'], true);
  $('prev').disabled = skip === 0;
  $('next').disabled = rows.length < take;
}

async function transactions() {
  const rows = await api(`/users/${encodeURIComponent(selected)}/transactions?skip=${txSkip}&take=${take}`);
  table('transactions', rows, ['createdAt', 'type', 'amount', 'reference', 'paymentId']);
  $('txPrev').disabled = txSkip === 0;
  $('txNext').disabled = rows.length < take;
}
// Selecting a user resets transaction pagination and refreshes both balance and usage.

async function details() {
  selected = $('user').value.trim();
  txSkip = 0;
  const path = '/users/' + encodeURIComponent(selected);
  const [user, usage] = await Promise.all([api(path), api(path + '/usage')]);
  show('detailOutput', { user, usage: usage[0] });
  await transactions();
}
bind('connect', async () => {
  skip = 0;
  await users();
});
bind('prev', async () => {
  skip = Math.max(0, skip - take);
  await users();
});
bind('next', async () => {
  skip += take;
  await users();
});
bind('create', async () => {
  show('created', await api('/users', 'POST', { name: $('name').value }));
  skip = 0;
  await users();
});
bind('details', details);
bind('txPrev', async () => {
  txSkip = Math.max(0, txSkip - take);
  await transactions();
});
bind('txNext', async () => {
  txSkip += take;
  await transactions();
});
// Rotate the credit key only after a successful response; a failed network call can reuse it.
bind('credit', async () => {
  const id = $('user').value.trim();
  const credit = await api(
    `/users/${encodeURIComponent(id)}/credits`,
    'POST',
    {
      amount: Number($('amount').value),
      reference: $('reference').value,
    },
    $('key').value,
  );
  show('creditOutput', credit);
  $('key').value = crypto.randomUUID();
  await details();
});
// Reports use explicit UTC boundaries to match the server's period aggregation.
bind('report', async () => {
  const params = new URLSearchParams({
    period: $('period').value,
    from: $('from').value + 'T00:00:00Z',
    to: $('to').value + 'T00:00:00Z'
  });
  table('reportOutput', await api('/reports?' + params), ['period', 'credits', 'debits', 'transactions']);
});
$('logout').onclick = () => {
  location.reload();
};
$('key').value = crypto.randomUUID();
$('from').value = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
$('to').value = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
