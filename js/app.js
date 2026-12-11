import { load, save, emptyState, addWord, updateWord, deleteWord, findDuplicate, touchSettings } from './store.js';
import { dayKey, startSession, answerCurrent, currentWord, closeStaleSession, sessionStats, checkAnswerDetail, answerTargets } from './exam.js';
import { parseBulk, serialize, parseBackup, mergeState } from './io.js';
import { loadSyncConfig, saveSyncConfig, clearSyncConfig, isConnected, pairDevice, issuePairCode, syncOnce } from './sync.js';

let state = load();
let revealed = false; // 当前卡片是否已显示答案
let verdict = null;   // 输入作答模式的判定结果：true 答对 / false 答错
let typedAnswer = { kana: '', kanji: '' }; // 用户本次提交的输入，用于答错后的对照
let verdictDetail = null;                  // { kanaOk, kanjiOk }，同上
const wordsUI = { query: '', filter: 'all', bulkOpen: false };

const view = document.getElementById('view');
const TABS = ['exam', 'words', 'history', 'settings'];

function persist() {
  try {
    save(state);
  } catch (e) {
    toast('保存失败：' + e.message);
  }
  scheduleSync();
}

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const byId = id => state.words.find(w => w.id === id);
const kanaOf = w => (w.kana && w.kana !== w.kanji ? w.kana : '');

let toastTimer;
function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
}

/* ---------- 同步 ---------- */

let syncConfig = loadSyncConfig();
let syncStatus = { state: 'idle', message: '' };
let syncTimer = null;
let syncing = false;

const clock = ts => {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

function syncStatusText() {
  if (!isConnected(syncConfig)) return '未连接服务器';
  if (syncStatus.state === 'syncing') return '正在同步…';
  if (syncStatus.state === 'error') return '同步失败：' + syncStatus.message;
  if (syncConfig.lastSyncedAt) return `上次同步 ${clock(syncConfig.lastSyncedAt)}`;
  return '已连接，尚未同步';
}

function updateSyncStatus() {
  const el = document.getElementById('sync-status');
  if (el) el.textContent = syncStatusText();
}

// 同步拉到远端数据后，刷新那些不会打断输入的列表
function refreshAfterSync() {
  const tab = currentTab();
  if (tab === 'words') renderWordList();
  else if (tab === 'history') renderHistory();
  else if (tab === 'exam' && (!state.session || state.session.finishedAt)) render();
}

function scheduleSync(delay = 2500) {
  if (!isConnected(syncConfig)) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => syncNow({ silent: true }), delay);
}

async function syncNow({ silent = false } = {}) {
  if (!isConnected(syncConfig) || syncing) return;
  syncing = true;
  syncStatus = { state: 'syncing', message: '' };
  updateSyncStatus();
  try {
    const result = await syncOnce(state, syncConfig);
    state = result.state;
    save(state);
    syncConfig = { ...syncConfig, lastSyncedAt: Date.now() };
    saveSyncConfig(syncConfig);
    syncStatus = { state: 'ok', message: '' };
    refreshAfterSync();
    if (!silent && currentTab() === 'settings') renderSettings();
    if (!silent) toast('同步完成');
  } catch (e) {
    syncStatus = { state: 'error', message: e.message };
    if (!silent) toast('同步失败：' + e.message);
  } finally {
    syncing = false;
    updateSyncStatus();
  }
}

/* ---------- 路由 ---------- */

function currentTab() {
  const t = location.hash.slice(1);
  return TABS.includes(t) ? t : 'exam';
}

function render() {
  const tab = currentTab();
  document.querySelectorAll('.tabbar button').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  ({ exam: renderExam, words: renderWords, history: renderHistory, settings: renderSettings })[tab]();
}

window.addEventListener('hashchange', () => {
  revealed = false;
  verdict = null;
  verdictDetail = null;
  typedAnswer = { kana: '', kanji: '' };
  render();
  window.scrollTo(0, 0);
});
document.querySelector('.tabbar').addEventListener('click', e => {
  const b = e.target.closest('button[data-tab]');
  if (b) location.hash = b.dataset.tab;
});

/* ---------- 考试 ---------- */

const ORDER_LABEL = { shuffle: '打乱', entry: '录入顺序' };
const DIR_LABEL = { jp2cn: '日→中', cn2jp: '中→日' };
const MODE_LABEL = { flip: '翻卡自评', type: '输入作答' };

