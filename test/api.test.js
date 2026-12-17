// End-to-end API checks against a throwaway SQLite database.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vertex-test-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.UPLOAD_PATH = path.join(tmp, 'uploads');
process.env.LOG_LEVEL = 'error';
process.env.NODE_ENV = 'test'; // disables rate limits
for (const script of ['init-db', 'migrate']) {
  execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', `${script}.js`)], { env: process.env });
}

const app = require('../server');
const { io: connect } = require('socket.io-client');

let base;
const api = async (method, url, { token, json, form } = {}) => {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  if (json) headers['Content-Type'] = 'application/json';
  const res = await fetch(base + url, { method, headers, body: json ? JSON.stringify(json) : form });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const signup = (username, accountType) => api('POST', '/api/auth/signup', {
  json: { username, email: `${username}@test.dev`, password: 'secret123', accountType }
});

let seller, client, productId;

before(async () => {
  await new Promise((r) => app.server.listen(0, r));
  base = `http://127.0.0.1:${app.server.address().port}`;
  seller = (await signup('seller_one', 'seller')).body;
  client = (await signup('client_one', 'client')).body;
});
after(() => app.server.close());

test('health reports a connected database', async () => {
  const { status, body } = await api('GET', '/health');
  assert.strictEqual(status, 200);
  assert.strictEqual(body.database, 'connected');
});

test('signup returns a token and rejects duplicates and bad input', async () => {
  assert.ok(seller.token && client.token);
  assert.strictEqual((await signup('seller_one', 'seller')).status, 400);
  assert.strictEqual((await signup('x', 'admin')).status, 400);
});

test('login accepts the right password only', async () => {
  const ok = await api('POST', '/api/auth/login', { json: { email: 'client_one@test.dev', password: 'secret123' } });
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(ok.body.user.username, 'client_one');
  const bad = await api('POST', '/api/auth/login', { json: { email: 'client_one@test.dev', password: 'wrong' } });
  assert.strictEqual(bad.status, 401);
});

test('public profile lookup works', async () => {
  const { status, body } = await api('GET', `/api/auth/profile/${seller.user.id}`);
  assert.strictEqual(status, 200);
  assert.strictEqual(body.username, 'seller_one');
});

test('/me restores the session and a bio-only edit keeps the picture', async () => {
  const me = await api('GET', '/api/auth/me', { token: client.token });
  assert.strictEqual(me.status, 200);
  assert.strictEqual(me.body.username, 'client_one');
  assert.strictEqual(me.body.password, undefined);
  assert.strictEqual((await api('GET', '/api/auth/me')).status, 401);

  const pic = 'https://example.com/me.png';
  await api('PUT', '/api/auth/profile', { token: client.token, json: { bio: 'first', profilePic: pic } });
  await api('PUT', '/api/auth/profile', { token: client.token, json: { bio: 'second' } });
  const after = await api('GET', '/api/auth/me', { token: client.token });
  assert.strictEqual(after.body.bio, 'second');
  assert.strictEqual(after.body.profilePic, pic);
});

test('the web client and its three.js files are served', async () => {
  for (const path of ['/', '/app.js', '/vendor/three/build/three.min.js', '/vendor/three/examples/js/loaders/GLTFLoader.js', '/socket.io/socket.io.js']) {
    assert.strictEqual((await fetch(base + path)).status, 200, path);
  }
});

test('requests from an unlisted origin succeed without CORS headers', async () => {
  const res = await fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://vertex.example' },
    body: JSON.stringify({ email: 'nobody@test.dev', password: 'wrong-pass' }),
  });
  assert.notStrictEqual(res.status, 500);
  assert.strictEqual(res.headers.get('access-control-allow-origin'), null);
});

const uploadForm = (name) => {
  const form = new FormData();
  form.append('title', 'Low-poly chair');
  form.append('price', '12.5');
  form.append('category', 'furniture');
  form.append('model', new Blob(['glTF']), name);
  return form;
};

