/**
 * ミートチーム ポータル — 作業予定の保存・配信・Slack投稿
 *
 * 【スクリプトプロパティ】（プロジェクトの設定 → スクリプト プロパティ）
 *   SHEET_ID          … 保存用スプレッドシート（初回に自動作成・自動設定）
 *   UPLOAD_PIN        … 抽出アプリから保存するときの暗証番号（例：4桁）
 *   SLACK_BOT_TOKEN   … 既存の Slack Bot トークン（xoxb-…）
 *   SLACK_CHANNEL     … 投稿先チャンネルID（#110 = C05G46NECKV）
 *   APP_URL           … 共有アプリのURL（Slack投稿のリンク用）
 *   UPDATE_NOTIFY     … 取り込み時の更新通知を止めるときだけ 0 にする（未設定＝通知する）
 *   CONTACT_CHANNEL   … 「社員への連絡」の投稿先チャンネルID（未設定は #102 = C03M65XJAFM）
 *   CONTACT_CC        … 「社員への連絡」の返事メールのCC（未設定は cut@saiboku.co.jp。送らないときは - ）
 *   SHIFT_SHEET_ID    … 名前の一覧を読むシフト表（未設定は 希望休アプリと同じスプレッドシート）
 *   SLACK_DAY_OFFSET  … 6:50の投稿で何日後の予定を出すか（0=当日 / 1=翌日、未設定は0）
 *   VIEW_KEY          … 閲覧用の合言葉（アプリを開くときに入力。未設定なら合言葉なしで開ける）
 *   SHARE_CHANNEL     … 「本日の共有」まとめが投稿されるチャンネル（未設定は #110 = C05G46NECKV）
 *   PDF_CHANNELS      … PDFを表示してよいチャンネルID（カンマ区切り。未設定は #110 終礼ノートのみ）
 *   SHARE_GROUPS      … 本日の共有に出すチャンネル名の先頭番号（カンマ区切り。未設定は 101 = 報告・連絡のみ）
 *
 * 【デプロイ】ウェブアプリ / 実行ユーザー：自分 / アクセス：全員
 * ※ ES5 で記述（var・for ループのみ）
 */

var SHEET_NAME = 'plans';
var CHUNK = 40000; // 1セル 50,000 文字制限への対策で分割保存
var WEEK = ['日', '月', '火', '水', '木', '金', '土'];

// ============================================================
//  受信（抽出アプリ → hidden form + iframe POST）
// ============================================================
function doPost(e) {
  var p = (e && e.parameter) || {};
  var result;
  if (p.kind === 'contact') return contactResponse_(p);
  try {
    var pin = PropertiesService.getScriptProperties().getProperty('UPLOAD_PIN');
    if (!pin || String(p.pin) !== String(pin)) throw new Error('暗証番号が違います');
    var plan = JSON.parse(p.payload || '');
    if (p.kind === 'gift') {
      // ギフト予定（バランス照会から抽出したもの）
      if (!plan || !plan.items || !plan.dates || !plan.dates.length) throw new Error('ギフトのデータが不正です');
      saveGift_(plan);
      result = { ok: true, kind: 'gift', date: plan.dates[0].date };
    } else {
      if (!plan || !plan.date || !/^\d{4}-\d{2}-\d{2}$/.test(plan.date)) throw new Error('日付が不正です');
      savePlan_(plan);
      result = { ok: true, date: plan.date };
    }
  } catch (err) {
    result = { ok: false, error: String(err && err.message || err) };
  }
  // 保存できたら #110 に更新通知（まとめて共有したときは最後の1件でまとめて1回だけ）
  if (result.ok && p.notify && p.notify !== '0') {
    try {
      var items = JSON.parse(p.notify);
      if (Object.prototype.toString.call(items) !== '[object Array]') items = [];
      items.push(p.kind === 'gift' ? { kind: 'gift' } : { kind: 'plan', date: result.date });
      postUpdateNotice_(items);
    } catch (err2) {
      Logger.log('更新通知に失敗：' + err2);
    }
  }
  // 親ページ（抽出アプリ）へ結果を通知
  var html = '<script>try{window.top.postMessage(' + JSON.stringify({ meatPortal: result }) +
    ',"*");}catch(e){}</script>' + (result.ok ? '保存しました' : 'エラー：' + result.error);
  return HtmlService.createHtmlOutput(html).setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

// ============================================================
//  配信（共有アプリ → fetch / JSONP）
//    ?action=list                 … 保存済みの日付一覧
//    ?action=get&date=YYYY-MM-DD  … 作業予定（date 省略時は今日以降で一番近い日）
//    ?action=slack&date=…         … Slack用テキスト（既存まとめBotから呼ぶ用）
// ============================================================
function doGet(e) {
  var p = (e && e.parameter) || {};
  var action = p.action || 'get';
  var body;
  try {
    if (!authOk_(p.key)) {
      body = { ok: false, needKey: true, error: p.key ? '合言葉が違います' : '合言葉を入力してください' };
    } else if (action === 'list') {
      body = { ok: true, dates: listPlans_() };
    } else if (action === 'slack') {
      var d = p.date || dateStr_(addDays_(new Date(), Number(p.offset || 0)));
      var plan = loadPlan_(d);
      body = { ok: true, date: d, text: plan ? buildSlackText_(plan) : '' };
    } else if (action === 'share') {
      body = getShare_(p.date || '');
    } else if (action === 'gift') {
      body = { ok: true, gift: loadGift_() };
    } else if (action === 'chokuei') {
      body = { ok: true, chokuei: loadChokuei_() };
    } else if (action === 'result') {
      // 送信結果の確認（画面に結果が届かなかったときの予備）
      var saved = CacheService.getScriptCache().get('res_' + String(p.reqId || '').slice(0, 64));
      body = saved ? JSON.parse(saved) : { ok: false, pending: true };
    } else if (action === 'shift') {
      body = getShiftTable_(p.month || '');
    } else if (action === 'members') {
      body = { ok: true, members: listContactMembers_() };
    } else if (action === 'notes') {
      body = { ok: true, notes: listShureiNotes_(Number(p.days || 4)) };
    } else if (action === 'pdf') {
      body = getPdf_(p.id || '');
    } else {
      var date = p.date || pickDefaultDate_();
      body = { ok: true, date: date, plan: date ? loadPlan_(date) : null, dates: listPlans_() };
    }
  } catch (err) {
    body = { ok: false, error: String(err && err.message || err) };
  }
  var json = JSON.stringify(body);
  if (p.callback && /^[\w.$]+$/.test(p.callback)) {
    return ContentService.createTextOutput(p.callback + '(' + json + ')')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(json).setMimeType(ContentService.MimeType.JSON);
}

// 合言葉（VIEW_KEY）または取り込み用暗証番号（UPLOAD_PIN）なら閲覧OK。VIEW_KEY 未設定なら誰でも閲覧可。
function authOk_(key) {
  var props = PropertiesService.getScriptProperties();
  var view = props.getProperty('VIEW_KEY');
  if (!view) return true;
  var k = String(key || '');
  if (!k) return false;
  var pin = props.getProperty('UPLOAD_PIN');
  return k === String(view) || (!!pin && k === String(pin));
}

// ============================================================
//  保存・読み出し
// ============================================================
function spreadsheet_() {
  // スクリプト単体で動くよう、保存用スプレッドシートは初回に自動作成してIDを記録する
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty('SHEET_ID');
  if (id) return SpreadsheetApp.openById(id);
  var bound = null;
  try { bound = SpreadsheetApp.getActiveSpreadsheet(); } catch (e) {}
  var ss = bound || SpreadsheetApp.create('ミートチーム 作業予定データ（ポータル用）');
  props.setProperty('SHEET_ID', ss.getId());
  return ss;
}

function sheet_() {
  var ss = spreadsheet_();
  var sh = ss.getSheetByName(SHEET_NAME);
  if (!sh) {
    sh = ss.insertSheet(SHEET_NAME);
    sh.getRange(1, 1, 1, 4).setValues([['作業日', '更新日時', '元ファイル', 'JSON(分割)']]);
    sh.setFrozenRows(1);
    sh.getRange('A:A').setNumberFormat('@');
  }
  return sh;
}

function savePlan_(plan) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sh = sheet_();
    var json = JSON.stringify(plan);
    var row = [plan.date, new Date(), plan.sourceFile || ''];
    for (var i = 0; i < json.length; i += CHUNK) row.push(json.substring(i, i + CHUNK));
    var r = findRow_(sh, plan.date);
    if (r) {
      sh.getRange(r, 1, 1, sh.getLastColumn()).clearContent();
    } else {
      r = sh.getLastRow() + 1;
    }
    sh.getRange(r, 1).setNumberFormat('@');
    sh.getRange(r, 1, 1, row.length).setValues([row]);
    // 古いデータの整理（60日より前を削除）
    cleanup_(sh, 60);
  } finally {
    lock.releaseLock();
  }
}

