'use strict';
let uploadTargetBeanId = null;
let lightboxState = null;

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error('无法读取本地图片文件'));
    r.readAsDataURL(file);
  });
}

function drawToJpeg(source, w, h) {
  const scale = Math.min(1, 1280 / Math.max(w, h));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  let out = canvas.toDataURL('image/jpeg', 0.82);
  if (out.length > 900_000) out = canvas.toDataURL('image/jpeg', 0.65);
  if (out.length > 1_200_000) out = canvas.toDataURL('image/jpeg', 0.45);
  return out;
}

async function compressImage(file) {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(file);
      try { return drawToJpeg(bmp, bmp.width, bmp.height); }
      finally { bmp.close(); }
    } catch {}
  }
  const rawUrl = await fileToDataUrl(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error('图片解码失败'));
      i.src = rawUrl;
    });
    return drawToJpeg(img, img.naturalWidth || img.width, img.naturalHeight || img.height);
  } catch {
    if (file.size <= 950_000 && /^data:image\/(jpeg|jpg|png|webp);base64,/i.test(rawUrl)) {
      return rawUrl;
    }
    throw new Error('当前图片格式暂无法解析，请用手机直接拍照或选 JPG/PNG 图片');
  }
}

$('bean-scan-btn').addEventListener('click', () => {
  uploadTargetBeanId = null;
  $('bean-file').value = '';
  $('bean-file').click();
});

$('bean-file').addEventListener('change', async () => {
  const file = $('bean-file').files[0];
  if (!file) return;
  const btn = $('bean-scan-btn');
  btn.disabled = true;
  toast('正在压缩并上传豆卡...');
  try {
    const dataUrl = await compressImage(file);
    if (uploadTargetBeanId) {
      await api(`/api/beans/${uploadTargetBeanId}`, {image_data: dataUrl});
      toast('已更新豆卡，AI 正在重新识别...');
    } else {
      await api('/api/beans', {image_data: dataUrl, active: true});
      toast('豆卡已上传，AI 正在识卡并生成配方...');
    }
    pollDelayMs = 4000;
    await forceRefresh();
    renderBeans();
  } catch (error) { toast(error.message); }
  finally { uploadTargetBeanId = null; btn.disabled = false; }
});

function renderAdvisor(adv) {
  const card = $('advisor-card');
  if (!beanList.length || !adv || !adv.pick_today) { card.hidden = true; return; }
  card.hidden = false;
  $('advisor-pick').textContent = `今日优先：${adv.pick_today}`;
  $('advisor-reason').textContent = adv.reason || '';
  $('advisor-leftover').textContent = adv.leftover_plan || '';
  const st = $('advisor-status');
  if (st) st.textContent = adv.updated_ms ? `自动同步 · ${date(adv.updated_ms)}` : '自动同步';
}

function openPairLightbox(pair, showAlt) {
  lightboxState = {pair, showAlt: Boolean(showAlt && pair.altUrl)};
  const showingAlt = lightboxState.showAlt;
  $('lightbox-img').src = showingAlt ? pair.altUrl : pair.url;
  $('lightbox-caption').textContent = showingAlt ? pair.altCaption : pair.caption;
  const both = Boolean(pair.url && pair.altUrl);
  $('lightbox-switch').hidden = !both;
  if (both) $('lightbox-switch').textContent = showingAlt ? pair.toMain : pair.toAlt;
  const actBox = $('lightbox-actions');
  if (actBox) {
    actBox.replaceChildren();
    const acts = Array.isArray(pair.actions) ? pair.actions : [];
    actBox.hidden = !acts.length;
    for (const a of acts) {
      const b = element('button', 'lightbox-act-btn', a.label);
      b.type = 'button';
      b.addEventListener('click', () => { $('lightbox').hidden = true; a.onClick(); });
      actBox.append(b);
    }
  }
  $('lightbox-bar').hidden = false;
  $('lightbox').hidden = false;
}
function openLightbox(bean, mode) {
  const actions = [
    {
      label: bean.has_image ? '换图' : '拍卡',
      onClick: () => { uploadTargetBeanId = bean.id; $('bean-file').value = ''; $('bean-file').click(); },
    },
  ];
  if (bean.art_status !== 'pending') {
    actions.push({
      label: bean.has_art ? '重绘插画' : '绘插画',
      onClick: async () => {
        try { await api(`/api/beans/${bean.id}/illustrate`, {}); toast('开始研判风味并绘制手绘插画...'); pollDelayMs = 4000; await forceRefresh(); renderBeans(); }
        catch (err) { toast(err.message); }
      },
    });
  }
  openPairLightbox({
    url: bean.art_url || bean.image_url,
    caption: bean.art_url ? (bean.art_summary || '手绘风味插画') : '豆卡原图',
    altUrl: bean.art_url && bean.image_url ? bean.image_url : null,
    altCaption: '豆卡原图',
    toAlt: '看原图',
    toMain: '看插画',
    actions,
  }, mode === 'orig' && bean.art_url && bean.image_url);
}
$('lightbox').addEventListener('click', () => { $('lightbox').hidden = true; });
$('lightbox-bar').addEventListener('click', e => e.stopPropagation());
$('lightbox-switch').addEventListener('click', () => {
  if (!lightboxState) return;
  openPairLightbox(lightboxState.pair, !lightboxState.showAlt);
});