// 输入作答只用于中→日：日→中时中文意思有多种说法，无法自动核对
const isTypeMode = () => state.settings.direction === 'cn2jp' && state.settings.answerMode === 'type';

function renderExam() {
  if (closeStaleSession(state)) persist();
  if (!state.words.length) {
    view.innerHTML = `
      <section class="card empty-state">
        <p>还没有单词，先录入一些已经学过的单词吧。</p>
        <a class="btn primary" href="#words">去录入单词</a>
      </section>`;
    return;
  }
  const s = state.session;
  if (s && !s.finishedAt) {
    const w = currentWord(state);
    persist();
    if (w) return renderCard(w);
  }
  if (state.session?.finishedAt) return renderResult();
  renderStart();
}

function renderStart() {
  const { dailyCount, order, direction, answerMode } = state.settings;
  const marked = state.words.filter(w => w.marked).length;
  const n = Math.min(dailyCount, state.words.length);
  const fromMarked = Math.min(marked, n);
  const dirText = DIR_LABEL[direction] + (direction === 'cn2jp' && answerMode === 'type' ? `（${MODE_LABEL.type}）` : '');
  view.innerHTML = `
    <section class="card center">
      <h2>今日考试</h2>
      <div class="stats">
        <div><b>${state.words.length}</b><span>单词总数</span></div>
        <div><b>${marked}</b><span>待复习</span></div>
        <div><b>${n}</b><span>本次题数</span></div>
      </div>
      <p class="muted">
        ${fromMarked ? `其中 ${fromMarked} 个是之前没记住的单词，会优先出现。<br>` : ''}
        顺序：${ORDER_LABEL[order]} · 方向：${dirText}
      </p>
      <button class="btn primary big" data-act="start">开始考试</button>
    </section>`;
}

// 答错后的对照：逐项显示「你的作答 → 正确答案」，一眼看出哪一项写错了
function compareHtml(w) {
  const t = answerTargets(w);
  const row = (label, yours, right, ok) => `
    <div class="cmp-row ${ok ? 'ok' : 'bad'}">
      <span class="cmp-lbl">${label}</span>
      ${yours ? `<span class="cmp-yours" lang="ja">${esc(yours)}</span>` : '<span class="cmp-empty">（空）</span>'}
      ${ok
        ? '<span class="cmp-mark">✓</span>'
        : `<span class="cmp-arrow">→</span><span class="cmp-right" lang="ja">${esc(right)}</span><span class="cmp-mark">✗</span>`}
    </div>`;
  const rows = [];
  if (t.kana != null) rows.push(row('假名', typedAnswer.kana, t.kana, verdictDetail?.kanaOk));
  if (t.kanji != null) rows.push(row('汉字', typedAnswer.kanji, t.kanji, verdictDetail?.kanjiOk));
  return `<div class="compare"><div class="cmp-title">对照</div>${rows.join('')}</div>`;
}