function loadPlan_(date) {
  var sh = sheet_();
  var r = findRow_(sh, date);
  if (!r) return null;
  var vals = sh.getRange(r, 1, 1, sh.getLastColumn()).getValues()[0];
  var json = '';
  for (var i = 3; i < vals.length; i++) json += (vals[i] || '');
  var plan = JSON.parse(json);
  plan.updatedAt = vals[1] instanceof Date ? vals[1].toISOString() : String(vals[1]);
  return plan;
}

function listPlans_() {
  var sh = sheet_();
  var n = sh.getLastRow() - 1;
  if (n < 1) return [];
  var vals = sh.getRange(2, 1, n, 2).getValues();
  var out = [];
  for (var i = 0; i < vals.length; i++) {
    if (!vals[i][0]) continue;
    out.push({ date: normDate_(vals[i][0]), updatedAt: vals[i][1] instanceof Date ? vals[i][1].toISOString() : '' });
  }
  out.sort(function (a, b) { return a.date < b.date ? -1 : 1; });
  return out;
}

// 今日以降で一番近い日。なければ最新。
function pickDefaultDate_() {
  var list = listPlans_();
  if (!list.length) return '';
  var today = dateStr_(new Date());
  for (var i = 0; i < list.length; i++) if (list[i].date >= today) return list[i].date;
  return list[list.length - 1].date;
}

function findRow_(sh, date) {
  var n = sh.getLastRow() - 1;
  if (n < 1) return 0;
  var vals = sh.getRange(2, 1, n, 1).getValues();
  for (var i = 0; i < vals.length; i++) if (normDate_(vals[i][0]) === date) return i + 2;
  return 0;
}

function cleanup_(sh, days) {
  var limit = dateStr_(addDays_(new Date(), -days));
  var n = sh.getLastRow() - 1;
  if (n < 1) return;
  var vals = sh.getRange(2, 1, n, 1).getValues();
  for (var i = vals.length - 1; i >= 0; i--) {
    if (normDate_(vals[i][0]) < limit) sh.deleteRow(i + 2);
  }
}

// ============================================================
//  Slack
// ============================================================

/** 6:50 に呼ばれる本体（単独で投稿する場合） */
function postPlanToSlack() {
  var props = PropertiesService.getScriptProperties();
  var offset = Number(props.getProperty('SLACK_DAY_OFFSET') || 0);
  var date = dateStr_(addDays_(new Date(), offset));
  var plan = loadPlan_(date);
  if (!plan) {
    Logger.log('作業予定なし：' + date);
    return;
  }
  var res = UrlFetchApp.fetch('https://slack.com/api/chat.postMessage', {
    method: 'post',
    contentType: 'application/json; charset=utf-8',
    headers: { Authorization: 'Bearer ' + props.getProperty('SLACK_BOT_TOKEN') },
    payload: JSON.stringify({
      channel: props.getProperty('SLACK_CHANNEL') || 'C05G46NECKV',
      text: buildSlackText_(plan),
      unfurl_links: false
    }),
    muteHttpExceptions: true
  });
  Logger.log(res.getContentText());
}

/**
 * 既存のまとめBot（#110 6:50）に組み込む場合はこれを使う：
 *   var text = getPlanSlackText('2026-11-16');  // 同じプロジェクト内なら直接
 *   または UrlFetchApp.fetch(このWebアプリURL + '?action=slack&offset=0') の text
 */
function getPlanSlackText(date) {
  var plan = loadPlan_(date || dateStr_(new Date()));
  return plan ? buildSlackText_(plan) : '';
}

function buildSlackText_(plan) {
  var L = [];
  var n = plan.naizo || {}, p = plan.pack || {};
  L.push(':clipboard: *' + jpDate_(plan.date) + ' の作業予定*');

  L.push('');
  L.push('*【内臓作業室】* 入荷 ' + v_(n.heads) + '頭 ／ 総パック ' + v_(n.packs) +
    ' ／ 終了予定 ' + v_(n.endPlan) + ' ／ 責任者 ' + v_(n.leader));
  if (n.notes) L.push(quote_(n.notes));

  var leaders = [];
  for (var i = 0; i < (p.leaders || []).length; i++) leaders.push(p.leaders[i].role + '：' + p.leaders[i].name);
  L.push('*【精肉パック作業室】* 総パック ' + v_(p.packs) + ' ／ 終了予定 ' + v_(p.endPlan) +
    (p.attendance ? ' ／ 出勤 ' + p.attendance + '名' : ''));
  if (leaders.length) L.push('責任者 ' + leaders.join('　'));
  if (p.notes) L.push(quote_(p.notes));

  // 当日分
  L.push('');
  var t = summaryLines_(plan.today, true);
  L.push('*【当日分】* ' + (t.length ? '' : 'なし'));
  for (var j = 0; j < t.length; j++) L.push(t[j]);

  // 翌日分（グループ合計だけ）
  var nx = plan.next || { groups: [] };
  var parts = [];
  for (var k = 0; k < nx.groups.length; k++) {
    var sum = 0;
    for (var m = 0; m < nx.groups[k].items.length; m++) sum += nx.groups[k].items[m].qty;
    if (sum > 0) parts.push(nx.groups[k].name + ' ' + fmt_(sum));
  }
  L.push('*【翌日分】* ' + (parts.length ? parts.join(' ／ ') : 'なし'));

  var url = PropertiesService.getScriptProperties().getProperty('APP_URL');
  if (url) L.push('\n<' + url + '|:iphone: 詳しくは MEAT LINK で>');
  return L.join('\n');
}