let weightEditBeanId = null;
function closeWeightSheet() {
  const bd = $('weight-sheet-backdrop');
  if (!bd) return;
  bd.hidden = true;
  bd.setAttribute('aria-hidden', 'true');
  weightEditBeanId = null;
}
function openWeightSheet(bean) {
  const bd = $('weight-sheet-backdrop'), inp = $('weight-input'), title = $('weight-sheet-title');
  if (!bd || !inp) return;
  weightEditBeanId = bean.id;
  if (title) title.textContent = `${bean.name || '豆子'} · 整袋净重`;
  inp.value = bean.weight_g != null ? String(bean.weight_g) : '';
  bd.hidden = false;
  bd.setAttribute('aria-hidden', 'false');
  setTimeout(() => { try { inp.focus({preventScroll: true}); inp.select(); } catch { inp.focus(); } }, 40);
}
if ($('weight-form')) {
  $('weight-sheet-close').addEventListener('click', closeWeightSheet);
  $('weight-sheet-backdrop').addEventListener('click', ev => { if (ev.target === $('weight-sheet-backdrop')) closeWeightSheet(); });
  $('weight-form').addEventListener('submit', async ev => {
    ev.preventDefault();
    if (!weightEditBeanId) return;
    const raw = ($('weight-input').value || '').trim();
    const val = raw === '' ? null : Number(raw);
    if (val !== null && (!Number.isFinite(val) || val <= 0 || val > 5000)) { toast('请输入 1–5000 之间的克数'); return; }
    const btn = $('weight-save-btn');
    btn.disabled = true;
    try {
      await api(`/api/beans/${weightEditBeanId}`, {weight_g: val});
      closeWeightSheet();
      toast('库存克重已更新');
      await forceRefresh();
      renderBeans();
    } catch (err) { toast(err.message); }
    finally { btn.disabled = false; }
  });
}

function tinyIcon(kind) {
  const s = document.createElementNS(SVG_NS, 'svg');
  s.setAttribute('class', 'ic');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('aria-hidden', 'true');
  if (kind === 'pencil') {
    for (const d of ['M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z', 'M15 5l4 4']) {
      const p = document.createElementNS(SVG_NS, 'path'); p.setAttribute('d', d); s.append(p);
    }
  } else if (kind === 'refresh') {
    const p = document.createElementNS(SVG_NS, 'path'); p.setAttribute('d', 'M21 12a9 9 0 1 1-2.64-6.36'); s.append(p);
    const pl = document.createElementNS(SVG_NS, 'polyline'); pl.setAttribute('points', '21 3 21 9 15 9'); s.append(pl);
  }
  return s;
}