function renderCard(w) {
  const s = state.session;
  const { direction, showKana, answerMode } = state.settings;
  const typeMode = direction === 'cn2jp' && answerMode === 'type';
  const kana = kanaOf(w);
  const pos = s.index + 1;
  const total = s.wordIds.length;

  const front = direction === 'jp2cn'
    ? `<div class="big" lang="ja">${esc(w.kanji)}</div>${showKana && kana ? `<div class="kana" lang="ja">${esc(kana)}</div>` : ''}`
    : `<div class="big meaning">${esc(w.meaning)}</div>`;
  const back = direction === 'jp2cn'
    ? `${!showKana && kana ? `<div class="kana" lang="ja">${esc(kana)}</div>` : ''}<div class="meaning">${esc(w.meaning)}</div>`
    : `<div class="jp" lang="ja">${esc(w.kanji)}</div>${kana ? `<div class="kana" lang="ja">${esc(kana)}</div>` : ''}`;

  view.innerHTML = `
    <div class="exam-top">
      <span>${pos} / ${total}</span>
      ${s.markedIds?.includes(w.id) ? '<span class="badge">复习</span>' : ''}
    </div>
    <div class="progress"><i style="width:${((pos - 1) / total) * 100}%"></i></div>
    <section class="card flash" ${revealed || typeMode ? '' : 'data-act="reveal"'}>
      ${front}
      ${!revealed
        ? (typeMode ? '' : '<div class="tap-hint">想一想，然后点击显示答案</div>')
        : typeMode
          ? (verdict
              ? `<div class="verdict ok">✓ 回答正确</div><div class="answer">${back}</div>`
              : `<div class="verdict bad">✗ 答错了</div>${compareHtml(w)}`)
          : `<div class="answer">${back}</div>`}
    </section>
    ${typeMode
      ? revealed
        ? `<button class="btn primary big" data-act="next">下一题</button>
           <p class="key-hint">键盘：回车 / → 下一题</p>`
        : `<form id="answer-form" autocomplete="off">
             <label class="ans-row"><span>假名</span><input id="answer-kana" lang="ja" placeholder="たべる" enterkeyhint="next" autocapitalize="off" autocorrect="off"></label>
             <label class="ans-row"><span>汉字</span><input id="answer-kanji" lang="ja" placeholder="食べる" enterkeyhint="go" autocapitalize="off" autocorrect="off"></label>
             <button class="btn primary big" type="submit">核对</button>
           </form>
           <p class="key-hint">假名和汉字都填好后回车核对</p>`
      : revealed
      ? `<div class="answer-btns">
           <button class="btn bad big" data-act="no">✗ 没记住</button>
           <button class="btn good big" data-act="yes">✓ 记住了</button>
         </div>
         <p class="key-hint">键盘：← 没记住 · → 记住了</p>`
      : `<button class="btn primary big" data-act="reveal">显示答案</button>
         <p class="key-hint">键盘：空格 显示答案</p>`}`;

  if (typeMode && !revealed) {
    const form = document.getElementById('answer-form');
    const kanaInput = document.getElementById('answer-kana');
    const kanjiInput = document.getElementById('answer-kanji');
    kanaInput.focus();
    // 假名填好后回车跳到汉字输入框，汉字填好后再回车才核对
    kanaInput.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        kanjiInput.focus();
      }
    });
    form.addEventListener('submit', e => {
      e.preventDefault();
      const kana = kanaInput.value.trim();
      const kanji = kanjiInput.value.trim();
      const hasKanjiTarget = /[\u3400-\u4dbf\u4e00-\u9fff\u3005]/u.test(w.kanji || '');
      if (!kana) return kanaInput.focus();
      if (hasKanjiTarget && !kanji) { toast('汉字也要填写'); return kanjiInput.focus(); }
      const detail = checkAnswerDetail(w, { kana, kanji });
      verdict = detail.ok;
      verdictDetail = detail;
      typedAnswer = { kana, kanji };
      revealed = true;
      render();
    });
  }
}

function renderResult() {
  const s = state.session;
  const { total, correct } = sessionStats(s);
  const wrong = s.wordIds.filter(id => s.results[id] === false).map(byId).filter(Boolean);
  const pct = total ? Math.round((correct / total) * 100) : 0;
  view.innerHTML = `
    <section class="card center">
      <h2>考试完成</h2>
      <div class="score">${correct} / ${total}</div>
      <p class="muted">正确率 ${pct}%${wrong.length ? `，${wrong.length} 个没记住的单词已标记，下次优先考` : '，全部记住了 🎉'}</p>
      ${wrong.length ? `<ul class="wrong-list">${wrong.map(w => `
        <li><span class="jp" lang="ja">${esc(w.kanji)}</span>${kanaOf(w) ? `<span class="kana" lang="ja">${esc(kanaOf(w))}</span>` : ''}<span class="m">${esc(w.meaning)}</span></li>`).join('')}
      </ul>` : ''}
    </section>
    <button class="btn primary big" data-act="more">再来一组</button>`;
}

function answer(remembered) {
  if (!revealed) return;
  answerCurrent(state, remembered);
  persist();
  revealed = false;
  verdict = null;
  verdictDetail = null;
  typedAnswer = { kana: '', kanji: '' };
  render();
}