function summaryLines_(sum, withItems) {
  var out = [];
  if (!sum || !sum.groups) return out;
  for (var i = 0; i < sum.groups.length; i++) {
    var g = sum.groups[i], items = [];
    for (var j = 0; j < g.items.length; j++) {
      var it = g.items[j];
      if (it.qty > 0) items.push(it.name + ' ' + fmt_(it.qty) + (it.urgent ? ' :red_circle:急ぎ' : ''));
    }
    if (items.length) out.push('• ' + g.name + '：' + items.join('、'));
  }
  return out;
}

// ============================================================
//  トリガー（単独投稿する場合だけ実行）
//   GAS の「毎日○時」トリガーは±15分ずれるため、
//   5時台に毎日動く準備トリガー → 当日 6:50 ちょうどの1回トリガーを作る方式。
// ============================================================
function setupTriggers() {
  var ts = ScriptApp.getProjectTriggers();
  for (var i = 0; i < ts.length; i++) {
    var f = ts[i].getHandlerFunction();
    if (f === 'scheduleTodayPost' || f === 'postPlanToSlack') ScriptApp.deleteTrigger(ts[i]);
  }
  ScriptApp.newTrigger('scheduleTodayPost').timeBased().everyDays(1).atHour(5).create();
}

function scheduleTodayPost() {
  var ts = ScriptApp.getProjectTriggers();
  for (var i = 0; i < ts.length; i++) {
    if (ts[i].getHandlerFunction() === 'postPlanToSlack') ScriptApp.deleteTrigger(ts[i]);
  }
  var at = new Date();
  at.setHours(6, 50, 0, 0);
  if (at.getTime() > new Date().getTime()) {
    ScriptApp.newTrigger('postPlanToSlack').timeBased().at(at).create();
  }
}

// ============================================================
//  小物
// ============================================================
function dateStr_(d) {
  return Utilities.formatDate(d, 'Asia/Tokyo', 'yyyy-MM-dd');
}
function normDate_(v) {
  if (v instanceof Date) return dateStr_(v);
  return String(v || '');
}
function addDays_(d, n) {
  var x = new Date(d.getTime());
  x.setDate(x.getDate() + n);
  return x;
}
function jpDate_(s) {
  var a = s.split('-');
  var d = new Date(Number(a[0]), Number(a[1]) - 1, Number(a[2]));
  return Number(a[1]) + '/' + Number(a[2]) + '(' + WEEK[d.getDay()] + ')';
}
function v_(x) { return (x === null || x === undefined || x === '') ? '―' : String(x); }
function fmt_(n) { return (Math.round(n * 10) / 10) + ''; }
function quote_(s) {
  var lines = String(s).split('\n'), out = [];
  for (var i = 0; i < lines.length; i++) if (lines[i]) out.push('> ' + lines[i]);
  return out.join('\n');
}

/** 初回セットアップ：保存用シートを作成（エディタで1回実行） */
function setup() {
  var sh = sheet_();
  Logger.log('保存先：' + sh.getParent().getUrl());
}

/** 動作確認用：最新の予定で Slack テキストをログに出す */
function testSlackText() {
  var d = pickDefaultDate_();
  Logger.log(d ? getPlanSlackText(d) : '保存データなし');
}

// ============================================================
//  本日の共有（#110 6:50 のまとめ投稿 → 元の投稿を読んで要点を整理）
//   ・まとめ投稿にある「元の投稿を見る」リンクから元の投稿を取得
//   ・AIは使わず、改行・字下げ・【○○作業】の見出しで整理
//   ・PDFなどのファイル名は出さない
// ============================================================
var SHARE_SHEET = 'shares';
var SHARE_TITLE_RE = /本日の共有/;

function getShare_(date) {
  var today = dateStr_(new Date());
  var d = date || today;
  var share = loadShare_(d);
  // 今日の分がまだなら、まとめ投稿が出ていれば作る（10分に1回まで）
  if (!share && d === today) {
    var cache = CacheService.getScriptCache();
    if (!cache.get('shareTry:' + d)) {
      cache.put('shareTry:' + d, '1', 600);
      try { share = buildShare_(d); } catch (e) { Logger.log(e); }
    }
  }
  // 指定なしで今日の分がなければ直近の分
  if (!share && !date) {
    var list = listShares_();
    if (list.length) { d = list[list.length - 1]; share = loadShare_(d); }
  }
  return { ok: true, date: d, share: filterShare_(share), dates: listShares_() };
}

// 本日の共有に出すチャンネルだけに絞る（未設定は #101 報告・連絡のみ）
function shareGroupPrefixes_() {
  var v = PropertiesService.getScriptProperties().getProperty('SHARE_GROUPS');
  return (v || '101').split(/[,\s]+/).filter(function (x) { return x; });
}
function filterShare_(share) {
  if (!share) return share;
  var prefixes = shareGroupPrefixes_(), groups = [], count = 0;
  for (var i = 0; i < (share.groups || []).length; i++) {
    var g = share.groups[i], hit = false;
    for (var j = 0; j < prefixes.length; j++) if (String(g.channel).indexOf(prefixes[j] + '-') === 0 || g.channel === prefixes[j]) hit = true;
    if (hit) { groups.push(g); count += g.posts.length; }
  }
  share.groups = groups;
  share.count = count;
  return share;
}

/** 毎朝トリガー用（7時台） */
function buildTodayShare() {
  buildShare_(dateStr_(new Date()));
}

/** 7時台に「本日の共有」を作るトリガーを設定（1回だけ実行） */
function setupShareTrigger() {
  var ts = ScriptApp.getProjectTriggers();
  for (var i = 0; i < ts.length; i++) {
    if (ts[i].getHandlerFunction() === 'buildTodayShare') ScriptApp.deleteTrigger(ts[i]);
  }
  ScriptApp.newTrigger('buildTodayShare').timeBased().everyDays(1).atHour(7).create();
}

function buildShare_(date) {
  var props = PropertiesService.getScriptProperties();
  var channel = props.getProperty('SHARE_CHANNEL') || 'C05G46NECKV';
  var a = date.split('-');
  var start = new Date(Number(a[0]), Number(a[1]) - 1, Number(a[2]), 0, 0, 0);
  var end = addDays_(start, 1);
  var hist = slackApi_('conversations.history', {
    channel: channel, oldest: String(start.getTime() / 1000), latest: String(end.getTime() / 1000), limit: 50
  });
  var digest = null;
  for (var i = 0; i < (hist.messages || []).length; i++) {
    var m = hist.messages[i];
    if (SHARE_TITLE_RE.test(m.text || '')) { digest = m; break; } // 新しい順
  }
  if (!digest) return null;

  var parsed = filterShare_(parseDigest_(digest.text || ''));
  for (var g = 0; g < parsed.groups.length; g++) {
    var posts = parsed.groups[g].posts;
    for (var j = 0; j < posts.length; j++) {
      var post = posts[j];
      var full = '';
      if (post.channelId && post.ts) {
        try {
          var r = slackApi_('conversations.history', { channel: post.channelId, latest: post.ts, oldest: post.ts, inclusive: 'true', limit: 1 });
          if (r.messages && r.messages.length) {
            full = r.messages[0].text || '';
            post.pdfs = pdfIds_(r.messages[0].files);
          }
        } catch (e) {
          Logger.log('元投稿の取得失敗 ' + post.link + ' ' + e);
        }
      }
      post.sections = summarizeText_(full || post.snippet);
      post.fileOnly = !post.sections.length;
      delete post.snippet;
    }
  }
  var share = {
    date: date,
    postedAt: new Date(Number(digest.ts) * 1000).toISOString(),
    link: 'https://slack.com/archives/' + channel + '/p' + String(digest.ts).replace('.', ''),
    count: parsed.count,
    groups: parsed.groups
  };
  saveShare_(share);
  return share;
}