function renderBeans() {
  renderAdvisor(cachedAdvisor);
  const container = $('bean-list');
  container.replaceChildren();
  $('bean-empty').hidden = beanList.length > 0;
  for (const b of beanList) {
    const card = element('article', 'bean-card' + (b.active ? ' active' : ''));
    const head = element('div', 'bean-head');
    const showingArt = Boolean(b.has_art && (b.show_art || !b.has_image));
    const displayUrl = showingArt ? b.art_url : b.image_url;
    const media = element('div', 'bean-media');
    if (displayUrl) {
      const img = element('img', 'bean-thumb');
      img.src = displayUrl; img.alt = b.name; img.loading = b.active ? 'eager' : 'lazy'; img.decoding = 'async';
      img.addEventListener('click', () => openLightbox(b, showingArt ? 'art' : 'orig'));
      media.append(img);
      if (b.has_image && b.has_art) {
        const tog = element('div', 'media-toggle');
        for (const [isArtMode, label] of [[true, '插画'], [false, '原图']]) {
          const tb = document.createElement('button');
          tb.type = 'button'; tb.textContent = label;
          tb.setAttribute('aria-pressed', String(showingArt === isArtMode));
          tb.addEventListener('click', async () => {
            if (showingArt === isArtMode) return;
            b.show_art = isArtMode; renderBeans();
            try { await api(`/api/beans/${b.id}`, {show_art: isArtMode}); }
            catch (err) { toast(err.message); }
          });
          tog.append(tb);
        }
        media.append(tog);
      }
    } else {
      const emptyThumb = element('button', 'bean-thumb bean-thumb-empty');
      emptyThumb.type = 'button';
      emptyThumb.setAttribute('aria-label', '上传豆卡照片');
      emptyThumb.append(svgIcon('camera', false));
      emptyThumb.addEventListener('click', () => { uploadTargetBeanId = b.id; $('bean-file').value = ''; $('bean-file').click(); });
      media.append(emptyThumb);
    }
    head.append(media);

    const info = element('div', 'bean-info');
    const topRow = element('div', 'bean-top-row');
    const titleWrap = document.createElement('div');
    titleWrap.append(element('h3', 'bean-name', b.name || `豆子 #${b.id}`));
    if (b.roaster) titleWrap.append(element('p', 'bean-roaster', b.roaster));
    topRow.append(titleWrap);
    if (b.active) {
      topRow.append(element('span', 'bean-active-tag', '正在喝'));
    } else {
      const actBtn = element('button', 'bean-set-active-btn', '设为正在喝');
      actBtn.type = 'button';
      actBtn.addEventListener('click', async () => {
        try { await api(`/api/beans/${b.id}/activate`, {}); toast(`已将「${b.name}」设为正在喝`); await forceRefresh(); renderBeans(); }
        catch (err) { toast(err.message); }
      });
      topRow.append(actBtn);
    }
    info.append(topRow);

    const tagVals = [b.origin, b.variety, b.process, b.roast_level, b.roast_date ? `烘于 ${b.roast_date}` : '', b.brew_count ? `已冲 ${b.brew_count} 杯` : ''].filter(Boolean);
    if (tagVals.length || b.freshness_label) {
      const tags = element('div', 'bean-tags');
      if (b.freshness_label) tags.append(element('span', 'bean-fresh' + (b.freshness_stage === 'declining' ? ' warn' : ''), b.freshness_label));
      for (const t of tagVals) tags.append(element('span', 'bean-tag', t));
      info.append(tags);
    }
    if (b.card_hint) info.append(element('p', 'bean-hint', b.card_hint));
    if (b.notes) info.append(element('p', 'bean-flavors', b.notes));

    const stock = element('div', 'bean-stock');
    const row = element('div', 'bean-stock-row');
    const leftStock = element('span', 'bean-stock-main');
    const editBtn = element('button', 'bean-wt-edit');
    editBtn.type = 'button';
    editBtn.setAttribute('aria-label', '修改整袋净重');
    editBtn.title = '修改整袋净重';
    editBtn.append(tinyIcon('pencil'));
    editBtn.addEventListener('click', () => openWeightSheet(b));
    if (b.weight_g) {
      const pct = Math.max(0, Math.min(100, (b.remaining_g / b.weight_g) * 100));
      const low = b.remaining_g <= 35;
      const cupTag = b.remaining_cups == null ? '' : (b.remaining_cups > 0 ? ` · 约 ${b.remaining_cups} 杯` : (b.remaining_g > 0 ? ' · 零头豆' : ' · 已喝完'));
      leftStock.append(element('span', low ? 'bean-stock-low' : '', `剩 ${b.remaining_g}g / ${b.weight_g}g` + cupTag), editBtn);
      row.append(leftStock, element('span', '', `已用 ${b.used_g}g`));
      const bar = element('div', 'stock-bar');
      const fill = element('div', 'stock-fill' + (low ? ' low' : ''));
      fill.style.width = `${pct.toFixed(0)}%`;
      bar.append(fill);
      stock.append(row, bar);
    } else {
      leftStock.append(element('span', 'muted-sm', '未记整袋克重'), editBtn);
      row.append(leftStock);
      stock.append(row);
    }
    info.append(stock);
    head.append(info);
    card.append(head);

    if (b.ai_status === 'pending') {
      const p = element('div', 'ai-pending');
      p.append(element('span', 'ai-spinner'), element('span', '', '正在识别豆卡并生成专属冲煮配方...'));
      card.append(p);
    } else if (b.ai_status === 'error') {
      card.append(element('p', 'ai-error', '识别失败：' + (b.ai_error || '请重试')));
    }
    if (b.art_status === 'pending') {
      const p = element('div', 'ai-pending');
      p.append(element('span', 'ai-spinner'), element('span', '', '正在绘制手绘风味插画（约 25 秒）...'));
      card.append(p);
    } else if (b.art_status === 'error') {
      card.append(element('p', 'ai-error', '插画绘制失败：' + (b.art_error || '请点大图重试')));
    }
    if (b.ai_status !== 'pending' && b.recipe) {
      const r = b.recipe, box = element('div', 'bean-recipe'), grid = element('div', 'bean-recipe-grid');
      const rHead = element('div', 'bean-recipe-head');
      rHead.append(element('span', 'ai-next-label', b.recipe_note ? '当前推荐配方' : '起始冲煮配方'));
      const recalBtn = element('button', 'icon-btn recipe-rerun-btn');
      recalBtn.type = 'button';
      recalBtn.setAttribute('aria-label', '重新生成推荐配方');
      recalBtn.title = '重新生成推荐配方';
      recalBtn.append(tinyIcon('refresh'));
      recalBtn.addEventListener('click', async () => {
        recalBtn.disabled = true;
        try { await api(`/api/beans/${b.id}/analyze`, {}); toast('正在重新生成推荐配方...'); pollDelayMs = 4000; await forceRefresh(); renderBeans(); }
        catch (err) { toast(err.message); recalBtn.disabled = false; }
      });
      rHead.append(recalBtn);
      box.append(rHead);
      if (b.recipe_note) box.append(element('p', 'bean-evolve-note', b.recipe_note));
      for (const [k, v] of [['粉量', r.dose_g && `${r.dose_g}g`], ['水量', r.water_g && `${r.water_g}g`], ['比例', r.ratio], ['水温', r.temp_c], ['时长', r.target_time], ['粗细', r.grind]]) {
        if (!v) continue;
        const sp = document.createElement('span');
        sp.append(element('b', '', v), document.createTextNode(' ' + k));
        grid.append(sp);
      }
      box.append(grid);
      if (r.steps?.length) {
        const ol = document.createElement('ol');
        for (const s of r.steps) ol.append(element('li', '', s));
        box.append(ol);
      }
      if (r.tip) box.append(element('p', 'bean-tip', r.tip));
      card.append(box);
    } else if (b.ai_status !== 'pending' && !b.recipe) {
      const retry = element('button', 'quiet-btn copy-btn', '生成推荐配方');
      retry.type = 'button';
      retry.addEventListener('click', async () => {
        try { await api(`/api/beans/${b.id}/analyze`, {}); toast('正在识别豆卡并生成配方...'); pollDelayMs = 4000; await forceRefresh(); renderBeans(); }
        catch (err) { toast(err.message); }
      });
      card.append(retry);
    }

    container.append(card);
  }
}

