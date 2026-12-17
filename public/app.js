'use strict';
// Vertex web client: talks to the Express API and Socket.io server that serve this page.

const state = {
  token: localStorage.getItem('token'),
  user: null,
  view: 'feed',
  products: [],
  byId: new Map(),
  liked: new Set(),
  filter: 'all',
  sort: 'recent',
  socket: null,
  conversations: [],
  conversation: null,
  viewing: null,
  viewer: null,
  renderer: null
};

const $ = (id) => document.getElementById(id);
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' };
// Everything users write goes through esc() before it reaches innerHTML.
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
const IMAGE_EXT = ['png', 'jpg', 'jpeg', 'gif'];

const fileName = (p) => String(p.file_path || '').split(/[\\/]/).pop();
const fileUrl = (p) => `/uploads/${encodeURIComponent(fileName(p))}`;
const fileExt = (p) => fileName(p).split('.').pop().toLowerCase();
const isMine = (p) => state.user && p.seller_id === state.user.id;

// SQLite returns "YYYY-MM-DD HH:MM:SS" in UTC; sockets send ISO strings.
const parseDate = (s) => new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : String(s).replace(' ', 'T') + 'Z');

function timeAgo(value) {
  const seconds = Math.max(0, (Date.now() - parseDate(value)) / 1000);
  if (seconds < 60) return 'just now';
  const units = [[86400 * 365, 'y'], [86400 * 30, 'mo'], [86400, 'd'], [3600, 'h'], [60, 'm']];
  const [size, label] = units.find(([s]) => seconds >= s);
  return `${Math.floor(seconds / size)}${label} ago`;
}

function initials(name) {
  return String(name || '?').split(/[\s_]+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('') || '?';
}

function avatar(name) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="#667eea"/><text x="50" y="50" dy=".35em" text-anchor="middle" font-family="sans-serif" font-size="40" fill="#fff">${esc(initials(name))}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

function errorText(data, status) {
  return data?.details?.[0]?.msg || data?.message || data?.error || `Request failed (${status})`;
}

async function api(path, { method = 'GET', body } = {}) {
  const headers = {};
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  let payload;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`/api${path}`, { method, headers, body: payload });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && state.token) endSession('Your session expired. Please log in again.');
  if (!res.ok) throw new Error(errorText(data, res.status));
  return data;
}

function remember(products) {
  products.forEach((p) => state.byId.set(p.id, p));
  return products;
}

// ---------- Session ----------

function showAuth() {
  $('auth-modal').classList.remove('hidden');
}

function requireLogin() {
  if (state.user) return true;
  showAuth();
  showToast('Log in or create an account to do that', 'info');
  return false;
}

function startSession(token, user) {
  state.token = token;
  state.user = user;
  localStorage.setItem('token', token);
  $('auth-modal').classList.add('hidden');
  $('app').classList.remove('hidden');
  updateAuthNav();
  connectSocket();
  loadLiked().finally(() => showView('feed'));
}

function endSession(message) {
  localStorage.removeItem('token');
  state.token = null;
  state.user = null;
  state.liked.clear();
  state.conversation = null;
  if (state.socket) state.socket.disconnect();
  state.socket = null;
  updateAuthNav();
  closeViewer();
  showView('feed');
  showAuth();
  if (message) showToast(message, 'info');
}

async function restoreSession() {
  if (!state.token) return showAuth();
  try {
    startSession(state.token, await api('/auth/me'));
  } catch {
    endSession();
  }
}

function updateAuthNav() {
  const btn = $('auth-nav-btn');
  btn.innerHTML = state.user
    ? '<i class="fas fa-sign-out-alt"></i> <span>Logout</span>'
    : '<i class="fas fa-sign-in-alt"></i> <span>Login</span>';
}

async function login() {
  const errorDiv = $('login-error');
  errorDiv.textContent = '';
  try {
    const { token, user } = await api('/auth/login', {
      method: 'POST',
      body: { email: $('login-email').value.trim(), password: $('login-password').value }
    });
    $('login-password').value = '';
    startSession(token, user);
    showToast(`Welcome back, ${user.username}!`, 'success');
  } catch (err) {
    errorDiv.textContent = err.message;
  }
}