// まとめ投稿の本文を読み取る
//   *# 201-特注共有*(2件)
//   ・11/14 10:55 清水佑:本文の先頭… :paperclip:file.pdf
//     → <https://xxx.slack.com/archives/C03LVUDEQLA/p1794621332984949|元の投稿を見る>
function parseDigest_(text) {
  var lines = String(text).split('\n');
  var groups = [], cur = null, last = null, count = 0;
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    var gm = line.match(/^\*#\s*(.+?)\*\s*[（(](\d+)件[)）]/);
    if (gm) { cur = { channel: gm[1], posts: [] }; groups.push(cur); continue; }
    var pm = line.match(/^・(\d{1,2}\/\d{1,2})\s+(\d{1,2}:\d{2})\s+([^:：]+?)[:：]([\s\S]*)$/);
    if (pm && cur) {
      last = { date: pm[1], time: pm[2], author: pm[3].replace(/\s+/g, ' ').trim(), snippet: pm[4] };
      cur.posts.push(last); count++;
      continue;
    }
    var lm = line.match(/<(https?:\/\/[^|>]+\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})[^|>]*)\|/);
    if (lm && last) {
      last.link = lm[1];
      last.channelId = lm[2];
      last.ts = lm[3] + '.' + lm[4];
    }
  }
  return { groups: groups, count: count };
}

// Slackの書式を外してプレーンな文字に
function cleanSlack_(t) {
  return String(t || '')
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, '$2')
    .replace(/<(https?:[^>]+)>/g, '')
    .replace(/<@[A-Z0-9]+(\|[^>]+)?>/g, '')
    .replace(/<#[A-Z0-9]+\|([^>]+)>/g, '#$1')
    .replace(/<!(here|channel|everyone)[^>]*>/g, '')
    .replace(/:paperclip:[^\n]*/g, '')
    .replace(/:[a-z0-9_+\-]+:/g, '')
    .replace(/\[[^\]]*@slack-bots\.com[^\]]*\]/g, '')
    .replace(/\*使用して送信されました\*/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/(^|[\s　])[*_~]+(?=\S)|(?=\S)[*_~]+(?=$|[\s　])/g, '$1');
}

// 投稿文 → [{title:'11/17作業', lines:['けなりぃ様：ネック×5.0kg、…']}, {title:'', lines:[…]}]
function summarizeText_(raw) {
  var text = cleanSlack_(raw);
  var src = text.split('\n');
  var sections = [], sec = { title: '', lines: [] }, entry = null;
  function flushEntry() {
    if (entry) {
      sec.lines.push(entry.items.length ? entry.head + '：' + entry.items.join('、') : entry.head);
      entry = null;
    }
  }
  function flushSec() {
    flushEntry();
    if (sec.title || sec.lines.length) sections.push(sec);
    sec = { title: '', lines: [] };
  }
  for (var i = 0; i < src.length; i++) {
    var line = src[i].replace(/\s+$/, '');
    if (!line.replace(/[\s　]/g, '')) { flushEntry(); continue; }
    // 決まり文句は省く
    if (/^(特注が入りましたので共有(いた)?します|お疲れ様です|お疲れさまです|よろしくお願い(いた)?します)[。.]?$/.test(line.trim())) continue;
    // 行頭の【…】（複数可）は見出しに：【連絡】【共有】件名 → 見出し「連絡・共有」＋件名
    var h = line.match(/^[\s　]*((?:【[^】]+】[\s　]*)+)(.*)$/);
    if (h) {
      flushSec();
      sec.title = (h[1].match(/【([^】]+)】/g) || []).map(function (x) { return x.replace(/[【】]/g, ''); }).join('・');
      if (h[2]) line = h[2]; else continue;
    }
    // 行頭の「・」「●」「-」などは外す（画面側で点を付けるため）
    line = line.replace(/^([\s　]*)[・●○■□◆◇▪︎\-–—＊*]+[\s　]*/, '$1');
    if (!line.replace(/[\s　]/g, '')) continue;
    var indented = /^[\s　]/.test(line);
    var body = line.replace(/^[\s　]+/, '');
    if (indented && entry) { entry.items.push(body.replace(/[\s　]+/g, ' ')); continue; }
    flushEntry();
    // 「取引先様　品目×数」の形
    var m = body.match(/^(.+?(?:様|催事|店))[\s　]+(.+)$/);
    if (m && /[×x✕]\s*\d|\d+\s*(kg|ｋｇ|P|枚|本|c\/s|cs|個|袋)/i.test(m[2])) {
      entry = { head: m[1], items: [m[2].replace(/[\s　]+/g, ' ')] };
    } else {
      sec.lines.push(body.replace(/[\s　]{2,}/g, ' '));
    }
  }
  flushSec();
  return sections;
}

function slackApi_(method, params) {
  var token = PropertiesService.getScriptProperties().getProperty('SLACK_BOT_TOKEN');
  if (!token) throw new Error('SLACK_BOT_TOKEN が未設定です');
  var q = [];
  for (var k in params) if (params.hasOwnProperty(k)) q.push(encodeURIComponent(k) + '=' + encodeURIComponent(params[k]));
  var res = UrlFetchApp.fetch('https://slack.com/api/' + method + '?' + q.join('&'), {
    headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true
  });
  var json = JSON.parse(res.getContentText());
  if (!json.ok) throw new Error('Slack API ' + method + ': ' + json.error);
  return json;
}

function shareSheet_() {
  var ss = spreadsheet_();
  var sh = ss.getSheetByName(SHARE_SHEET);
  if (!sh) {
    sh = ss.insertSheet(SHARE_SHEET);
    sh.getRange(1, 1, 1, 3).setValues([['日付', '更新日時', 'JSON']]);
    sh.setFrozenRows(1);
    sh.getRange('A:A').setNumberFormat('@');
  }
  return sh;
}

function saveShare_(share) {
  var sh = shareSheet_();
  var json = JSON.stringify(share);
  var row = [share.date, new Date()];
  for (var i = 0; i < json.length; i += CHUNK) row.push(json.substring(i, i + CHUNK));
  var r = findRow_(sh, share.date);
  if (r) sh.getRange(r, 1, 1, sh.getLastColumn()).clearContent();
  else r = sh.getLastRow() + 1;
  sh.getRange(r, 1).setNumberFormat('@');
  sh.getRange(r, 1, 1, row.length).setValues([row]);
  cleanup_(sh, 30);
}

function loadShare_(date) {
  var sh = shareSheet_();
  var r = findRow_(sh, date);
  if (!r) return null;
  var vals = sh.getRange(r, 1, 1, sh.getLastColumn()).getValues()[0];
  var json = '';
  for (var i = 2; i < vals.length; i++) json += (vals[i] || '');
  return json ? JSON.parse(json) : null;
}