function buildThreadFoldBar(rootId, replies) {
  const bar = element('button', 'thread-fold-bar');
  bar.type = 'button';
  const last = replies[replies.length - 1];
  const preview = ((last?.content || '').trim() || (last?.has_image ? '[照片]' : '')).slice(0, 28);
  const who = last?.author ? `${last.author}：` : '';
  const left = element('span', 'thread-fold-text');
  left.append(element('strong', '', `展开 ${replies.length} 条追问`), element('span', 'thread-fold-snip', preview ? ` · ${who}${preview}` : ''));
  const chev = document.createElementNS(SVG_NS, 'svg');
  chev.setAttribute('class', 'ic thread-fold-chev');
  chev.setAttribute('viewBox', '0 0 24 24');
  chev.setAttribute('aria-hidden', 'true');
  const pl = document.createElementNS(SVG_NS, 'polyline');
  pl.setAttribute('points', '6 9 12 15 18 9');
  chev.append(pl);
  bar.append(left, chev);
  bar.addEventListener('click', () => {
    expandedThreads.add(rootId);
    renderComments(current?.comments || []);
  });
  return bar;
}

function buildThreadReplyBox(rootId) {
  const wrap = element('div', 'thread-reply-wrap');
  const form = element('form', 'thread-reply-form');
  const fileInp = document.createElement('input');
  fileInp.type = 'file'; fileInp.accept = 'image/*'; fileInp.hidden = true;
  const inp = element('input', 'thread-reply-input');
  inp.maxLength = 500;
  inp.placeholder = '接着聊或传图问 Leon...';
  inp.setAttribute('aria-label', '回复这条品鉴');
  inp.value = activeThreadReply.draft || '';
  inp.addEventListener('input', () => { activeThreadReply.draft = inp.value; });
  const photoBtn = element('button', 'icon-btn thread-photo-btn' + (activeThreadReply.photo ? ' has-photo' : ''));
  photoBtn.type = 'button'; photoBtn.setAttribute('aria-label', '上传照片');
  photoBtn.append(svgIcon('camera', false));
  photoBtn.addEventListener('click', () => { fileInp.value = ''; fileInp.click(); });
  const sendBtn = element('button', 'send-btn thread-send-btn');
  sendBtn.type = 'submit'; sendBtn.setAttribute('aria-label', '发送回复');
  sendBtn.append(svgIcon('send', false));

  const preview = element('div', 'comment-preview thread-preview');
  const pImg = document.createElement('img');
  pImg.alt = '待上传缩略图';
  const pTxt = element('span', '', '已附照片 · 点发送让 Leon 看图');
  const pClear = element('button', 'icon-btn preview-clear');
  pClear.type = 'button'; pClear.setAttribute('aria-label', '移除照片');
  const xSvg = document.createElementNS(SVG_NS, 'svg');
  xSvg.setAttribute('class', 'ic'); xSvg.setAttribute('viewBox', '0 0 24 24'); xSvg.setAttribute('aria-hidden', 'true');
  for (const [x1, y1, x2, y2] of [[18, 6, 6, 18], [6, 6, 18, 18]]) {
    const ln = document.createElementNS(SVG_NS, 'line');
    ln.setAttribute('x1', x1); ln.setAttribute('y1', y1); ln.setAttribute('x2', x2); ln.setAttribute('y2', y2);
    xSvg.append(ln);
  }
  pClear.append(xSvg);
  pClear.addEventListener('click', () => {
    activeThreadReply.photo = null;
    fileInp.value = '';
    preview.hidden = true;
    photoBtn.classList.remove('has-photo');
  });
  preview.append(pImg, pTxt, pClear);
  if (activeThreadReply.photo) { pImg.src = activeThreadReply.photo; preview.hidden = false; }
  else { preview.hidden = true; }

  fileInp.addEventListener('change', async () => {
    const f = fileInp.files[0]; if (!f) return;
    photoBtn.disabled = true;
    preview.hidden = false;
    pImg.hidden = true;
    pTxt.textContent = '正在处理照片...';
    try {
      activeThreadReply.photo = await compressImage(f);
      pImg.src = activeThreadReply.photo;
      pImg.hidden = false;
      pTxt.textContent = '已附照片 · 点发送让 Leon 看图';
      photoBtn.classList.add('has-photo');
    } catch (err) {
      activeThreadReply.photo = null;
      preview.hidden = true;
      photoBtn.classList.remove('has-photo');
      toast(err.message);
    } finally { photoBtn.disabled = false; }
  });

  form.addEventListener('submit', e => { e.preventDefault(); submitThreadReply(rootId, inp, sendBtn); });
  form.append(fileInp, inp, photoBtn, sendBtn);
  wrap.append(form, preview);
  return {wrap, inp};
}