async function signup() {
  const errorDiv = $('signup-error');
  errorDiv.textContent = '';
  try {
    const { token, user } = await api('/auth/signup', {
      method: 'POST',
      body: {
        username: $('signup-username').value.trim(),
        email: $('signup-email').value.trim(),
        password: $('signup-password').value,
        accountType: $('signup-account-type').value,
        bio: $('signup-bio').value.trim() || undefined
      }
    });
    $('signup-password').value = '';
    startSession(token, user);
    showToast(`Welcome to Vertex, ${user.username}!`, 'success');
  } catch (err) {
    errorDiv.textContent = err.message;
  }
}

function switchTab(tab) {
  document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.arg === tab));
  $('login-form').classList.toggle('hidden', tab !== 'login');
  $('signup-form').classList.toggle('hidden', tab !== 'signup');
}

// ---------- Real-time messaging ----------

function connectSocket() {
  if (typeof io !== 'function') return;
  state.socket = io({ auth: { token: state.token } });
  state.socket.on('connect_error', (err) => console.warn('Live messaging unavailable:', err.message));
  state.socket.on('receiveMessage', (message) => {
    const me = state.user?.id;
    const other = message.sender_id === me ? message.receiver_id : message.sender_id;
    if (state.view === 'messages' && state.conversation?.id === other) appendMessage(message);
    else if (message.sender_id !== me) showToast('You have a new message', 'info');
    if (state.view === 'messages') loadConversations();
  });
}

// ---------- Views ----------

const PRIVATE_VIEWS = ['profile', 'portfolio', 'messages', 'orders'];

function showView(view) {
  if (PRIVATE_VIEWS.includes(view) && !requireLogin()) return;
  state.view = view;
  document.querySelectorAll('.view').forEach((v) => v.classList.add('hidden'));
  $(`${view}-view`).classList.remove('hidden');
  document.querySelectorAll('.nav-btn[data-action="view"]').forEach((b) => b.classList.toggle('active', b.dataset.arg === view));
  $('nav-buttons').classList.remove('active');
  $('mobile-menu-btn').querySelector('i').className = 'fas fa-bars';

  if (view === 'feed') loadFeed();
  else if (view === 'profile') loadProfile();
  else if (view === 'messages') loadConversations();
  else if (view === 'portfolio') updateUploadNotice();
}

// ---------- Feed ----------

async function loadFeed() {
  const grid = $('portfolio-grid');
  if (!state.products.length) grid.innerHTML = '<div class="spinner"></div>';
  try {
    // shortcut: loads the newest 100 and filters in the browser; page through /api/products when the catalog grows.
    const { products } = await api('/products?limit=100');
    state.products = remember(products);
    renderFeed();
  } catch (err) {
    grid.innerHTML = emptyState('fa-triangle-exclamation', 'Could not load portfolios', esc(err.message));
  }
}

async function loadLiked() {
  if (!state.user) return;
  try {
    const { products } = await api(`/likes/user/${state.user.id}/products?limit=1000`);
    state.liked = new Set(products.map((p) => p.id));
  } catch {
    state.liked = new Set();
  }
}

function emptyState(icon, title, text) {
  return `<div style="grid-column: 1 / -1; text-align: center; padding: 40px; color: var(--text-light);">
    <i class="fas ${icon}" style="font-size: 48px; margin-bottom: 15px;"></i>
    <h3>${title}</h3><p>${text}</p></div>`;
}

function visibleProducts() {
  const query = $('search').value.trim().toLowerCase();
  let list = state.products.filter((p) => state.filter === 'all' || p.dimension === state.filter);
  if (query) {
    list = list.filter((p) => [p.title, p.description, p.tags, p.category, p.seller_username]
      .some((field) => String(field || '').toLowerCase().includes(query)));
  }
  return list.sort(state.sort === 'popularity'
    ? (a, b) => b.likes_count - a.likes_count
    : (a, b) => parseDate(b.created_at) - parseDate(a.created_at));
}

function cardPreview(p) {
  if (IMAGE_EXT.includes(fileExt(p))) {
    return `<img src="${fileUrl(p)}" alt="" loading="lazy" style="width: 100%; height: 100%; object-fit: cover;">`;
  }
  return `<i class="fas fa-${p.dimension === '3D' ? 'cube' : 'image'}"></i>`;
}