function listShares_() {
  var sh = shareSheet_();
  var n = sh.getLastRow() - 1;
  if (n < 1) return [];
  var vals = sh.getRange(2, 1, n, 1).getValues(), out = [];
  for (var i = 0; i < vals.length; i++) if (vals[i][0]) out.push(normDate_(vals[i][0]));
  out.sort();
  return out;
}

/** 動作確認用：今日の「本日の共有」を作り直してログに出す */
function testBuildShare() {
  var s = buildShare_(dateStr_(new Date()));
  Logger.log(s ? JSON.stringify(s, null, 1) : 'まとめ投稿が見つかりません');
}

// ============================================================
//  PDF（終礼ノートなど）をアプリで表示する
//   ・Slackのファイルを取り出してアプリへ渡す（合言葉が必要。Driveには置かない）
//   ・決められたチャンネルのPDFだけ
// ============================================================
var DEFAULT_PDF_CHANNELS = ['C05G46NECKV']; // 終礼ノート（#110）だけ。取引先などの資料は出さない
var PDF_MAX_BYTES = 15 * 1024 * 1024;

function pdfIds_(files) {
  var out = [];
  for (var i = 0; i < (files || []).length; i++) {
    var f = files[i];
    if (f && (f.filetype === 'pdf' || f.mimetype === 'application/pdf')) out.push({ id: f.id, pages: f.pages || 0 });
  }
  return out;
}

function pdfChannels_() {
  var v = PropertiesService.getScriptProperties().getProperty('PDF_CHANNELS');
  return v ? v.split(/[,\s]+/).filter(function (x) { return x; }) : DEFAULT_PDF_CHANNELS;
}

/** #110 の最近の終礼ノート（PDF付きの投稿）。まとめBotの投稿は除く */
function listShureiNotes_(days) {
  var channel = PropertiesService.getScriptProperties().getProperty('SHARE_CHANNEL') || 'C05G46NECKV';
  var cache = CacheService.getScriptCache();
  var ck = 'notes:' + channel + ':' + days;
  var hit = cache.get(ck);
  if (hit) return JSON.parse(hit);
  var oldest = String(Math.floor((new Date().getTime() - days * 86400000) / 1000));
  var hist = slackApi_('conversations.history', { channel: channel, oldest: oldest, limit: 100 });
  var out = [];
  for (var i = 0; i < (hist.messages || []).length; i++) {
    var m = hist.messages[i];
    if (SHARE_TITLE_RE.test(m.text || '')) continue;
    var pdfs = pdfIds_(m.files);
    if (!pdfs.length) continue;
    var d = new Date(Number(m.ts) * 1000);
    out.push({
      ts: m.ts,
      date: Utilities.formatDate(d, 'Asia/Tokyo', 'M/d'),
      time: Utilities.formatDate(d, 'Asia/Tokyo', 'H:mm'),
      day: dateStr_(d),
      text: cleanSlack_(m.text || '').replace(/\s+/g, ' ').trim().slice(0, 80),
      pdfs: pdfs
    });
  }
  cache.put(ck, JSON.stringify(out), 300);
  return out;
}

/** PDF本体（base64）を返す */
function getPdf_(id) {
  if (!/^F[A-Z0-9]+$/.test(id)) throw new Error('ファイルの指定が不正です');
  var info = slackApi_('files.info', { file: id }).file;
  if (!(info.filetype === 'pdf' || info.mimetype === 'application/pdf')) throw new Error('PDFではありません');
  var allowed = pdfChannels_(), chans = [].concat(info.channels || [], info.groups || []);
  var shares = info.shares || {};
  for (var kind in shares) if (shares.hasOwnProperty(kind)) for (var c in shares[kind]) if (shares[kind].hasOwnProperty(c)) chans.push(c);
  var ok = false;
  for (var i = 0; i < chans.length; i++) if (allowed.indexOf(chans[i]) >= 0) ok = true;
  if (!ok) throw new Error('このファイルは表示できません');
  if (info.size && info.size > PDF_MAX_BYTES) throw new Error('ファイルが大きすぎます（' + Math.round(info.size / 1048576) + 'MB）');
  var token = PropertiesService.getScriptProperties().getProperty('SLACK_BOT_TOKEN');
  var res = UrlFetchApp.fetch(info.url_private_download || info.url_private, {
    headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true, followRedirects: true
  });
  if (res.getResponseCode() !== 200) throw new Error('ダウンロードできませんでした（' + res.getResponseCode() + '）');
  var blob = res.getBlob();
  var bytes = blob.getBytes();
  if (bytes.length < 5 || String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== '%PDF') {
    throw new Error('PDFを取得できませんでした（Slackアプリに files:read の権限が必要です）');
  }
  var d = new Date(Number(info.created) * 1000);
  return { ok: true, id: id, date: Utilities.formatDate(d, 'Asia/Tokyo', 'M/d H:mm'), data: Utilities.base64Encode(bytes) };
}

/** 動作確認用：最新の終礼ノートを取得してログに出す */
function testShureiPdf() {
  var notes = listShureiNotes_(7);
  Logger.log('終礼ノート ' + notes.length + '件');
  if (!notes.length) return;
  var r = getPdf_(notes[0].pdfs[0].id);
  Logger.log(notes[0].date + ' ' + notes[0].time + ' PDF取得OK（' + Math.round(r.data.length * 0.75 / 1024) + 'KB）');
}

// ============================================================
//  ギフト予定（バランス照会のギフト品目）— 最新の1件だけ保存
// ============================================================
var GIFT_SHEET = 'gifts';

function giftSheet_() {
  var ss = spreadsheet_();
  var sh = ss.getSheetByName(GIFT_SHEET);
  if (!sh) {
    sh = ss.insertSheet(GIFT_SHEET);
    sh.getRange(1, 1, 1, 3).setValues([['取り込み日時', '元ファイル', 'JSON(分割)']]);
    sh.setFrozenRows(1);
  }
  return sh;
}

function saveGift_(gift) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sh = giftSheet_();
    var json = JSON.stringify(gift);
    var row = [new Date(), gift.sourceFile || ''];
    for (var i = 0; i < json.length; i += CHUNK) row.push(json.substring(i, i + CHUNK));
    if (sh.getLastRow() >= 2) sh.getRange(2, 1, 1, sh.getLastColumn()).clearContent();
    sh.getRange(2, 1, 1, row.length).setValues([row]);
  } finally {
    lock.releaseLock();
  }
}

function loadGift_() {
  var sh = giftSheet_();
  if (sh.getLastRow() < 2) return null;
  var vals = sh.getRange(2, 1, 1, sh.getLastColumn()).getValues()[0];
  var json = '';
  for (var i = 2; i < vals.length; i++) json += (vals[i] || '');
  if (!json) return null;
  var gift = JSON.parse(json);
  gift.updatedAt = vals[0] instanceof Date ? vals[0].toISOString() : String(vals[0]);
  return gift;
}