function applyGuestProfile(prof) {
  if (!prof || typeof prof !== 'object') return;
  guestInfo = {...guestInfo, ...prof};
  guestName = guestInfo.name || guestName;
  if (guestInfo.client_id) {
    try { localStorage.setItem(GUEST_ID_KEY, guestInfo.client_id); } catch {}
  }
  if (guestInfo.custom && guestInfo.name) {
    try { localStorage.setItem(AUTHOR_KEY, guestInfo.name); } catch {}
  }
  const lbl = $('guest-label'), btn = $('guest-btn');
  if (lbl) lbl.textContent = guestName;
  if (btn) {
    btn.classList.toggle('named', Boolean(guestInfo.custom));
    btn.title = guestInfo.custom ? `当前昵称：${guestName}（点此修改）` : '点此设置我的昵称';
  }
}

function closeGuestSheet() {
  const bd = $('guest-sheet-backdrop');
  if (!bd) return;
  bd.hidden = true;
  bd.setAttribute('aria-hidden', 'true');
}

function openGuestSheet() {
  const bd = $('guest-sheet-backdrop'), inp = $('guest-nick-input');
  if (!bd || !inp) return;
  inp.value = guestInfo.custom ? guestInfo.name : '';
  inp.placeholder = guestInfo.ip_name ? `当前默认：${guestInfo.ip_name}` : '例如：阿明、Helena';
  const box = $('guest-claim-box'), list = $('guest-claim-list');
  const legacy = Array.isArray(guestInfo.claimable_legacy) ? guestInfo.claimable_legacy : [];
  if (box && list) {
    list.replaceChildren();
    if (legacy.length) {
      box.hidden = false;
      for (const item of legacy) {
        const lbl = element('label', 'guest-claim-chip');
        const chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.value = item.author;
        chk.checked = item.author === guestInfo.ip_name;
        lbl.append(chk, element('span', '', `${item.author} · ${item.count}条`));
        list.append(lbl);
      }
    } else {
      box.hidden = true;
    }
  }
  bd.hidden = false;
  bd.setAttribute('aria-hidden', 'false');
  setTimeout(() => { try { inp.focus({preventScroll: true}); } catch { inp.focus(); } }, 40);
}