function card(p, { social = true } = {}) {
  const liked = state.liked.has(p.id);
  const tags = String(p.tags || '').split(',').map((t) => t.trim()).filter(Boolean);
  return `<div class="portfolio-card animate" data-action="openProduct" data-arg="${p.id}" tabindex="0" role="button" aria-label="${esc(p.title)}">
    <div class="portfolio-image">${cardPreview(p)}<div class="portfolio-badge">${esc(p.dimension)}</div></div>
    <div class="portfolio-info">
      <div class="portfolio-title">${esc(p.title)}</div>
      <div class="portfolio-description">${esc(p.description || '')}</div>
      <div class="portfolio-meta">
        <span class="portfolio-price">$${Number(p.price).toFixed(2)}</span>
        <div class="portfolio-tags">${tags.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</div>
      </div>
      ${social ? `<div class="social-actions">
        <button class="like-btn${liked ? ' liked' : ''}" data-action="like" data-arg="${p.id}" aria-pressed="${liked}">
          <i class="${liked ? 'fas' : 'far'} fa-heart"></i> <span>${p.likes_count || 0}</span>
        </button>
        <button class="comment-btn" data-action="openProduct" data-arg="${p.id}">
          <i class="far fa-comment"></i> <span>${p.comments_count || 0}</span>
        </button>
        <span style="margin-left: auto; font-size: 13px; color: var(--text-light);">by ${esc(p.seller_username || '')}</span>
      </div>` : ''}
    </div></div>`;
}

function renderFeed() {
  const list = visibleProducts();
  $('portfolio-grid').innerHTML = list.length
    ? list.map((p) => card(p)).join('')
    : emptyState('fa-box-open', state.products.length ? 'No portfolios match' : 'No portfolios yet',
      state.products.length ? 'Try adjusting your search or filters' : 'Creators can share the first one from Upload');
}

function setFilter(dimension) {
  state.filter = dimension;
  document.querySelectorAll('.filter-btn').forEach((b) => b.classList.toggle('active', b.dataset.arg === dimension));
  renderFeed();
}

function setSort(sort) {
  state.sort = sort;
  document.querySelectorAll('.sort-btn').forEach((b) => b.classList.toggle('active', b.dataset.arg === sort));
  renderFeed();
}