// ============================================================
//  取り込み時の更新通知（#110）
// ============================================================
function postUpdateNotice_(items, giftBase) {
  var props = PropertiesService.getScriptProperties();
  if (props.getProperty('UPDATE_NOTIFY') === '0') return;
  var token = props.getProperty('SLACK_BOT_TOKEN');
  if (!token) return;
  var text = buildUpdateNotice_(items, giftBase);
  if (!text) return;
  var url = props.getProperty('APP_URL');
  if (url) text += '\n<' + url + '|:iphone: MEAT LINK で見る>';
  var res = UrlFetchApp.fetch('https://slack.com/api/chat.postMessage', {
    method: 'post',
    contentType: 'application/json; charset=utf-8',
    headers: { Authorization: 'Bearer ' + token },
    payload: JSON.stringify({
      channel: props.getProperty('SLACK_CHANNEL') || 'C05G46NECKV',
      text: text,
      unfurl_links: false
    }),
    muteHttpExceptions: true
  });
  Logger.log(res.getContentText());
}

function buildUpdateNotice_(items, giftBase) {
  var plan = null, gift = false;
  for (var i = 0; i < items.length; i++) {
    if (items[i] && items[i].kind === 'gift') gift = true;
    else if (items[i] && items[i].kind === 'plan' && /^\d{4}-\d{2}-\d{2}$/.test(items[i].date)) plan = items[i].date;
  }
  var parts = [];
  if (plan) parts.push(mdDate_(plan) + '分の作業指示書');
  if (gift) {
    // ギフト予定の表示期間：取り込んだ日の2日後から7日分（共有アプリと同じ）
    var base = giftBase || new Date();
    var from = addDays_(base, 2), to = addDays_(base, 8);
    parts.push('ギフトスケジュール（' + (from.getMonth() + 1) + '/' + from.getDate() + '〜' + (to.getMonth() + 1) + '/' + to.getDate() + '）');
  }
  if (!parts.length) return '';
  return ':bell: ' + parts.join('、') + 'が更新されました！';
}

function mdDate_(ymd) {
  var a = ymd.split('-');
  var d = new Date(Number(a[0]), Number(a[1]) - 1, Number(a[2]));
  return (d.getMonth() + 1) + '月' + d.getDate() + '日(' + WEEK[d.getDay()] + ')';
}

/** エディタで実行して文面を確認する（Slackには投稿しない） */
function testUpdateNotice() {
  Logger.log(buildUpdateNotice_([{ kind: 'plan', date: dateStr_(addDays_(new Date(), 1)) }, { kind: 'gift' }]));
}

/**
 * 直近に取り込んだ作業指示書とギフト予定の更新通知を手動で #110 に投稿する
 * （通知機能を入れる前に取り込んだ分の通知や、投稿テスト用）
 */
function postLatestUpdateNotice() {
  var list = listPlans_(), latest = null;
  for (var i = 0; i < list.length; i++) {
    if (!latest || list[i].updatedAt > latest.updatedAt) latest = list[i];
  }
  var gift = loadGift_();
  var items = [];
  if (latest) items.push({ kind: 'plan', date: latest.date });
  if (gift) items.push({ kind: 'gift' });
  Logger.log(buildUpdateNotice_(items, gift ? new Date(gift.updatedAt) : null));
  postUpdateNotice_(items, gift ? new Date(gift.updatedAt) : null);
}

// ============================================================
//  社員への連絡（パート・アルバイト → Slack #102）
// ============================================================
var DEFAULT_CONTACT_CHANNEL = 'C03M65XJAFM';
var DEFAULT_SHIFT_SHEET_ID = '1_jq2tl3Wfx61p-J3EvfeHOQwIh1B5Qo5KP8UCCfPnVQ';
var CONTACT_FROM = '石田明', CONTACT_TO = '竹山朗';   // シフト表のこの2人の間（両端を含む）を一覧にする
var CONTACT_TYPES = ['報告', '連絡', '相談'];
var CONTACT_EXTRA = ['塚越　涼'];   // シフト表の範囲外でも一覧の一番下に出す名前（テスト・確認用）

function contactResponse_(p) {
  var result;
  try {
    if (!authOk_(p.key)) throw new Error('合言葉が違います。アプリを開き直してください');
    var name = String(p.name || '').replace(/\s+/g, ' ').trim();
    var text = String(p.text || '').replace(/\r\n?/g, '\n').trim();
    var type = CONTACT_TYPES.indexOf(p.type) >= 0 ? p.type : '';
    if (!name) throw new Error('名前を選んでください');
    if (!text) throw new Error('内容を入力してください');
    if (text.length > 1000) throw new Error('内容は1000文字までにしてください');
    var email = String(p.email || '').trim();
    if (email && !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) throw new Error('メールアドレスの形が正しくありません');
    var members = listContactMembers_();
    var norm = function (v) { return String(v).replace(/[\s　]/g, ''); };
    var hit = members.filter(function (m) { return norm(m) === norm(name); })[0];
    if (!hit) throw new Error('名前が一覧にありません。選び直してください');
    // 二重送信防止（同じ人・同じ内容を10分以内に受けたら投稿しない）
    var cache = CacheService.getScriptCache();
    var dupKey = 'contact_' + Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, hit + '|' + text, Utilities.Charset.UTF_8));
    if (!cache.get(dupKey)) {
      var posted = postContact_(hit, type, text, !!email);
      if (email) saveContactThread_(posted.channel, posted.ts, hit, email, type, text);
      cache.put(dupKey, '1', 600);
    }
    result = { ok: true, kind: 'contact' };
  } catch (err) {
    result = { ok: false, kind: 'contact', error: String(err && err.message || err) };
  }
  if (p.reqId) {
    try { CacheService.getScriptCache().put('res_' + String(p.reqId).slice(0, 64), JSON.stringify(result), 1800); } catch (e2) {}
  }
  var html = '<script>try{window.top.postMessage(' + JSON.stringify({ meatPortal: result }) +
    ',"*");}catch(e){}</script>' + (result.ok ? '送信しました' : 'エラー：' + result.error);
  return HtmlService.createHtmlOutput(html).setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

function slackEsc_(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

function postContact_(name, type, text, wantsMail) {
  var props = PropertiesService.getScriptProperties();
  var token = props.getProperty('SLACK_BOT_TOKEN');
  if (!token) throw new Error('送信の設定ができていません（担当者に連絡してください）');
  var channel = props.getProperty('CONTACT_CHANNEL') || DEFAULT_CONTACT_CHANNEL;
  var now = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'M/d HH:mm');
  var body = ':memo: *社員への連絡*' + (type ? '【' + type + '】' : '') + '\n' +
    '*' + slackEsc_(name) + '* さんより（' + now + '・MEAT LINK）\n' +
    slackEsc_(text).split('\n').map(function (l) { return '>' + l; }).join('\n') +
    (wantsMail ? '\n:envelope: *メールでの返事を希望しています。* このスレッドに返信すると、本人にメールで届きます（「【社内】」で始めた返信は送りません）' : '');
  var payload = { channel: channel, text: body, unfurl_links: false };
  var res = slackCall_('chat.postMessage', token, payload);
  if (!res.ok && res.error === 'not_in_channel') {
    slackCall_('conversations.join', token, { channel: channel });
    res = slackCall_('chat.postMessage', token, payload);
  }
  if (!res.ok) {
    Logger.log('社員への連絡の投稿に失敗：' + JSON.stringify(res));
    throw new Error('Slackに送れませんでした（' + res.error + '）。担当者に連絡してください');
  }
  return { channel: res.channel || channel, ts: res.ts };
}