if ($('guest-btn')) {
  $('guest-btn').addEventListener('click', openGuestSheet);
  $('guest-sheet-close').addEventListener('click', closeGuestSheet);
  $('guest-sheet-backdrop').addEventListener('click', ev => { if (ev.target === $('guest-sheet-backdrop')) closeGuestSheet(); });
  $('guest-form').addEventListener('submit', async ev => {
    ev.preventDefault();
    const btn = $('guest-save-btn');
    const nickname = ($('guest-nick-input').value || '').trim();
    const claimAuthors = [...document.querySelectorAll('#guest-claim-list input:checked')].map(el => el.value);
    btn.disabled = true;
    try {
      const prof = await api('/api/guest', {
        nickname,
        claim_comment_ids: [...myCommentIds],
        claim_legacy_authors: claimAuthors,
      });
      applyGuestProfile(prof);
      closeGuestSheet();
      const n = Number(prof.updated_comments || 0);
      toast(nickname ? (n > 0 ? `昵称已设为「${prof.name}」，归并了 ${n} 条历史记录` : `昵称已设为「${prof.name}」`) : `已恢复默认名称「${prof.name}」`);
      await forceRefresh();
    } catch (err) {
      toast(err.message);
    } finally {
      btn.disabled = false;
    }
  });
}

(async () => {
  const fragment = new URLSearchParams(location.hash.slice(1));
  const key = fragment.get('key');
  if (key) {
    history.replaceState(null, '', location.pathname);
    try { await login(key); return; }
    catch (error) { showLogin(); $('login-error').textContent = error.message; return; }
  }
  await bootstrapLoad();
})();