document.addEventListener('keydown', e => {
  if (currentTab() !== 'exam' || !state.session || state.session.finishedAt) return;
  if (e.target.closest?.('input, textarea, select') || document.querySelector('dialog[open]')) return;
  if (isTypeMode()) {
    // 输入作答：答案已由系统判定，所有前进键都是「下一题」
    if (revealed && (e.key === 'Enter' || e.key === 'ArrowRight' || e.key === ' ')) {
      e.preventDefault();
      answer(verdict === true);
    }
    return;
  }
  if (!revealed && (e.key === ' ' || e.key === 'Enter')) {
    e.preventDefault();
    actions.reveal();
  } else if (revealed && (e.key === 'ArrowLeft' || e.key === '1')) {
    answer(false);
  } else if (revealed && (e.key === 'ArrowRight' || e.key === '2')) {
    answer(true);
  }
});

/* ---------- 单词 ---------- */

function renderWords() {
  view.innerHTML = `
    <section class="card">
      <h2>录入单词</h2>
      <form id="add-form" class="add-form" autocomplete="off">
        <input name="kanji" placeholder="日语（勉強）" lang="ja" enterkeyhint="next">
        <input name="kana" placeholder="读音（べんきょう）" lang="ja" enterkeyhint="next">
        <input name="meaning" placeholder="意思（学习）" enterkeyhint="done">
        <button class="btn primary" type="submit">添加</button>
      </form>
      <details id="bulk" ${wordsUI.bulkOpen ? 'open' : ''}>
        <summary>批量添加</summary>
        <p class="muted">每行一个单词：<code>写法,读音,意思</code>，读音可省略：<code>写法,意思</code>。逗号或 Tab 分隔，可以直接从 Excel 复制三列粘贴。</p>
        <textarea id="bulk-text" rows="6" lang="ja" placeholder="勉強,べんきょう,学习&#10;先生,せんせい,老师"></textarea>
        <button class="btn" data-act="bulk-add">全部添加</button>
        <div id="bulk-msg"></div>
      </details>
    </section>
    <section class="card">
      <div class="toolbar">
        <input type="search" id="word-search" placeholder="搜索写法、读音或意思" value="${esc(wordsUI.query)}">
        <select id="word-filter">
          <option value="all">全部</option>
          <option value="marked">没记住</option>
        </select>
      </div>
      <div id="word-count" class="muted"></div>
      <ul id="word-list" class="word-list"></ul>
    </section>`;

  const form = document.getElementById('add-form');
  const fields = [form.kanji, form.kana, form.meaning];
  form.addEventListener('keydown', e => {
    // 输入法确认候选词的回车不处理
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    const i = fields.indexOf(e.target);
    if (i >= 0 && i < fields.length - 1) fields[i + 1].focus();
    else form.requestSubmit();
  });
  form.addEventListener('submit', e => {
    e.preventDefault();
    const kanji = form.kanji.value.trim();
    const kana = form.kana.value.trim();
    const meaning = form.meaning.value.trim();
    if (!kanji || !meaning) return toast('日语写法和中文意思必须填写');
    if (findDuplicate(state, kanji, kana) && !confirm(`「${kanji}」已经录入过了，仍然添加吗？`)) return;
    addWord(state, { kanji, kana, meaning });
    persist();
    form.reset();
    form.kanji.focus();
    renderWordList();
    toast(`已添加：${kanji}`);
  });

  document.getElementById('bulk').addEventListener('toggle', e => { wordsUI.bulkOpen = e.target.open; });
  const search = document.getElementById('word-search');
  search.addEventListener('input', () => { wordsUI.query = search.value; renderWordList(); });
  const filter = document.getElementById('word-filter');
  filter.value = wordsUI.filter;
  filter.addEventListener('change', () => { wordsUI.filter = filter.value; renderWordList(); });

  renderWordList();
}

function renderWordList() {
  const q = wordsUI.query.trim().toLowerCase();
  let list = state.words.slice().sort((a, b) => b.order - a.order);
  if (wordsUI.filter === 'marked') list = list.filter(w => w.marked);
  if (q) list = list.filter(w => [w.kanji, w.kana, w.meaning].some(t => t?.toLowerCase().includes(q)));

  const marked = state.words.filter(w => w.marked).length;
  document.getElementById('word-count').textContent =
    `共 ${state.words.length} 个单词，${marked} 个待复习` + (list.length !== state.words.length ? `，显示 ${list.length} 个` : '');
  document.getElementById('word-list').innerHTML = list.map(w => `
    <li data-act="edit" data-id="${w.id}">
      <div class="w-main"><span class="jp" lang="ja">${esc(w.kanji)}</span>${kanaOf(w) ? `<span class="kana" lang="ja">${esc(kanaOf(w))}</span>` : ''}</div>
      <div class="w-meaning">${esc(w.meaning)}</div>
      <div class="w-meta">${w.marked ? '<span class="badge">没记住</span>' : ''}${w.testCount ? `考 ${w.testCount} · 错 ${w.wrongCount}` : '未考'}</div>
    </li>`).join('') || `<li class="empty">${state.words.length ? '没有符合条件的单词' : '还没有单词'}</li>`;
}