async function toggleLike(id) {
  if (!requireLogin()) return;
  const liked = state.liked.has(id);
  try {
    const { likesCount } = await api(`/likes/${id}`, { method: liked ? 'DELETE' : 'POST' });
    if (liked) state.liked.delete(id); else state.liked.add(id);
    const p = state.byId.get(id);
    if (p) p.likes_count = likesCount;
    rerenderProduct(id);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function rerenderProduct(id) {
  if (state.view === 'feed') renderFeed();
  if (state.view === 'profile') loadProfile();
  if (state.viewing?.id === id) renderDetails();
}

// ---------- Product viewer, details and comments ----------

function openProduct(id) {
  const p = state.byId.get(id);
  if (!p) return;
  state.viewing = p;
  $('viewer-modal').classList.remove('hidden');
  renderDetails();
  loadComments();
  showModel(p);
}

function closeViewer() {
  $('viewer-modal').classList.add('hidden');
  state.viewing = null;
  disposeViewer();
}

function renderDetails() {
  const p = state.viewing;
  const liked = state.liked.has(p.id);
  const tags = String(p.tags || '').split(',').map((t) => t.trim()).filter(Boolean);
  $('viewer-details').innerHTML = `
    <h2 style="margin-bottom: 6px;">${esc(p.title)}</h2>
    <p style="color: var(--text-light); margin-bottom: 12px;">by ${esc(p.seller_username || '')} · ${esc(p.category)} · ${esc(p.dimension)}</p>
    <p class="portfolio-price" style="font-size: 22px; margin-bottom: 12px;">$${Number(p.price).toFixed(2)}</p>
    ${p.description ? `<p style="margin-bottom: 12px;">${esc(p.description)}</p>` : ''}
    <div class="portfolio-tags" style="margin-bottom: 16px;">${tags.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</div>
    <div class="viewer-actions">
      <button class="like-btn${liked ? ' liked' : ''}" data-action="like" data-arg="${p.id}" aria-pressed="${liked}">
        <i class="${liked ? 'fas' : 'far'} fa-heart"></i> ${p.likes_count || 0}
      </button>
      <a class="nav-btn" href="${fileUrl(p)}" download><i class="fas fa-download"></i> Download</a>
      ${isMine(p)
    ? `<button class="nav-btn" data-action="deleteProduct" data-arg="${p.id}"><i class="fas fa-trash"></i> Delete</button>`
    : '<button class="nav-btn" data-action="messageCreator"><i class="fas fa-comment"></i> Message creator</button>'}
    </div>`;
}

async function loadComments() {
  const p = state.viewing;
  const list = $('comment-list');
  list.innerHTML = '<p style="color: var(--text-light);">Loading comments…</p>';
  try {
    const { comments } = await api(`/comments/${p.id}?limit=50`);
    if (state.viewing !== p) return;
    list.innerHTML = comments.length
      ? comments.map((c) => `<div class="comment">
          <strong>${esc(c.username)}</strong> <span class="message-time">${timeAgo(c.timestamp)}</span>
          <div>${esc(c.text)}</div></div>`).join('')
      : '<p style="color: var(--text-light);">No comments yet.</p>';
  } catch (err) {
    list.innerHTML = `<p class="error">${esc(err.message)}</p>`;
  }
}

async function postComment() {
  if (!requireLogin()) return;
  const input = $('comment-text');
  const text = input.value.trim();
  if (!text) return;
  const p = state.viewing;
  try {
    await api(`/comments/${p.id}`, { method: 'POST', body: { text } });
    input.value = '';
    p.comments_count = (p.comments_count || 0) + 1;
    loadComments();
    if (state.view === 'feed') renderFeed();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function deleteProduct(id) {
  const p = state.byId.get(id);
  if (!p || !confirm(`Delete "${p.title}"? This cannot be undone.`)) return;
  try {
    await api(`/products/${id}`, { method: 'DELETE' });
    state.byId.delete(id);
    state.products = state.products.filter((x) => x.id !== id);
    closeViewer();
    showToast('Portfolio deleted', 'success');
    showView(state.view);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function messageCreator() {
  if (!requireLogin()) return;
  const p = state.viewing;
  state.conversation = { id: p.seller_id, username: p.seller_username };
  closeViewer();
  showView('messages');
}

function setViewerNote(text) {
  const note = $('viewer-note');
  note.textContent = text || '';
  note.classList.toggle('hidden', !text);
}

function showModel(p) {
  disposeViewer();
  setViewerNote('');
  if (typeof THREE === 'undefined') return setViewerNote('3D preview is unavailable.');
  const canvas = $('viewer-canvas');
  const stage = canvas.parentElement;
  if (!state.renderer) {
    state.renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    state.renderer.outputEncoding = THREE.sRGBEncoding;
    state.renderer.setClearColor(0x1e1e2e);
  }
  const renderer = state.renderer;
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(50, 1, 0.01, 1000);
  camera.position.set(0, 0.6, 4);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x444466, 0.7));
  const sun = new THREE.DirectionalLight(0xffffff, 0.7);
  sun.position.set(3, 5, 4);
  scene.add(sun);
  const controls = new THREE.OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.autoRotate = true;

  const resize = () => {
    const { clientWidth: w, clientHeight: h } = stage;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(w, h, false);
    camera.aspect = w / Math.max(h, 1);
    camera.updateProjectionMatrix();
  };
  const viewer = { scene, camera, controls, resize, frame: 0 };
  state.viewer = viewer;
  window.addEventListener('resize', resize);
  resize();

  const add = (object) => {
    if (state.viewer !== viewer) return;
    // Center the model and scale it to fit a 2-unit box.
    const box = new THREE.Box3().setFromObject(object);
    const size = box.getSize(new THREE.Vector3()).length() || 1;
    object.position.sub(box.getCenter(new THREE.Vector3()));
    const holder = new THREE.Group();
    holder.add(object);
    holder.scale.setScalar(2.5 / size);
    scene.add(holder);
  };
  const fail = () => setViewerNote('This file could not be previewed. You can still download it.');
  const url = fileUrl(p);
  const ext = fileExt(p);

  if (IMAGE_EXT.includes(ext)) {
    controls.autoRotate = false;
    new THREE.TextureLoader().load(url, (texture) => {
      texture.encoding = THREE.sRGBEncoding;
      const aspect = texture.image.width / texture.image.height;
      add(new THREE.Mesh(new THREE.PlaneGeometry(2 * aspect, 2), new THREE.MeshBasicMaterial({ map: texture, side: THREE.DoubleSide })));
    }, undefined, fail);
  } else if (ext === 'glb' || ext === 'gltf') {
    new THREE.GLTFLoader().load(url, (gltf) => add(gltf.scene), undefined, fail);
  } else if (ext === 'obj') {
    new THREE.OBJLoader().load(url, (obj) => {
      // OBJ comes without its .mtl, so swap the flat white default for a neutral clay color that shows shading.
      obj.traverse((c) => [].concat(c.material || []).forEach((m) => m.color.set(0x9aa3c0)));
      add(obj);
    }, undefined, fail);
  } else {
    setViewerNote(`Preview isn't available for .${ext} files. Download the file to open it.`);
  }

  const tick = () => {
    viewer.frame = requestAnimationFrame(tick);
    controls.update();
    renderer.render(scene, camera);
  };
  tick();
}

function disposeViewer() {
  const viewer = state.viewer;
  if (!viewer) return;
  cancelAnimationFrame(viewer.frame);
  window.removeEventListener('resize', viewer.resize);
  viewer.controls.dispose();
  viewer.scene.traverse((obj) => {
    obj.geometry?.dispose();
    [].concat(obj.material || []).forEach((m) => { m.map?.dispose(); m.dispose(); });
  });
  state.viewer = null;
}

// ---------- Profile ----------

async function loadProfile() {
  const u = state.user;
  $('profile-name').textContent = u.username;
  $('profile-role').textContent = u.accountType === 'seller' ? 'Creator' : 'Collector';
  $('profile-bio').textContent = u.bio || 'No bio yet. Click edit to add one.';
  $('profile-pic').src = u.profilePic || avatar(u.username);
  const grid = $('user-portfolios');
  try {
    const mine = remember((await api(`/products/seller/${u.id}`)).map((p) => ({ ...p, seller_username: u.username })));
    $('stat-portfolios').textContent = mine.length;
    $('stat-likes').textContent = mine.reduce((n, p) => n + (p.likes_count || 0), 0);
    $('stat-comments').textContent = mine.reduce((n, p) => n + (p.comments_count || 0), 0);
    grid.innerHTML = mine.length
      ? mine.map((p) => card(p, { social: false })).join('')
      : emptyState('fa-upload', 'No portfolios yet', u.accountType === 'seller'
        ? 'Upload your first portfolio to get started'
        : 'Creator accounts can upload portfolios');
  } catch (err) {
    grid.innerHTML = emptyState('fa-triangle-exclamation', 'Could not load your portfolios', esc(err.message));
  }
}

async function editProfile() {
  const bio = prompt('Your bio (up to 500 characters):', state.user.bio || '');
  if (bio === null) return;
  try {
    await api('/auth/profile', { method: 'PUT', body: { bio: bio.trim() } });
    state.user.bio = bio.trim();
    loadProfile();
    showToast('Profile updated', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// ---------- Upload ----------

function updateUploadNotice() {
  const isCreator = state.user?.accountType === 'seller';
  $('upload-notice').classList.toggle('hidden', isCreator);
}

function showSelectedFile() {
  const file = $('file-input').files[0];
  $('file-name').textContent = file ? `Selected: ${file.name} (${(file.size / 1048576).toFixed(1)} MB)` : '';
}

function uploadPortfolio(_arg, button) {
  if (!requireLogin()) return;
  if (state.user.accountType !== 'seller') return showToast('Only creator accounts can upload portfolios', 'warning');
  const fields = ['title', 'description', 'price', 'category', 'dimension', 'tags']
    .map((name) => [name, $(`portfolio-${name}`).value.trim()]);
  const file = $('file-input').files[0];
  const values = Object.fromEntries(fields);
  if (!values.title || !values.price || !values.category) return showToast('Please fill in title, price and category', 'warning');
  if (!file) return showToast('Choose a file to upload', 'warning');

  // Text fields go first so the server sees them when multer reaches the file.
  const form = new FormData();
  fields.forEach(([name, value]) => { if (value) form.append(name, value); });
  form.append('model', file);

  const progress = $('progress-fill');
  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/products/upload');
  xhr.setRequestHeader('Authorization', `Bearer ${state.token}`);
  xhr.upload.onprogress = (e) => { if (e.lengthComputable) progress.style.width = `${(e.loaded / e.total) * 100}%`; };
  const done = () => { button.disabled = false; };
  xhr.onload = () => {
    done();
    let data = {};
    try { data = JSON.parse(xhr.responseText); } catch { /* non-JSON error page */ }
    if (xhr.status === 201) {
      showToast('Portfolio uploaded!', 'success');
      fields.forEach(([name]) => { if (name !== 'dimension') $(`portfolio-${name}`).value = ''; });
      $('file-input').value = '';
      showSelectedFile();
      progress.style.width = '0%';
      state.products = [];
      showView('profile');
      return;
    }
    progress.style.width = '0%';
    if (xhr.status === 401) return endSession('Your session expired. Please log in again.');
    showToast(errorText(data, xhr.status), 'error');
  };
  xhr.onerror = () => { done(); progress.style.width = '0%'; showToast('Network error during upload', 'error'); };
  button.disabled = true;
  xhr.send(form);
}

// ---------- Messages ----------

async function loadConversations() {
  try {
    state.conversations = await api('/messages/conversations');
    renderConversations();
    if (state.conversation && !$('message-list').dataset.loadedFor) openConversation(state.conversation.id);
  } catch (err) {
    $('conversations-list').innerHTML = `<p class="error" style="padding: 15px;">${esc(err.message)}</p>`;
  }
}

function renderConversations() {
  const query = $('conversation-search').value.trim().toLowerCase();
  const list = state.conversations.filter((c) => !query || c.username.toLowerCase().includes(query));
  $('conversations-list').innerHTML = list.length
    ? list.map((c) => `<div class="conversation-item${state.conversation?.id === c.other_user_id ? ' active' : ''}"
          data-action="openConversation" data-arg="${c.other_user_id}" tabindex="0" role="button">
        <div class="conversation-avatar">${esc(initials(c.username))}</div>
        <div class="conversation-info">
          <div class="conversation-name">${esc(c.username)}</div>
          <div class="conversation-preview">${esc(c.last_message || '')}</div>
        </div>
        <div class="conversation-time">${c.last_message_time ? timeAgo(c.last_message_time) : ''}</div>
      </div>`).join('')
    : `<p style="padding: 15px; color: var(--text-light);">${query ? 'No matches.' : 'No conversations yet. Open a model and choose “Message creator” to start one.'}</p>`;
}

async function openConversation(id) {
  const known = state.conversations.find((c) => c.other_user_id === id);
  const username = known?.username || (state.conversation?.id === id ? state.conversation.username : 'User');
  state.conversation = { id, username };
  renderConversations();
  $('conversation-header').innerHTML = `<div class="conversation-avatar">${esc(initials(username))}</div>
    <div class="conversation-info"><div class="conversation-name">${esc(username)}</div></div>`;
  $('message-text').disabled = false;
  const list = $('message-list');
  list.dataset.loadedFor = id;
  list.innerHTML = '';
  try {
    const { messages } = await api(`/messages?conversation=${id}&limit=100`);
    if (state.conversation?.id !== id) return;
    messages.forEach(appendMessage);
    if (!messages.length) list.innerHTML = '<p class="message-empty" style="color: var(--text-light); text-align: center;">Say hello 👋</p>';
    api(`/messages/read/${id}`, { method: 'PUT' }).catch(() => {});
  } catch (err) {
    list.innerHTML = `<p class="error">${esc(err.message)}</p>`;
  }
}

function appendMessage(m) {
  const list = $('message-list');
  list.querySelector('.message-empty')?.remove();
  const el = document.createElement('div');
  el.className = `message ${m.sender_id === state.user.id ? 'sent' : 'received'}`;
  el.innerHTML = `<div>${esc(m.text)}</div><div class="message-time">${parseDate(m.sent_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</div>`;
  list.appendChild(el);
  list.scrollTop = list.scrollHeight;
}

function sendMessage() {
  const input = $('message-text');
  const text = input.value.trim();
  if (!state.conversation) return showToast('Choose a conversation first', 'warning');
  if (!text) return;
  if (!state.socket?.connected) return showToast('Live messaging is offline. Try again in a moment.', 'error');
  // The server saves it and echoes it back to both people, so it appears via receiveMessage.
  state.socket.emit('sendMessage', { receiverId: state.conversation.id, text });
  input.value = '';
}

// ---------- Toasts ----------

function showToast(message, type = 'info') {
  const icons = { success: 'fa-check-circle', error: 'fa-exclamation-circle', warning: 'fa-exclamation-triangle', info: 'fa-info-circle' };
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.setAttribute('role', type === 'error' ? 'alert' : 'status');
  toast.innerHTML = `<div class="toast-icon"><i class="fas ${icons[type]}"></i></div>
    <div class="toast-content"><div class="toast-message"></div></div>
    <button class="toast-close" data-action="dismissToast" aria-label="Dismiss"><i class="fas fa-times"></i></button>`;
  toast.querySelector('.toast-message').textContent = message;
  $('toast-container').appendChild(toast);
  setTimeout(() => toast.remove(), 5000);
}

// ---------- Wiring ----------

function initializeTheme() {
  const icon = $('theme-toggle').querySelector('i');
  const apply = (theme) => {
    document.documentElement.setAttribute('data-theme', theme);
    icon.className = theme === 'light' ? 'fas fa-moon' : 'fas fa-sun';
  };
  apply(localStorage.getItem('theme') || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
  $('theme-toggle').addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
    localStorage.setItem('theme', next);
    apply(next);
  });
}

const actions = {
  view: (arg) => showView(arg),
  tab: (arg) => switchTab(arg),
  login,
  signup,
  closeAuth: () => {
    // Guests can browse the feed; anything else asks them to log in.
    $('auth-modal').classList.add('hidden');
    $('app').classList.remove('hidden');
    if (!state.user) showView('feed');
  },
  authNav: () => (state.user ? endSession('You have been logged out') : showAuth()),
  filter: (arg) => setFilter(arg),
  sort: (arg) => setSort(arg),
  like: (arg) => toggleLike(Number(arg)),
  openProduct: (arg) => openProduct(Number(arg)),
  closeViewer,
  postComment,
  deleteProduct: (arg) => deleteProduct(Number(arg)),
  messageCreator,
  editProfile,
  pickFile: (_arg, _el, event) => { if (event.target.id !== 'file-input') $('file-input').click(); },
  upload: uploadPortfolio,
  openConversation: (arg) => openConversation(Number(arg)),
  sendMessage,
  dismissToast: (_arg, el) => el.closest('.toast').remove()
};

function setupEventListeners() {
  document.addEventListener('click', (event) => {
    const el = event.target.closest('[data-action]');
    if (!el || !actions[el.dataset.action]) return;
    actions[el.dataset.action](el.dataset.arg, el, event);
  });
  // Cards and conversation rows are focusable; Enter opens them like a click.
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !$('viewer-modal').classList.contains('hidden')) closeViewer();
    if (event.key === 'Enter' && event.target.matches('[role="button"][data-action]')) event.target.click();
  });

  $('mobile-menu-btn').addEventListener('click', () => {
    const open = $('nav-buttons').classList.toggle('active');
    $('mobile-menu-btn').querySelector('i').className = open ? 'fas fa-times' : 'fas fa-bars';
  });

  let searchTimer;
  $('search').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(renderFeed, 200); });
  $('conversation-search').addEventListener('input', renderConversations);

  $('login-password').addEventListener('keydown', (e) => { if (e.key === 'Enter') login(); });
  $('signup-password').addEventListener('keydown', (e) => { if (e.key === 'Enter') signup(); });
  $('message-text').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendMessage(); });
  $('comment-text').addEventListener('keydown', (e) => { if (e.key === 'Enter') postComment(); });

  const uploadArea = $('upload-area');
  uploadArea.addEventListener('dragover', (e) => { e.preventDefault(); uploadArea.classList.add('dragover'); });
  uploadArea.addEventListener('dragleave', () => uploadArea.classList.remove('dragover'));
  uploadArea.addEventListener('drop', (e) => {
    e.preventDefault();
    uploadArea.classList.remove('dragover');
    $('file-input').files = e.dataTransfer.files;
    showSelectedFile();
  });
  $('file-input').addEventListener('change', showSelectedFile);
}

document.addEventListener('DOMContentLoaded', () => {
  initializeTheme();
  setupEventListeners();
  updateAuthNav();
  restoreSession();
});