// ============================================================
//  社員への連絡：Slackのスレッド返信 → 本人へメール
//  （5分おきのトリガーで #102 のスレッドを確認する。初回は setupContactReplies を実行）
// ============================================================
var CONTACT_SHEET = 'contact_mail';
var CONTACT_DAYS = 30;          // 送信から何日間、返信をメールで届けるか
var CONTACT_INTERNAL = /^\s*【社内】/; // この印で始まる返信はメールしない

function contactSheet_() {
  var ss = spreadsheet_();
  var sh = ss.getSheetByName(CONTACT_SHEET);
  if (!sh) {
    sh = ss.insertSheet(CONTACT_SHEET);
    sh.getRange(1, 1, 1, 9).setValues([['送信日時', 'チャンネル', 'Slack ts', '名前', 'メール', '種類', '内容', '最後に送った返信ts', 'メール送信数']]);
    sh.setFrozenRows(1);
    sh.hideSheet();
  }
  return sh;
}

function saveContactThread_(channel, ts, name, email, type, text) {
  contactSheet_().appendRow([new Date(), channel, "'" + ts, name, email, type, text, "'" + ts, 0]);
}

function checkContactReplies() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  try {
    var token = PropertiesService.getScriptProperties().getProperty('SLACK_BOT_TOKEN');
    if (!token) return;
    var sh = contactSheet_();
    var last = sh.getLastRow();
    if (last < 2) return;
    var rows = sh.getRange(2, 1, last - 1, 9).getValues();
    var limit = Date.now() - CONTACT_DAYS * 864e5;
    var names = {};
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      if (!row[4] || new Date(row[0]).getTime() < limit) continue;
      var channel = String(row[1]), ts = String(row[2]), lastTs = String(row[7] || ts);
      var res = slackGet_('conversations.replies', token, { channel: channel, ts: ts, oldest: lastTs, limit: 100 });
      if (!res.ok) { Logger.log('返信の確認に失敗：' + JSON.stringify(res)); continue; }
      var msgs = (res.messages || []).filter(function (m) {
        return m.ts !== ts && Number(m.ts) > Number(lastTs) && !m.bot_id && !m.subtype && m.user;
      });
      var sent = Number(row[8]) || 0, newLast = lastTs;
      msgs.forEach(function (m) {
        newLast = m.ts;
        var body = slackToPlain_(m.text, token, names);
        if (!body || CONTACT_INTERNAL.test(body)) return;
        var who = slackUserName_(m.user, token, names);
        sendContactMail_(row, who, body);
        sent++;
        slackCall_('chat.postMessage', token, {
          channel: channel, thread_ts: ts,
          text: ':white_check_mark: ' + row[3] + ' さんにメールで送りました' + (who ? '（' + who + ' さんの返信）' : '')
        });
      });
      if (newLast !== lastTs) {
        sh.getRange(i + 2, 8, 1, 2).setValues([["'" + newLast, sent]]);
      }
    }
  } finally {
    lock.releaseLock();
  }
}

function sendContactMail_(row, who, reply) {
  var name = String(row[3]), when = Utilities.formatDate(new Date(row[0]), 'Asia/Tokyo', 'M月d日 HH:mm');
  var body = name + ' さん\n\n' +
    'MEAT LINK「社員への連絡」で送っていただいた内容に、' + (who ? who + ' さん' : '社員') + 'から返事がありました。\n\n' +
    '―――― 返事 ――――\n' + reply + '\n\n' +
    '―――― あなたが送った内容（' + when + (row[5] ? '・' + row[5] : '') + '）――――\n' + row[6] + '\n\n' +
    '※このメールに返信しても届きません。続きはMEAT LINKの「社員への連絡」から送ってください。\n' +
    (PropertiesService.getScriptProperties().getProperty('APP_URL') || 'https://s-meat.github.io/meat-portal/') + '\n';
  var cc = PropertiesService.getScriptProperties().getProperty('CONTACT_CC') || 'cut@saiboku.co.jp';
  var opt = { name: 'MEAT LINK（ミートチーム）' };
  if (cc && cc !== '-') opt.cc = cc;
  try { MailApp.sendEmail(String(row[4]), '【MEAT LINK】社員への連絡に返事がありました', body, { name: opt.name, cc: opt.cc, noReply: true }); }
  catch (e) { MailApp.sendEmail(String(row[4]), '【MEAT LINK】社員への連絡に返事がありました', body, opt); }
}

function slackGet_(method, token, params) {
  var q = Object.keys(params).map(function (k) { return k + '=' + encodeURIComponent(params[k]); }).join('&');
  var r = UrlFetchApp.fetch('https://slack.com/api/' + method + '?' + q, {
    headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true
  });
  try { return JSON.parse(r.getContentText()); } catch (e) { return { ok: false, error: 'http_' + r.getResponseCode() }; }
}

function slackUserName_(id, token, cache) {
  if (!id) return '';
  if (cache[id] !== undefined) return cache[id];
  var res = slackGet_('users.info', token, { user: id });
  var p = res.ok && res.user ? res.user.profile || {} : {};
  cache[id] = (p.display_name || p.real_name || (res.user && res.user.real_name) || '').trim();
  return cache[id];
}

function slackToPlain_(t, token, names) {
  return String(t || '')
    .replace(/<@([A-Z0-9]+)(\|[^>]+)?>/g, function (_, id) { var n = slackUserName_(id, token, names); return n ? '@' + n : ''; })
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, '$2（$1）')
    .replace(/<(https?:[^>]+)>/g, '$1')
    .replace(/<#[A-Z0-9]+\|([^>]+)>/g, '#$1')
    .replace(/<![^>]*>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .trim();
}

/** 初回だけエディタで実行：5分おきに返信を確認するトリガーを作る（メール送信の許可も求められます） */
function setupContactReplies() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'checkContactReplies') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('checkContactReplies').timeBased().everyMinutes(5).create();
  contactSheet_();
  Logger.log('設定しました。メール送信の残り回数（今日）：' + MailApp.getRemainingDailyQuota());
}

function slackCall_(method, token, payload) {
  var r = UrlFetchApp.fetch('https://slack.com/api/' + method, {
    method: 'post',
    contentType: 'application/json; charset=utf-8',
    headers: { Authorization: 'Bearer ' + token },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });
  try { return JSON.parse(r.getContentText()); } catch (e) { return { ok: false, error: 'http_' + r.getResponseCode() }; }
}