function bulkAdd() {
  const ta = document.getElementById('bulk-text');
  const { items, errors } = parseBulk(ta.value);
  let added = 0;
  let skipped = 0;
  for (const it of items) {
    if (findDuplicate(state, it.kanji, it.kana)) {
      skipped++;
      continue;
    }
    addWord(state, it);
    added++;
  }
  persist();
  // 只保留格式有误的行，方便修改后再次添加
  ta.value = errors.map(e => e.text).join('\n');
  const parts = [`已添加 ${added} 个`];
  if (skipped) parts.push(`跳过重复 ${skipped} 个`);
  if (errors.length) parts.push(`${errors.length} 行格式有误（已留在输入框中）`);
  document.getElementById('bulk-msg').textContent = parts.join('，');
  renderWordList();
}

// 编辑对话框
const dlg = document.getElementById('edit-dialog');
const ef = document.getElementById('edit-form');
let editingId = null;

function openEdit(id) {
  const w = byId(id);
  if (!w) return;
  editingId = id;
  ef.kanji.value = w.kanji;
  ef.kana.value = w.kana;
  ef.meaning.value = w.meaning;
  ef.marked.checked = w.marked;
  document.getElementById('edit-stats').textContent =
    `第 ${w.order} 个录入 · ` + (w.testCount ? `考过 ${w.testCount} 次，错 ${w.wrongCount} 次` : '还没考过');
  dlg.showModal();
}

ef.addEventListener('submit', e => {
  const act = e.submitter?.value;
  const w = byId(editingId);
  if (!w) return;
  if (act === 'save') {
    const kanji = ef.kanji.value.trim();
    const meaning = ef.meaning.value.trim();
    if (!kanji || !meaning) {
      e.preventDefault();
      return toast('日语写法和中文意思必须填写');
    }
    updateWord(state, w.id, { kanji, kana: ef.kana.value.trim(), meaning, marked: ef.marked.checked });
    toast('已保存');
  } else if (act === 'delete') {
    if (!confirm(`删除「${w.kanji}」？`)) {
      e.preventDefault();
      return;
    }
    deleteWord(state, w.id);
    toast(`已删除：${w.kanji}`);
  } else {
    return;
  }
  persist();
  renderWordList();
});

/* ---------- 记录 ---------- */

function renderHistory() {
  const h = state.history.slice().reverse();
  const tests = state.history.reduce((n, x) => n + x.total, 0);
  const correct = state.history.reduce((n, x) => n + x.correct, 0);
  const days = new Set(state.history.map(x => x.date)).size;
  const time = ts => {
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };
  view.innerHTML = `
    <section class="card center">
      <div class="stats">
        <div><b>${days}</b><span>学习天数</span></div>
        <div><b>${tests}</b><span>累计答题</span></div>
        <div><b>${tests ? Math.round((correct / tests) * 100) : 0}%</b><span>总正确率</span></div>
      </div>
    </section>
    <section class="card">
      <h2>考试记录</h2>
      ${h.length ? `<ul class="hist">${h.map(x => {
        const pct = Math.round((x.correct / x.total) * 100);
        return `<li>
          <span class="d">${+x.date.slice(5, 7)}月${+x.date.slice(8)}日<small>${time(x.finishedAt)}${x.partial ? ' · 未完成' : ''}</small></span>
          <span class="bar"><i style="width:${pct}%"></i></span>
          <span class="r">${x.correct}/${x.total}</span>
        </li>`;
      }).join('')}</ul>` : '<p class="muted">还没有考试记录。</p>'}
    </section>`;
}

/* ---------- 设置 ---------- */

