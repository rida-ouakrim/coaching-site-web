(() => {
  'use strict';

  const API_URL = 'api.php';

  const state = {
    uiLang: detectInitialUiLang(),
    activeSection: 'overview',
    mediaFilter: 'all',
    searchQuery: '',
    defaultI18n: { de: {}, ar: {} },
    savedOverrides: emptyOverrides(),
    draftOverrides: emptyOverrides(),
    dirty: false,
    authToken: '',
    csrfToken: '',
    setupRequired: false
  };

  function detectInitialUiLang() {
    try {
      const saved = localStorage.getItem('jb_admin_ui_lang');
      if (saved === 'fr' || saved === 'de') return saved;
    } catch {}
    return (navigator.language || '').toLowerCase().startsWith('fr') ? 'fr' : 'de';
  }

  function emptyOverrides() {
    return {
      texts: { de: {}, ar: {} },
      images: {},
      contact: {},
      kpis: {},
      updatedAt: null
    };
  }

  function deepClone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function t(key) {
    const dict = window.ADMIN_SCHEMA.ui[state.uiLang] || window.ADMIN_SCHEMA.ui.fr;
    return dict[key] || key;
  }

  function labelFor(item, prefix = 'label') {
    const k = state.uiLang === 'fr' ? `${prefix}Fr` : `${prefix}De`;
    return item[k] || item[`${prefix}Fr`] || item[`${prefix}De`] || '';
  }

  function showToast(msg, isError = false) {
    const container = document.getElementById('adminToastContainer');
    if (!container) return;
    const toast = document.createElement('div');
    toast.className = `admin-toast${isError ? ' error' : ''}`;
    toast.textContent = msg;
    container.appendChild(toast);
    setTimeout(() => toast.remove(), 4200);
  }

  function sanitizePreviewHtml(raw) {
    return String(raw || '')
      .replace(/<(?!\/?(?:strong|em|br|span)\b)[^>]*>/gi, '')
      .replace(/<(span|strong|em|br)\b([^>]*)>/gi, (_, tag, attrs) => {
        const tTag = tag.toLowerCase();
        if (tTag === 'br') return '<br>';
        if (tTag === 'span') {
          const m = /\bclass\s*=\s*["'](gold-gradient-text|module-name-sub)["']/i.exec(attrs);
          return m ? `<span class="${m[1]}">` : '<span>';
        }
        return `<${tTag}>`;
      });
  }

  async function apiRequest(action, options = {}) {
    const headers = options.headers ? { ...options.headers } : {};
    if (state.authToken) {
      headers['Authorization'] = `Bearer ${state.authToken}`;
    }
    if (state.csrfToken && (options.method || 'GET').toUpperCase() === 'POST') {
      headers['X-CSRF-Token'] = state.csrfToken;
    }
    const res = await fetch(`${API_URL}?action=${encodeURIComponent(action)}`, {
      credentials: 'same-origin',
      ...options,
      headers
    });
    const data = await res.json().catch(() => ({ ok: false, error: 'invalid_json' }));
    if (res.status === 401 && action !== 'login' && action !== 'session' && action !== 'setup') {
      showLogin();
      throw new Error('unauthorized');
    }
    if (!res.ok || !data.ok) {
      const err = new Error(data.error || 'request_failed');
      err.status = res.status;
      err.payload = data;
      throw err;
    }
    return data;
  }

  function applyUiLanguage() {
    document.documentElement.lang = state.uiLang;
    document.querySelectorAll('.ui-lang-btn').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-ui-lang') === state.uiLang);
    });
    document.querySelectorAll('[data-ui]').forEach(el => {
      const key = el.getAttribute('data-ui');
      el.textContent = t(key);
    });
    document.querySelectorAll('[data-ui-ph]').forEach(el => {
      const key = el.getAttribute('data-ui-ph');
      el.setAttribute('placeholder', t(key));
    });
    try {
      localStorage.setItem('jb_admin_ui_lang', state.uiLang);
    } catch {}
    if (!document.getElementById('adminApp').hidden) {
      renderSidebar();
      renderCurrentSection();
    }
  }

  function showLogin(setupMode = false) {
    state.setupRequired = Boolean(setupMode);
    document.getElementById('loginScreen').hidden = false;
    document.getElementById('adminApp').hidden = true;
    const setupForm = document.getElementById('setupForm');
    const loginForm = document.getElementById('loginForm');
    const title = document.getElementById('authCardTitle');
    const sub = document.getElementById('authCardSubtitle');
    if (setupForm && loginForm) {
      setupForm.hidden = !state.setupRequired;
      loginForm.hidden = state.setupRequired;
    }
    if (title && sub) {
      title.textContent = state.setupRequired ? t('setup_title') : 'Admin · Coaching Studio';
      sub.textContent = state.setupRequired ? t('setup_subtitle') : t('login_subtitle');
    }
  }

  function showDashboard() {
    document.getElementById('loginScreen').hidden = true;
    document.getElementById('adminApp').hidden = false;
    renderSidebar();
    renderCurrentSection();
    updateDirtyState();
  }

  function updateDirtyState() {
    const cleanDraft = normalizeOverrides(state.draftOverrides);
    const cleanSaved = normalizeOverrides(state.savedOverrides);
    state.dirty = JSON.stringify({ ...cleanDraft, updatedAt: null }) !== JSON.stringify({ ...cleanSaved, updatedAt: null });
    document.getElementById('saveBar').hidden = !state.dirty;
  }

  function normalizeOverrides(ov) {
    const out = emptyOverrides();
    if (!ov) return out;
    ['de', 'ar'].forEach(lang => {
      const src = (ov.texts && ov.texts[lang]) || {};
      Object.entries(src).forEach(([k, v]) => {
        const defVal = (state.defaultI18n[lang] && state.defaultI18n[lang][k]) || '';
        if (typeof v === 'string' && v !== '' && v !== defVal) {
          out.texts[lang][k] = v;
        }
      });
    });
    if (ov.images) {
      const imgBySlot = Object.fromEntries(window.ADMIN_SCHEMA.images.map(i => [i.slot, i.defaultSrc]));
      Object.entries(ov.images).forEach(([slot, val]) => {
        if (val && val !== imgBySlot[slot]) {
          out.images[slot] = val;
        }
      });
    }
    if (ov.contact) {
      Object.entries(ov.contact).forEach(([k, val]) => {
        if (val && String(val).trim() !== '') out.contact[k] = String(val).trim();
      });
    }
    if (ov.kpis) {
      Object.entries(ov.kpis).forEach(([k, val]) => {
        if (val && String(val).trim() !== '') out.kpis[k] = String(val).trim();
      });
    }
    out.updatedAt = ov.updatedAt || null;
    return out;
  }

  function getTextValue(lang, key) {
    if (state.draftOverrides.texts[lang] && typeof state.draftOverrides.texts[lang][key] === 'string') {
      return state.draftOverrides.texts[lang][key];
    }
    return (state.defaultI18n[lang] && state.defaultI18n[lang][key]) || '';
  }

  function setTextValue(lang, key, value) {
    const defVal = (state.defaultI18n[lang] && state.defaultI18n[lang][key]) || '';
    if (value === defVal || value === '') {
      delete state.draftOverrides.texts[lang][key];
    } else {
      state.draftOverrides.texts[lang][key] = value;
    }
    updateDirtyState();
  }

  function getImageValue(slot) {
    if (state.draftOverrides.images[slot]) {
      return state.draftOverrides.images[slot];
    }
    const meta = window.ADMIN_SCHEMA.images.find(i => i.slot === slot);
    return meta ? meta.defaultSrc : '';
  }

  function isImageModified(slot) {
    const meta = window.ADMIN_SCHEMA.images.find(i => i.slot === slot);
    return Boolean(state.draftOverrides.images[slot] && meta && state.draftOverrides.images[slot] !== meta.defaultSrc);
  }

  function resolvePreviewSrc(relPath) {
    if (!relPath) return '';
    if (relPath.startsWith('http') || relPath.startsWith('data:') || relPath.startsWith('blob:')) return relPath;
    return `../${relPath}`;
  }

  function countSectionChanges(sec) {
    let count = 0;
    const checkKey = (key) => {
      if (state.draftOverrides.texts.de[key] || state.draftOverrides.texts.ar[key]) count++;
    };
    if (sec.groups) {
      sec.groups.forEach(g => g.fields.forEach(f => checkKey(f.key)));
    }
    if (sec.headerFields) sec.headerFields.forEach(f => checkKey(f.key));
    if (sec.cards) {
      sec.cards.forEach(c => {
        checkKey(`gallery_badge_${c.key}`);
        checkKey(`gallery_title_${c.key}`);
        checkKey(`gallery_desc_${c.key}`);
        if (c.extraKey) checkKey(c.extraKey);
        if (isImageModified(c.slot)) count++;
      });
    }
    if (sec.imageSlots) {
      sec.imageSlots.forEach(slot => {
        if (isImageModified(slot)) count++;
      });
    }
    if (sec.type === 'media') {
      count = Object.keys(normalizeOverrides(state.draftOverrides).images).length;
    }
    return count;
  }

  function renderSidebar() {
    const nav = document.getElementById('sidebarNav');
    nav.innerHTML = '';
    window.ADMIN_SCHEMA.sections.forEach(sec => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `sidebar-item${state.activeSection === sec.id ? ' active' : ''}`;
      const changes = sec.id !== 'overview' && sec.id !== 'security' ? countSectionChanges(sec) : 0;
      btn.innerHTML = `
        <span class="sidebar-item-icon">${sec.icon}</span>
        <span>${labelFor(sec, 'title')}</span>
        ${changes > 0 ? `<span class="sidebar-item-count">${changes}</span>` : ''}
      `;
      btn.addEventListener('click', () => {
        state.activeSection = sec.id;
        state.searchQuery = '';
        document.getElementById('globalSearchInput').value = '';
        closeMobileSidebar();
        renderSidebar();
        renderCurrentSection();
      });
      nav.appendChild(btn);
    });
  }

  function closeMobileSidebar() {
    document.getElementById('adminSidebar').classList.remove('open');
    document.getElementById('sidebarOverlay').hidden = true;
  }

  function createFieldCard(fieldMeta) {
    const card = document.createElement('div');
    const isDeMod = Boolean(state.draftOverrides.texts.de[fieldMeta.key]);
    const isArMod = Boolean(state.draftOverrides.texts.ar[fieldMeta.key]);
    card.className = `field-editor-card${(isDeMod || isArMod) ? ' is-modified' : ''}`;

    let activeLang = 'de';

    const head = document.createElement('div');
    head.className = 'field-editor-head';

    const labelEl = document.createElement('div');
    labelEl.className = 'field-editor-label';
    const labelText = document.createElement('span');
    labelText.textContent = labelFor(fieldMeta, 'label');
    labelEl.appendChild(labelText);

    const modBadge = document.createElement('span');
    modBadge.className = 'mod-pill';
    modBadge.textContent = t('modified_badge');
    modBadge.hidden = !(isDeMod || isArMod);
    labelEl.appendChild(modBadge);

    const controls = document.createElement('div');
    controls.className = 'field-editor-controls';

    const tabGroup = document.createElement('div');
    tabGroup.className = 'lang-tab-group';
    const btnDe = document.createElement('button');
    btnDe.type = 'button';
    btnDe.className = 'lang-tab-btn active';
    btnDe.textContent = '🇩🇪 DE';
    const btnAr = document.createElement('button');
    btnAr.type = 'button';
    btnAr.className = 'lang-tab-btn';
    btnAr.textContent = '🇸🇦 AR';
    tabGroup.append(btnDe, btnAr);

    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'reset-mini-btn';
    resetBtn.textContent = `↺ ${t('reset_item')}`;
    resetBtn.hidden = !(isDeMod || isArMod);

    controls.append(tabGroup, resetBtn);
    head.append(labelEl, controls);

    const input = document.createElement(fieldMeta.multiline ? 'textarea' : 'input');
    if (!fieldMeta.multiline) input.type = 'text';
    input.value = getTextValue('de', fieldMeta.key);

    let previewBox = null;
    if (fieldMeta.htmlHint) {
      previewBox = document.createElement('div');
      previewBox.className = 'html-preview-box';
      previewBox.innerHTML = sanitizePreviewHtml(input.value);
    }

    const syncUi = () => {
      const modNow = Boolean(state.draftOverrides.texts.de[fieldMeta.key] || state.draftOverrides.texts.ar[fieldMeta.key]);
      card.classList.toggle('is-modified', modNow);
      modBadge.hidden = !modNow;
      resetBtn.hidden = !modNow;
      if (previewBox) previewBox.innerHTML = sanitizePreviewHtml(input.value);
      renderSidebar();
    };

    const switchInputLang = (lang) => {
      activeLang = lang;
      btnDe.classList.toggle('active', lang === 'de');
      btnAr.classList.toggle('active', lang === 'ar');
      input.classList.toggle('rtl-input', lang === 'ar');
      input.value = getTextValue(lang, fieldMeta.key);
      if (previewBox) previewBox.innerHTML = sanitizePreviewHtml(input.value);
    };

    btnDe.addEventListener('click', () => switchInputLang('de'));
    btnAr.addEventListener('click', () => switchInputLang('ar'));

    input.addEventListener('input', () => {
      setTextValue(activeLang, fieldMeta.key, input.value);
      syncUi();
    });

    resetBtn.addEventListener('click', () => {
      delete state.draftOverrides.texts.de[fieldMeta.key];
      delete state.draftOverrides.texts.ar[fieldMeta.key];
      input.value = getTextValue(activeLang, fieldMeta.key);
      updateDirtyState();
      syncUi();
    });

    card.append(head, input);
    if (previewBox) card.appendChild(previewBox);
    return card;
  }

  async function handleImageUpload(file, slot, onSuccess) {
    const fd = new FormData();
    fd.append('slot', slot);
    fd.append('image', file);
    try {
      const data = await apiRequest('upload', { method: 'POST', body: fd });
      state.draftOverrides.images[slot] = data.path;
      updateDirtyState();
      renderSidebar();
      showToast(t('upload_success'));
      onSuccess(data.path);
    } catch (err) {
      showToast(t('upload_error'), true);
    }
  }

  function createImageCard(imgMeta) {
    const card = document.createElement('div');
    card.className = `image-card${isImageModified(imgMeta.slot) ? ' is-modified' : ''}`;

    const prevWrap = document.createElement('div');
    prevWrap.className = 'image-preview-wrap';
    const imgEl = document.createElement('img');
    imgEl.src = resolvePreviewSrc(getImageValue(imgMeta.slot));
    imgEl.alt = labelFor(imgMeta, 'label');
    prevWrap.appendChild(imgEl);

    const body = document.createElement('div');
    body.className = 'image-card-body';

    const title = document.createElement('div');
    title.className = 'image-card-title';
    title.textContent = labelFor(imgMeta, 'label');

    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = 'image/jpeg,image/png,image/webp';
    fileInput.hidden = true;

    const dropzone = document.createElement('div');
    dropzone.className = 'dropzone-area';
    dropzone.textContent = t('drop_hint');
    dropzone.addEventListener('click', () => fileInput.click());
    dropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropzone.classList.add('dragover');
    });
    dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzone.classList.remove('dragover');
      if (e.dataTransfer.files && e.dataTransfer.files[0]) {
        triggerUpload(e.dataTransfer.files[0]);
      }
    });

    const actions = document.createElement('div');
    actions.className = 'image-card-actions';

    const uploadBtn = document.createElement('button');
    uploadBtn.type = 'button';
    uploadBtn.className = 'btn-secondary btn-sm';
    uploadBtn.style.flex = '1';
    uploadBtn.textContent = `📷 ${t('upload_btn')}`;
    uploadBtn.addEventListener('click', () => fileInput.click());

    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'reset-mini-btn';
    resetBtn.textContent = '↺';
    resetBtn.title = t('reset_item');
    resetBtn.hidden = !isImageModified(imgMeta.slot);

    const triggerUpload = async (file) => {
      uploadBtn.disabled = true;
      uploadBtn.textContent = t('uploading_btn');
      await handleImageUpload(file, imgMeta.slot, (newPath) => {
        imgEl.src = resolvePreviewSrc(newPath);
        card.classList.add('is-modified');
        resetBtn.hidden = false;
      });
      uploadBtn.disabled = false;
      uploadBtn.textContent = `📷 ${t('upload_btn')}`;
    };

    fileInput.addEventListener('change', () => {
      if (fileInput.files && fileInput.files[0]) {
        triggerUpload(fileInput.files[0]);
      }
    });

    resetBtn.addEventListener('click', () => {
      delete state.draftOverrides.images[imgMeta.slot];
      imgEl.src = resolvePreviewSrc(imgMeta.defaultSrc);
      card.classList.remove('is-modified');
      resetBtn.hidden = true;
      updateDirtyState();
      renderSidebar();
    });

    actions.append(uploadBtn, resetBtn);
    body.append(title, dropzone, fileInput, actions);
    card.append(prevWrap, body);
    return card;
  }

  function renderCurrentSection() {
    const header = document.getElementById('sectionHeader');
    const body = document.getElementById('sectionBody');
    body.innerHTML = '';

    if (state.searchQuery.trim().length > 0) {
      renderSearchResults(header, body, state.searchQuery.trim().toLowerCase());
      return;
    }

    const sec = window.ADMIN_SCHEMA.sections.find(s => s.id === state.activeSection) || window.ADMIN_SCHEMA.sections[0];
    header.innerHTML = `
      <h2><span>${sec.icon}</span> <span>${labelFor(sec, 'title')}</span></h2>
      <p>${labelFor(sec, 'desc')}</p>
    `;

    if (sec.type === 'overview') {
      renderOverview(body);
      return;
    }
    if (sec.type === 'gallery') {
      renderGallerySection(sec, body);
      return;
    }
    if (sec.type === 'media') {
      renderMediaLibrary(body);
      return;
    }
    if (sec.type === 'security') {
      renderSecuritySection(body);
      return;
    }

    if (sec.imageSlots && sec.imageSlots.length) {
      const imgPanel = document.createElement('div');
      imgPanel.className = 'panel-card';
      imgPanel.innerHTML = `<div class="panel-card-title"><span>🖼️ ${labelFor({ labelFr: 'Images de cette section', labelDe: 'Bilder in diesem Bereich' }, 'label')}</span></div>`;
      const grid = document.createElement('div');
      grid.className = 'images-grid';
      sec.imageSlots.forEach(slot => {
        const meta = window.ADMIN_SCHEMA.images.find(i => i.slot === slot);
        if (meta) grid.appendChild(createImageCard(meta));
      });
      imgPanel.appendChild(grid);
      body.appendChild(imgPanel);
    }

    if (sec.kpis) {
      renderKpisBlock(sec.kpis, body);
    }

    if (sec.contactBlock) {
      renderContactBlock(body);
    }

    if (sec.groups) {
      sec.groups.forEach(group => {
        const panel = document.createElement('div');
        panel.className = 'panel-card';
        panel.innerHTML = `<div class="panel-card-title"><span>✏️ ${labelFor(group, 'title')}</span></div>`;
        const list = document.createElement('div');
        list.className = 'editor-fields-list';
        group.fields.forEach(fieldMeta => list.appendChild(createFieldCard(fieldMeta)));
        panel.appendChild(list);
        body.appendChild(panel);
      });
    }
  }

  function renderOverview(body) {
    const clean = normalizeOverrides(state.draftOverrides);
    const textMods = new Set([...Object.keys(clean.texts.de), ...Object.keys(clean.texts.ar)]).size;
    const imgMods = Object.keys(clean.images).length;
    const updatedLabel = clean.updatedAt ? new Date(clean.updatedAt).toLocaleString(state.uiLang === 'fr' ? 'fr-FR' : 'de-DE') : t('never_updated');

    const stats = document.createElement('div');
    stats.className = 'stats-grid';
    stats.innerHTML = `
      <div class="stat-card"><div class="stat-label">${t('stat_texts')}</div><div class="stat-val">${textMods}</div></div>
      <div class="stat-card"><div class="stat-label">${t('stat_images')}</div><div class="stat-val">${imgMods}</div></div>
      <div class="stat-card"><div class="stat-label">${t('stat_last_update')}</div><div class="stat-val" style="font-size:1.05rem;">${updatedLabel}</div></div>
    `;
    body.appendChild(stats);

    const guide = document.createElement('div');
    guide.className = 'panel-card';
    guide.innerHTML = `
      <div class="panel-card-title"><span>✨ ${t('guide_title')}</span></div>
      <div class="guide-list">
        <div class="guide-step">${t('guide_1')}</div>
        <div class="guide-step">${t('guide_2')}</div>
        <div class="guide-step">${t('guide_3')}</div>
      </div>
    `;
    body.appendChild(guide);

    const quickNav = document.createElement('div');
    quickNav.className = 'panel-card';
    quickNav.innerHTML = `<div class="panel-card-title"><span>🚀 ${state.uiLang === 'fr' ? 'Accès rapide' : 'Schnellzugriff'}</span></div>`;
    const grid = document.createElement('div');
    grid.className = 'grid-2';
    window.ADMIN_SCHEMA.sections.filter(s => s.id !== 'overview').forEach(sec => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn-ghost';
      btn.style.justifyContent = 'flex-start';
      btn.innerHTML = `<span style="font-size:1.15rem;">${sec.icon}</span> <span>${labelFor(sec, 'title')}</span>`;
      btn.addEventListener('click', () => {
        state.activeSection = sec.id;
        renderSidebar();
        renderCurrentSection();
      });
      grid.appendChild(btn);
    });
    quickNav.appendChild(grid);
    body.appendChild(quickNav);
  }

  function renderGallerySection(sec, body) {
    const hdrPanel = document.createElement('div');
    hdrPanel.className = 'panel-card';
    hdrPanel.innerHTML = `<div class="panel-card-title"><span>✏️ ${state.uiLang === 'fr' ? 'Titres généraux de la galerie' : 'Allgemeine Titel der Galerie'}</span></div>`;
    const hdrList = document.createElement('div');
    hdrList.className = 'editor-fields-list';
    sec.headerFields.forEach(f => hdrList.appendChild(createFieldCard(f)));
    hdrPanel.appendChild(hdrList);
    body.appendChild(hdrPanel);

    sec.cards.forEach(c => {
      const cardBox = document.createElement('div');
      cardBox.className = 'gallery-admin-card';
      const imgMeta = window.ADMIN_SCHEMA.images.find(i => i.slot === c.slot);
      if (imgMeta) cardBox.appendChild(createImageCard(imgMeta));

      const fieldsCol = document.createElement('div');
      fieldsCol.className = 'gallery-admin-fields';
      fieldsCol.appendChild(createFieldCard({ key: `gallery_badge_${c.key}`, labelFr: `Carte ${c.num} · Badge`, labelDe: `Karte ${c.num} · Badge` }));
      fieldsCol.appendChild(createFieldCard({ key: `gallery_title_${c.key}`, labelFr: `Carte ${c.num} · Titre`, labelDe: `Karte ${c.num} · Titel` }));
      fieldsCol.appendChild(createFieldCard({ key: `gallery_desc_${c.key}`, labelFr: `Carte ${c.num} · Description`, labelDe: `Karte ${c.num} · Beschreibung`, multiline: true, htmlHint: c.key === '19' }));
      if (c.extraKey) {
        fieldsCol.appendChild(createFieldCard({ key: c.extraKey, labelFr: `Carte ${c.num} · Bouton / Tag`, labelDe: `Karte ${c.num} · Button / Tag` }));
      }
      cardBox.appendChild(fieldsCol);
      body.appendChild(cardBox);
    });
  }

  function renderKpisBlock(kpis, body) {
    const panel = document.createElement('div');
    panel.className = 'panel-card';
    panel.innerHTML = `<div class="panel-card-title"><span>📊 ${state.uiLang === 'fr' ? 'Chiffres des compteurs' : 'Kennzahlen-Werte'}</span></div>`;
    const grid = document.createElement('div');
    grid.className = 'grid-2';

    kpis.forEach(k => {
      const wrap = document.createElement('div');
      wrap.className = 'field-group';
      const lbl = document.createElement('label');
      lbl.textContent = labelFor(k, 'label');
      const inp = document.createElement('input');
      inp.type = 'number';
      inp.value = state.draftOverrides.kpis[k.key] || k.defaultVal;
      inp.addEventListener('input', () => {
        if (!inp.value || inp.value === k.defaultVal) {
          delete state.draftOverrides.kpis[k.key];
        } else {
          state.draftOverrides.kpis[k.key] = inp.value;
        }
        updateDirtyState();
      });
      wrap.append(lbl, inp);
      grid.appendChild(wrap);
    });

    panel.appendChild(grid);
    body.appendChild(panel);
  }

  function renderContactBlock(body) {
    const panel = document.createElement('div');
    panel.className = 'panel-card';
    panel.innerHTML = `<div class="panel-card-title"><span>📞 ${t('contact_title')}</span></div>`;
    const grid = document.createElement('div');
    grid.className = 'grid-2';

    const fields = [
      { key: 'phone', label: t('phone_label'), def: '+49 176 83 09 21 58' },
      { key: 'email', label: t('email_contact_label'), def: 'info@jamalbouassiria.de' },
      { key: 'address', label: t('address_label'), def: 'Bultstraße 67, 28309 Bremen' }
    ];

    fields.forEach(f => {
      const wrap = document.createElement('div');
      wrap.className = 'field-group';
      const lbl = document.createElement('label');
      lbl.textContent = f.label;
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.value = state.draftOverrides.contact[f.key] || f.def;
      inp.addEventListener('input', () => {
        if (!inp.value.trim() || inp.value.trim() === f.def) {
          delete state.draftOverrides.contact[f.key];
        } else {
          state.draftOverrides.contact[f.key] = inp.value.trim();
        }
        updateDirtyState();
      });
      wrap.append(lbl, inp);
      grid.appendChild(wrap);
    });

    panel.appendChild(grid);
    body.appendChild(panel);
  }

  function renderMediaLibrary(body) {
    const filters = [
      { id: 'all', label: t('filter_all') },
      { id: 'hero', label: 'Hero & Logo' },
      { id: 'problem_about', label: 'Das Problem & Dr. Jamal' },
      { id: 'einblicke', label: 'Einblicke (18)' },
      { id: 'method_pillars', label: 'Methode & Säulen' },
      { id: 'content_reasons', label: 'Module & Vorteile' }
    ];

    const pills = document.createElement('div');
    pills.className = 'filter-pills';
    filters.forEach(f => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `filter-pill${state.mediaFilter === f.id ? ' active' : ''}`;
      btn.textContent = f.label;
      btn.addEventListener('click', () => {
        state.mediaFilter = f.id;
        renderCurrentSection();
      });
      pills.appendChild(btn);
    });
    body.appendChild(pills);

    const grid = document.createElement('div');
    grid.className = 'images-grid';
    window.ADMIN_SCHEMA.images
      .filter(img => state.mediaFilter === 'all' || img.section === state.mediaFilter)
      .forEach(img => grid.appendChild(createImageCard(img)));
    body.appendChild(grid);
  }

  function renderSecuritySection(body) {
    const pwPanel = document.createElement('div');
    pwPanel.className = 'panel-card';
    pwPanel.innerHTML = `
      <div class="panel-card-title"><span>🔐 ${t('security_title')}</span></div>
      <form id="changePwForm" class="login-form" style="max-width:440px;">
        <div class="field-group">
          <label for="curPw">${t('current_pw')}</label>
          <input id="curPw" type="password" required>
        </div>
        <div class="field-group">
          <label for="newPw">${t('new_pw')}</label>
          <input id="newPw" type="password" minlength="10" required>
        </div>
        <div class="field-group">
          <label for="confPw">${t('confirm_pw')}</label>
          <input id="confPw" type="password" minlength="10" required>
        </div>
        <button type="submit" class="btn-primary">${t('change_pw_btn')}</button>
      </form>
    `;
    body.appendChild(pwPanel);

    pwPanel.querySelector('#changePwForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const currentPassword = document.getElementById('curPw').value;
      const newPassword = document.getElementById('newPw').value;
      const conf = document.getElementById('confPw').value;
      if (newPassword.length < 10) {
        showToast(t('pw_too_short_10'), true);
        return;
      }
      if (newPassword !== conf) {
        showToast(t('pw_mismatch'), true);
        return;
      }
      try {
        const res = await apiRequest('change_password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ currentPassword, newPassword })
        });
        if (res.token) state.authToken = res.token;
        if (res.csrfToken) state.csrfToken = res.csrfToken;
        e.target.reset();
        showToast(t('pw_updated'));
      } catch (err) {
        showToast(err.message, true);
      }
    });

    const backupPanel = document.createElement('div');
    backupPanel.className = 'panel-card';
    backupPanel.innerHTML = `<div class="panel-card-title"><span>💾 ${t('backup_title')}</span></div>`;
    const btnRow = document.createElement('div');
    btnRow.style.display = 'flex';
    btnRow.style.flexWrap = 'wrap';
    btnRow.style.gap = '0.75rem';

    const expBtn = document.createElement('button');
    expBtn.type = 'button';
    expBtn.className = 'btn-secondary';
    expBtn.textContent = `⬇️ ${t('export_btn')}`;
    expBtn.addEventListener('click', () => {
      const blob = new Blob([JSON.stringify(normalizeOverrides(state.draftOverrides), null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `coaching-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
    });

    const impInput = document.createElement('input');
    impInput.type = 'file';
    impInput.accept = 'application/json';
    impInput.hidden = true;
    const impBtn = document.createElement('button');
    impBtn.type = 'button';
    impBtn.className = 'btn-ghost';
    impBtn.textContent = `⬆️ ${t('import_btn')}`;
    impBtn.addEventListener('click', () => impInput.click());
    impInput.addEventListener('change', () => {
      const file = impInput.files && impInput.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const parsed = JSON.parse(String(reader.result || ''));
          state.draftOverrides = normalizeOverrides(parsed);
          updateDirtyState();
          renderSidebar();
          showToast(t('upload_success'));
        } catch {
          showToast('Invalid JSON backup', true);
        }
      };
      reader.readAsText(file);
    });

    const resetAllBtn = document.createElement('button');
    resetAllBtn.type = 'button';
    resetAllBtn.className = 'btn-danger';
    resetAllBtn.textContent = `↺ ${t('reset_all_btn')}`;
    resetAllBtn.addEventListener('click', () => {
      if (!confirm(t('reset_all_confirm'))) return;
      state.draftOverrides = emptyOverrides();
      updateDirtyState();
      renderSidebar();
    });

    btnRow.append(expBtn, impBtn, impInput, resetAllBtn);
    backupPanel.appendChild(btnRow);
    body.appendChild(backupPanel);
  }

  function renderSearchResults(header, body, q) {
    header.innerHTML = '';
    const h2 = document.createElement('h2');
    h2.textContent = `🔍 "${q}"`;
    const p = document.createElement('p');
    p.textContent = t('search_placeholder');
    header.append(h2, p);
    const matchedFields = [];
    window.ADMIN_SCHEMA.sections.forEach(sec => {
      if (sec.groups) {
        sec.groups.forEach(g => g.fields.forEach(f => matchedFields.push(f)));
      }
      if (sec.headerFields) sec.headerFields.forEach(f => matchedFields.push(f));
      if (sec.cards) {
        sec.cards.forEach(c => {
          matchedFields.push({ key: `gallery_badge_${c.key}`, labelFr: `Einblicke ${c.num} · Badge`, labelDe: `Einblicke ${c.num} · Badge` });
          matchedFields.push({ key: `gallery_title_${c.key}`, labelFr: `Einblicke ${c.num} · Titre`, labelDe: `Einblicke ${c.num} · Titel` });
          matchedFields.push({ key: `gallery_desc_${c.key}`, labelFr: `Einblicke ${c.num} · Description`, labelDe: `Einblicke ${c.num} · Beschreibung`, multiline: true });
        });
      }
    });

    const foundFields = matchedFields.filter(f => {
      const lbl = labelFor(f, 'label').toLowerCase();
      const deVal = getTextValue('de', f.key).toLowerCase();
      const arVal = getTextValue('ar', f.key).toLowerCase();
      return lbl.includes(q) || deVal.includes(q) || arVal.includes(q);
    });

    const foundImages = window.ADMIN_SCHEMA.images.filter(img => labelFor(img, 'label').toLowerCase().includes(q));

    if (!foundFields.length && !foundImages.length) {
      body.innerHTML = `<div class="panel-card"><p style="color:var(--text-muted);">${t('no_results')}</p></div>`;
      return;
    }

    if (foundImages.length) {
      const imgPanel = document.createElement('div');
      imgPanel.className = 'panel-card';
      const grid = document.createElement('div');
      grid.className = 'images-grid';
      foundImages.forEach(i => grid.appendChild(createImageCard(i)));
      imgPanel.appendChild(grid);
      body.appendChild(imgPanel);
    }

    if (foundFields.length) {
      const txtPanel = document.createElement('div');
      txtPanel.className = 'panel-card';
      const list = document.createElement('div');
      list.className = 'editor-fields-list';
      foundFields.forEach(f => list.appendChild(createFieldCard(f)));
      txtPanel.appendChild(list);
      body.appendChild(txtPanel);
    }
  }

  async function loadInitialData() {
    const [defRes, contentRes] = await Promise.all([
      fetch('default-i18n.json?v=1').then(r => r.json()),
      apiRequest('content')
    ]);
    state.defaultI18n = defRes;
    state.savedOverrides = normalizeOverrides(contentRes.overrides);
    state.draftOverrides = deepClone(state.savedOverrides);
    showDashboard();
  }

  async function bootstrap() {
    applyUiLanguage();

    document.querySelectorAll('.ui-lang-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        state.uiLang = btn.getAttribute('data-ui-lang') || 'fr';
        applyUiLanguage();
      });
    });

    document.getElementById('toggleLoginPw').addEventListener('click', () => {
      const pw = document.getElementById('loginPassword');
      pw.type = pw.type === 'password' ? 'text' : 'password';
    });

    const toggleSetupPw = document.getElementById('toggleSetupPw');
    if (toggleSetupPw) {
      toggleSetupPw.addEventListener('click', () => {
        const pw = document.getElementById('setupPassword');
        pw.type = pw.type === 'password' ? 'text' : 'password';
      });
    }

    document.getElementById('mobileSidebarBtn').addEventListener('click', () => {
      document.getElementById('adminSidebar').classList.toggle('open');
      document.getElementById('sidebarOverlay').hidden = !document.getElementById('adminSidebar').classList.contains('open');
    });
    document.getElementById('sidebarOverlay').addEventListener('click', closeMobileSidebar);

    document.getElementById('globalSearchInput').addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      renderCurrentSection();
    });

    document.getElementById('discardChangesBtn').addEventListener('click', () => {
      state.draftOverrides = deepClone(state.savedOverrides);
      updateDirtyState();
      renderSidebar();
      renderCurrentSection();
    });

    document.getElementById('saveChangesBtn').addEventListener('click', async () => {
      const btn = document.getElementById('saveChangesBtn');
      btn.disabled = true;
      btn.textContent = t('saving_btn');
      try {
        const payload = normalizeOverrides(state.draftOverrides);
        const res = await apiRequest('save', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        state.savedOverrides = normalizeOverrides(res.overrides);
        state.draftOverrides = deepClone(state.savedOverrides);
        updateDirtyState();
        renderSidebar();
        if (state.activeSection === 'overview') renderCurrentSection();
        showToast(t('saved_toast'));
      } catch (err) {
        showToast(err.message, true);
      } finally {
        btn.disabled = false;
        btn.innerHTML = `💾 <span data-ui="save_btn">${t('save_btn')}</span>`;
      }
    });

    document.getElementById('logoutBtn').addEventListener('click', async () => {
      await apiRequest('logout', { method: 'POST' }).catch(() => {});
      state.authToken = '';
      state.csrfToken = '';
      showLogin(false);
    });

    const setupForm = document.getElementById('setupForm');
    if (setupForm) {
      setupForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const errBox = document.getElementById('setupError');
        const btn = document.getElementById('setupSubmitBtn');
        const email = document.getElementById('setupEmail').value;
        const password = document.getElementById('setupPassword').value;
        const confirmPw = document.getElementById('setupConfirmPassword').value;
        errBox.hidden = true;

        if (password.length < 10) {
          errBox.textContent = t('pw_too_short_10');
          errBox.hidden = false;
          return;
        }
        if (password !== confirmPw) {
          errBox.textContent = t('pw_mismatch');
          errBox.hidden = false;
          return;
        }

        btn.disabled = true;
        try {
          const res = await apiRequest('setup', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, password })
          });
          state.authToken = res.token || '';
          state.csrfToken = res.csrfToken || '';
          await loadInitialData();
        } catch (err) {
          errBox.textContent = err.message === 'password_too_short' ? t('pw_too_short_10') : err.message;
          errBox.hidden = false;
        } finally {
          btn.disabled = false;
        }
      });
    }

    document.getElementById('loginForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errBox = document.getElementById('loginError');
      const btn = document.getElementById('loginSubmitBtn');
      errBox.hidden = true;
      btn.disabled = true;
      try {
        const res = await apiRequest('login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: document.getElementById('loginEmail').value,
            password: document.getElementById('loginPassword').value
          })
        });
        state.authToken = res.token || '';
        state.csrfToken = res.csrfToken || '';
        await loadInitialData();
      } catch (err) {
        if (err.status === 429 || err.message === 'rate_limited') {
          errBox.textContent = t('rate_limited_msg');
        } else {
          errBox.textContent = t('login_error');
        }
        errBox.hidden = false;
      } finally {
        btn.disabled = false;
      }
    });

    try {
      const sess = await apiRequest('session');
      if (sess.authenticated) {
        state.csrfToken = sess.csrfToken || '';
        await loadInitialData();
      } else {
        showLogin(Boolean(sess.setupRequired));
      }
    } catch {
      showLogin(false);
    }
  }

  document.addEventListener('DOMContentLoaded', bootstrap);
})();