/** シフト表（今月のタブ）のB列から、石田明さん〜竹山朗さんの名前を上から順に取り出す */
function listContactMembers_() {
  var cache = CacheService.getScriptCache();
  var hit = cache.get('contact_members');
  if (hit) return JSON.parse(hit);
  var props = PropertiesService.getScriptProperties();
  var ss = SpreadsheetApp.openById(props.getProperty('SHIFT_SHEET_ID') || DEFAULT_SHIFT_SHEET_ID);
  var sh = null, d = new Date();
  for (var i = 0; i < 3 && !sh; i++) {   // 今月 → 先月 → 先々月 の順で探す
    var t = new Date(d.getFullYear(), d.getMonth() - i, 1);
    sh = ss.getSheetByName(t.getFullYear() + '年' + (t.getMonth() + 1) + '月');
  }
  if (!sh) throw new Error('シフト表が見つかりません');
  var vals = sh.getRange(1, 2, Math.min(sh.getLastRow(), 120), 1).getDisplayValues();
  var norm = function (v) { return String(v).replace(/[\s　]/g, ''); };
  var start = -1, end = -1;
  for (var r = 0; r < vals.length; r++) {
    var n = norm(vals[r][0]);
    if (n === CONTACT_FROM && start < 0) start = r;
    if (n === CONTACT_TO) end = r;
  }
  if (start < 0 || end < start) throw new Error('シフト表に名前の範囲が見つかりません');
  var out = [];
  for (var k = start; k <= end; k++) {
    var v = String(vals[k][0]).replace(/\n/g, ' ').replace(/[\s　]+/g, '　').trim();
    if (!v || /^[\d０-９]+$/.test(v) || /タイミー|計画|人数|合計/.test(v)) continue;
    if (out.indexOf(v) < 0) out.push(v);
  }
  CONTACT_EXTRA.forEach(function (n) { if (out.indexOf(n) < 0) out.push(n); });
  cache.put('contact_members', JSON.stringify(out), 3600);
  return out;
}

/** エディタで実行：名前の一覧を確認する（Slackには投稿しない） */
function testContactMembers() {
  CacheService.getScriptCache().remove('contact_members');
  Logger.log(listContactMembers_().join(' / '));
}

// ============================================================
//  直営（期間限定）：シート「chokuei」から読み出し
//    1行目：店舗｜カテゴリ｜品名｜単位｜納品日(yyyy-MM-dd)…
//    2行目以降：数量（空欄＝なし）。数量の追加・変更はシートを直接書き換え
// ============================================================
var CHOKUEI_SHEET = 'chokuei';
function loadChokuei_() {
  var sh = spreadsheet_().getSheetByName(CHOKUEI_SHEET);
  if (!sh || sh.getLastRow() < 2) return null;
  var vals = sh.getDataRange().getValues();
  var head = vals[0], dates = [], i, j;
  for (j = 4; j < head.length; j++) dates.push(normDate_(head[j]));
  var items = [];
  for (i = 1; i < vals.length; i++) {
    var r = vals[i];
    if (!r[0] || !r[2]) continue;
    var q = {}, any = false;
    for (j = 0; j < dates.length; j++) {
      var v = r[j + 4];
      if (v !== '' && v !== null && !isNaN(Number(v)) && Number(v) !== 0) { q[dates[j]] = Number(v); any = true; }
    }
    if (any) items.push({ store: String(r[0]), cat: String(r[1] || ''), item: String(r[2]), unit: String(r[3] || ''), q: q });
  }
  return { dates: dates, items: items };
}

// ============================================================
//  シフト表（希望休アプリと同じスプレッドシートの月タブを読み取り専用で配信）
//    ?action=shift&month=YYYY-MM  （省略時は今月）
// ============================================================
function getShiftTable_(ym) {
  var now = new Date();
  var m = /^(\d{4})-(\d{1,2})$/.exec(ym || '');
  var y = m ? Number(m[1]) : now.getFullYear(), mo = m ? Number(m[2]) : now.getMonth() + 1;
  var title = y + '年' + mo + '月';
  var cache = CacheService.getScriptCache(), ck = 'shift_' + y + '_' + mo;
  var hit = cache.get(ck);
  if (hit) return JSON.parse(hit);
  var ss = SpreadsheetApp.openById(PropertiesService.getScriptProperties().getProperty('SHIFT_SHEET_ID') || DEFAULT_SHIFT_SHEET_ID);
  var sh = ss.getSheetByName(title);
  if (!sh) return { ok: false, month: y + '-' + ('0' + mo).slice(-2), error: title + 'のシフト表はまだありません' };
  var lastRow = Math.min(sh.getLastRow(), 130), lastCol = Math.min(sh.getLastColumn(), 60);
  var v = sh.getRange(1, 1, lastRow, lastCol).getDisplayValues();
  var norm = function (x) { return String(x).replace(/[\s　]/g, ''); };

  // 日付の見出し行：当月1日〜月末が並んでいる行を探す
  var hr = -1, c1 = -1, cN = -1;
  for (var r = 0; r < Math.min(12, v.length) && hr < 0; r++) {
    for (var c = 0; c < v[r].length; c++) {
      if (String(v[r][c]).trim() === '1') {
        var k = c, d = 1;
        while (k + 1 < v[r].length && Number(v[r][k + 1]) === d + 1) { k++; d++; }
        if (d >= 28) { hr = r; c1 = c; cN = k; break; }
      }
    }
  }
  if (hr < 0) return { ok: false, error: title + 'の日付の行が見つかりません' };
  var labelCol = c1;   // 名前の列：日付列より左で、名前が入っている列
  var members = {};
  try {
    var ms = ss.getSheetByName('希望休メンバー');
    if (ms) ms.getRange(2, 2, Math.max(ms.getLastRow() - 1, 1), 1).getDisplayValues().forEach(function (x) { if (norm(x[0])) members[norm(x[0])] = 1; });
  } catch (e) {}
  // 見出し行より左の列で、メンバー名が一番多く見つかる列を名前の列にする
  var best = -1, bestN = 0;
  for (var col = 0; col < c1; col++) {
    var n = 0;
    for (var rr = hr + 1; rr < v.length; rr++) if (members[norm(v[rr][col])]) n++;
    if (n > bestN) { bestN = n; best = col; }
  }
  labelCol = best >= 0 ? best : c1 - 1;

  var days = [];
  for (var cc = c1; cc <= cN; cc++) days.push({ d: Number(v[hr][cc]), w: String((v[hr + 1] || [])[cc] || '').trim() });
  var rows = [], events = [], count = [], gap = false;
  for (var i = hr + 2; i < v.length; i++) {
    var label = String(v[i][labelCol] || '').trim();
    var nl = norm(label);
    if (!nl) continue;
    var cells = [];
    for (var j = c1; j <= cN; j++) cells.push(String(v[i][j] || '').replace(/\r/g, '').trim());
    if (nl === '出勤人数') { count = cells; continue; }
    if (nl === norm(title)) { events = cells; continue; }
    if (members[nl]) {
      rows.push({ name: label.replace(/[\s　]+/g, '　'), cells: cells, sep: gap && rows.length > 0 });
      gap = false;
    } else if (rows.length) {
      gap = true;   // 小計・計画などの行：グループの区切りとして扱う
    }
  }
  var body = { ok: true, month: y + '-' + ('0' + mo).slice(-2), title: title, days: days, rows: rows, count: count, events: events,
    updatedAt: new Date().toISOString() };
  try { cache.put(ck, JSON.stringify(body), 300); } catch (e) {}
  return body;
}

/** エディタで実行して確認する */
function testShiftTable() {
  var t = getShiftTable_('');
  Logger.log(t.ok ? t.title + '：' + t.rows.length + '人、' + t.days.length + '日。先頭 ' + t.rows[0].name + ' ' + t.rows[0].cells.slice(0, 7).join('|') : t.error);
}