test('sellers can upload; clients and bad file types cannot', async () => {
  const ok = await api('POST', '/api/products/upload', { token: seller.token, form: uploadForm('chair.glb') });
  assert.strictEqual(ok.status, 201);
  productId = ok.body.id;
  assert.ok(fs.existsSync(path.join(process.env.UPLOAD_PATH, ok.body.filePath)));

  const asClient = await api('POST', '/api/products/upload', { token: client.token, form: uploadForm('chair.glb') });
  assert.strictEqual(asClient.status, 403);
  const exe = await api('POST', '/api/products/upload', { token: seller.token, form: uploadForm('evil.exe') });
  assert.strictEqual(exe.status, 400);
  assert.strictEqual((await api('POST', '/api/products/upload', { form: uploadForm('chair.glb') })).status, 401);
});

test('uploaded products persist and are listed', async () => {
  const list = await api('GET', '/api/products');
  assert.strictEqual(list.status, 200);
  assert.strictEqual(list.body.pagination.total, 1);
  assert.strictEqual((await api('GET', `/api/products/${productId}`)).body.title, 'Low-poly chair');
  const bySeller = await api('GET', `/api/products/seller/${seller.user.id}`);
  assert.strictEqual(bySeller.status, 200);
  assert.strictEqual(bySeller.body.length, 1);
  assert.strictEqual((await api('GET', '/api/products/999')).status, 404);
});

test('likes and comments round-trip', async () => {
  assert.ok((await api('POST', `/api/likes/${productId}`, { token: client.token })).status < 300);
  assert.strictEqual((await api('GET', `/api/likes/${productId}/count`)).body.count, 1);
  assert.strictEqual((await api('GET', `/api/likes/${productId}/users`)).status, 200);
  const liked = await api('GET', `/api/likes/user/${client.user.id}/products`, { token: client.token });
  assert.deepStrictEqual(liked.body.products.map((p) => p.id), [productId]);
  const file = path.basename(liked.body.products[0].file_path);
  assert.strictEqual((await fetch(`${base}/uploads/${file}`)).status, 200); // served from UPLOAD_PATH
  const c = await api('POST', `/api/comments/${productId}`, { token: client.token, json: { text: 'Nice topology' } });
  assert.ok(c.status < 300, `got ${c.status}`);
  const comments = await api('GET', `/api/comments/${productId}`);
  assert.ok(JSON.stringify(comments.body).includes('Nice topology'));
});

test('message conversations only include that pair', async () => {
  const third = (await signup('client_two', 'client')).body;
  const send = (from, to, text) => api('POST', '/api/messages', { token: from.token, json: { receiverId: to.user.id, text } });
  assert.ok((await send(client, seller, 'to seller')).status < 300);
  assert.ok((await send(third, seller, 'from someone else')).status < 300);

  const convo = await api('GET', `/api/messages?conversation=${client.user.id}`, { token: seller.token });
  assert.deepStrictEqual(convo.body.messages.map((m) => m.text), ['to seller']);
  assert.strictEqual((await api('PUT', `/api/messages/read/${client.user.id}`, { token: seller.token })).status, 200);
  const list = await api('GET', '/api/messages/conversations', { token: seller.token });
  assert.deepStrictEqual(list.body.map((c) => [c.other_user_id, c.last_message]), [[third.user.id, 'from someone else'], [client.user.id, 'to seller']]);
});

test('sockets require a token and take the sender from it', async () => {
  const url = base;
  const rejected = connect(url, { auth: {}, transports: ['websocket'], reconnection: false });
  await new Promise((resolve) => rejected.on('connect_error', resolve));
  rejected.close();

  const a = connect(url, { auth: { token: client.token }, transports: ['websocket'] });
  const b = connect(url, { auth: { token: seller.token }, transports: ['websocket'] });
  await Promise.all([a, b].map((s) => new Promise((r) => s.on('connect', r))));
  const got = new Promise((r) => b.on('receiveMessage', r));
  a.emit('sendMessage', { senderId: 999, receiverId: seller.user.id, text: 'live hello' });
  const msg = await got;
  assert.strictEqual(msg.sender_id, client.user.id); // spoofed senderId ignored
  assert.strictEqual(msg.text, 'live hello');
  a.close(); b.close();
});