function seg(key, options) {
  return `<div class="seg">${Object.entries(options).map(([v, label]) =>
    `<button data-act="set" data-k="${key}" data-v="${v}" class="${state.settings[key] === v ? 'on' : ''}">${label}</button>`).join('')}</div>`;
}

function renderSettings() {
  const st = state.settings;
  view.innerHTML = `
    <section class="card">
      <h2>考试设置</h2>
      <label class="row">每次考试题数 <input type="number" id="set-count" min="1" max="999" inputmode="numeric" value="${st.dailyCount}"></label>
      <div class="row">出题顺序 ${seg('order', ORDER_LABEL)}</div>
      <div class="row">出题方向 ${seg('direction', DIR_LABEL)}</div>
      <div class="row">作答方式 ${seg('answerMode', MODE_LABEL)}</div>
      <label class="row">题目上显示假名读音 <input type="checkbox" id="set-kana" ${st.showKana ? 'checked' : ''}></label>
      <p class="muted">没记住的单词始终优先出题。设置从下一次考试开始生效。<br>
        输入作答：中→日时分两个框填写「假名」和「汉字」，都填好才能核对；两项都正确才算答对（全/半角、平/片假名不区分）。单词本身没有汉字时，只核对假名。日→中仍为翻卡自评。</p>
    </section>
    <section class="card">
      <h2>同步</h2>
      ${isConnected(syncConfig) ? `
        <p class="muted">已连接 ${esc(syncConfig.url)}（${esc(syncConfig.label || '设备')}）。本机修改会自动上传；断网时继续用本地数据，联网后补传。</p>
        <div class="btn-row">
          <button class="btn primary" data-act="sync-now">立即同步</button>
          <button class="btn" data-act="sync-code">生成配对码</button>
          <button class="btn danger" data-act="sync-disconnect">断开</button>
        </div>
        <p class="muted" id="pair-code-display"></p>
        <p class="muted" id="sync-status">${esc(syncStatusText())}</p>
      ` : `
        <p class="muted">把单词和考试记录放到自己的服务器，iPhone 和 Mac 共用一份。第一台设备在服务器上运行 <code>node server/index.mjs --pair-code</code> 取配对码；已连接的设备可以生成新码给另一台。</p>
        <label class="row">服务器地址 <input id="sync-url" placeholder="https://jpwords.example.com" value="${esc(syncConfig?.url || '')}" autocapitalize="off" spellcheck="false"></label>
        <label class="row">这台设备 <input id="sync-label" placeholder="iPhone 或 Mac" value="${esc(syncConfig?.label || '')}"></label>
        <label class="row">配对码 <input id="sync-code-input" inputmode="numeric" maxlength="6" placeholder="6 位数字"></label>
        <button class="btn primary" data-act="sync-connect">配对并同步</button>
        <p class="muted" id="sync-status">${esc(syncStatusText())}</p>
      `}
    </section>
    <section class="card">
      <h2>备份与导入</h2>
      <p class="muted">手动备份仍然保留，可在换机、迁移或服务器故障时使用。也建议定期导出，以防数据丢失。</p>
      <div class="btn-row">
        <button class="btn primary" data-act="export">导出备份</button>
        <button class="btn" data-act="import-merge">合并导入</button>
        <button class="btn" data-act="import-replace">覆盖导入</button>
      </div>
      <p class="muted">合并导入：相同的单词（写法+读音相同）保留较新的一份，其余的追加。<br>覆盖导入：用备份文件完全替换当前数据。</p>
    </section>
    <section class="card">
      <button class="btn danger" data-act="clear-all">清空所有数据</button>
    </section>`;

  const count = document.getElementById('set-count');
  count.addEventListener('change', () => {
    const n = Math.min(999, Math.max(1, parseInt(count.value, 10) || 1));
    count.value = n;
    state.settings.dailyCount = n;
    touchSettings(state);
    persist();
    toast(`每次考试 ${n} 题`);
  });
  document.getElementById('set-kana').addEventListener('change', e => {
    state.settings.showKana = e.target.checked;
    touchSettings(state);
    persist();
  });
}

const isTouch = navigator.maxTouchPoints > 1;

async function exportBackup() {
  const name = `jpwords-backup-${dayKey()}.json`;
  const file = new File([serialize(state)], name, { type: 'application/json' });
  // iPhone 上弹出分享面板（可存到「文件」或 AirDrop 到 Mac）
  if (isTouch && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: name });
      return;
    } catch (e) {
      if (e.name === 'AbortError') return;
    }
  }
  const url = URL.createObjectURL(file);
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast(`已导出 ${state.words.length} 个单词`);
}

const fileInput = document.getElementById('import-file');
let importMode = 'merge';

fileInput.addEventListener('change', async () => {
  const f = fileInput.files[0];
  if (!f) return;
  try {
    const data = parseBackup(await f.text());
    if (importMode === 'replace' && !confirm(`将用备份中的 ${data.words.length} 个单词覆盖当前全部数据（当前 ${state.words.length} 个），确定吗？`)) return;
    const { state: next, added, updated } = mergeState(state, data, importMode);
    state = next;
    persist();
    render();
    toast(importMode === 'replace' ? `已导入 ${state.words.length} 个单词` : `合并完成：新增 ${added} 个，更新 ${updated} 个`);
  } catch (e) {
    toast('导入失败：' + e.message);
  } finally {
    fileInput.value = '';
  }
});

/* ---------- 点击事件 ---------- */

const actions = {
  start() {
    startSession(state);
    persist();
    revealed = false;
    verdict = null;
    verdictDetail = null;
    typedAnswer = { kana: '', kanji: '' };
    render();
  },
  more() {
    startSession(state, Date.now(), { extra: true });
    persist();
    revealed = false;
    verdict = null;
    verdictDetail = null;
    typedAnswer = { kana: '', kanji: '' };
    render();
  },
  reveal() {
    revealed = true;
    render();
  },
  yes: () => answer(true),
  no: () => answer(false),
  next: () => answer(verdict === true),
  'bulk-add': bulkAdd,
  edit: el => openEdit(el.dataset.id),
  set(el) {
    state.settings[el.dataset.k] = el.dataset.v;
    touchSettings(state);
    persist();
    render();
  },
  async 'sync-now'() {
    await syncNow();
  },
  async 'sync-connect'() {
    const url = document.getElementById('sync-url').value.trim();
    const label = document.getElementById('sync-label').value.trim() || '这台设备';
    const code = document.getElementById('sync-code-input').value.trim();
    if (!url || !code) {
      toast('请填写服务器地址和配对码');
      return;
    }
    try {
      syncConfig = await pairDevice({ url, code, label });
      saveSyncConfig(syncConfig);
      renderSettings();
      await syncNow();
      toast('已连接同步');
    } catch (e) {
      toast(e.message);
    }
  },
  async 'sync-code'() {
    try {
      const data = await issuePairCode(syncConfig);
      const el = document.getElementById('pair-code-display');
      if (el) el.textContent = `配对码：${data.code}（10 分钟内有效，在另一台设备输入）`;
      toast('已生成配对码');
    } catch (e) {
      toast(e.message);
    }
  },
  'sync-disconnect'() {
    if (!confirm('断开同步？本机数据会保留，之后可以重新配对。')) return;
    clearSyncConfig();
    syncConfig = null;
    renderSettings();
    toast('已断开同步');
  },
  export: exportBackup,
  'import-merge'() {
    importMode = 'merge';
    fileInput.click();
  },
  'import-replace'() {
    importMode = 'replace';
    fileInput.click();
  },
  'clear-all'() {
    if (!confirm(`确定要清空全部 ${state.words.length} 个单词和所有考试记录吗？`)) return;
    if (!confirm('此操作无法撤销。建议先导出备份。仍然清空吗？')) return;
    if (isConnected(syncConfig)) {
      if (!confirm('同步已连接：清空会断开同步，服务器上的数据不会被删除。继续？')) return;
      clearSyncConfig();
      syncConfig = null;
    }
    state = { ...emptyState(), settings: state.settings, settingsUpdatedAt: state.settingsUpdatedAt };
    persist();
    render();
    toast('已清空');
  },
};

view.addEventListener('click', e => {
  const el = e.target.closest('[data-act]');
  if (el) actions[el.dataset.act]?.(el, e);
});

/* ---------- 启动 ---------- */

render();
if (isConnected(syncConfig)) syncNow({ silent: true });
window.addEventListener('online', () => syncNow({ silent: true }));
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) syncNow({ silent: true });
});
navigator.storage?.persist?.();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js');
