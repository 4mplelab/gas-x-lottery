// ============================================================
// X 抽選ツール - Code.gs（統合版）
// ============================================================

var PROPS = PropertiesService.getScriptProperties();
var API_BASE = 'https://api.x.com/2';

// ============================================================
// Web App エントリーポイント
// ============================================================
function doGet() {
  return HtmlService.createHtmlOutputFromFile('index')
    .setTitle('X 抽選ツール')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

// ============================================================
// 設定の保存・取得
// ============================================================
function saveConfig(config) {
  PROPS.setProperty('config', JSON.stringify(config));
  return { ok: true };
}

function getConfig() {
  var raw = PROPS.getProperty('config');
  return raw ? JSON.parse(raw) : {};
}

// ============================================================
// ジョブ管理
// ============================================================
function getJobs() {
  var raw = PROPS.getProperty('jobs');
  return raw ? JSON.parse(raw) : [];
}

function saveJobs(jobs) {
  PROPS.setProperty('jobs', JSON.stringify(jobs));
}

function isValidPostUrl(url) {
  return /^https?:\/\/(www\.)?(x\.com|twitter\.com)\/[A-Za-z0-9_]{1,15}\/status\/\d+/.test(url || '');
}

function createJob(job) {
  if (!isValidPostUrl(job.postUrl)) {
    return { ok: false, error: 'ポストURLの形式が正しくありません（例: https://x.com/xxx/status/1234567890）' };
  }
  if (job.announceBaseMode === 'custom' && !isValidPostUrl(job.announcePostUrl)) {
    return { ok: false, error: '確率アップ基準ポストURLの形式が正しくありません' };
  }

  var jobs = getJobs();
  job.id = 'job_' + Date.now();
  job.status = 'waiting';
  job.createdAt = new Date().toISOString();
  job.candidates = [];
  job.winners = [];
  job.log = [];
  job.logFileId = null;

  // Driveにログファイルを作成
  try {
    var fileName = '抽選ログ_' + job.id + '.txt';
    var header = '抽選ログ: ' + job.id + '\n'
      + '作成日時: ' + new Date().toLocaleString('ja-JP') + '\n'
      + 'ポストURL: ' + job.postUrl + '\n'
      + '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n';
    var file = DriveApp.createFile(fileName, header, MimeType.PLAIN_TEXT);
    job.logFileId = file.getId();
  } catch(e) {
    job.logFileId = null;
  }

  jobs.push(job);
  saveJobs(jobs);
  return { ok: true, jobId: job.id };
}

function updateJob(jobId, updates) {
  var jobs = getJobs();
  var idx = jobs.findIndex(function(j) { return j.id === jobId; });
  if (idx === -1) return { ok: false, error: 'ジョブが見つかりません' };
  jobs[idx] = Object.assign(jobs[idx], updates);
  saveJobs(jobs);
  return { ok: true };
}

function updateJobContent(jobId, updates) {
  if (!isValidPostUrl(updates.postUrl)) {
    return { ok: false, error: 'ポストURLの形式が正しくありません（例: https://x.com/xxx/status/1234567890）' };
  }
  if (updates.announceBaseMode === 'custom' && !isValidPostUrl(updates.announcePostUrl)) {
    return { ok: false, error: '確率アップ基準ポストURLの形式が正しくありません' };
  }

  var jobs = getJobs();
  var idx = jobs.findIndex(function(j) { return j.id === jobId; });
  if (idx === -1) return { ok: false, error: 'ジョブが見つかりません' };
  if (jobs[idx].status !== 'waiting') {
    return { ok: false, error: 'このジョブは既に抽選が実行されているため編集できません' };
  }
  jobs[idx] = Object.assign(jobs[idx], updates);
  saveJobs(jobs);
  return { ok: true };
}

function deleteJob(jobId) {
  var jobs = getJobs().filter(function(j) { return j.id !== jobId; });
  saveJobs(jobs);
  return { ok: true };
}

function getJob(jobId) {
  return getJobs().find(function(j) { return j.id === jobId; }) || null;
}

// ============================================================
// トリガー管理
// ============================================================
function setupTrigger() {
  ScriptApp.getProjectTriggers().forEach(function(t) {
    if (t.getHandlerFunction() === 'runScheduledJobs') {
      ScriptApp.deleteTrigger(t);
    }
  });
  ScriptApp.newTrigger('runScheduledJobs')
    .timeBased()
    .everyMinutes(1)
    .create();
  return { ok: true };
}

function deleteTrigger() {
  ScriptApp.getProjectTriggers().forEach(function(t) {
    if (t.getHandlerFunction() === 'runScheduledJobs') {
      ScriptApp.deleteTrigger(t);
    }
  });
  return { ok: true };
}

function getTriggerStatus() {
  var active = ScriptApp.getProjectTriggers().some(function(t) {
    return t.getHandlerFunction() === 'runScheduledJobs';
  });
  return { active: active };
}

// ============================================================
// スケジュール実行（トリガーから呼ばれる）
// ============================================================
function runScheduledJobs() {
  var jobs = getJobs();
  var now = new Date();
  jobs.forEach(function(job) {
    if (job.status !== 'waiting') return;
    var scheduleAt = new Date(job.scheduleAt);
    if (now >= scheduleAt) {
      try {
        executeJob(job.id);
      } catch(e) {
        addLog(job.id, 'エラー: ' + e.message);
        flushLogToDrive(job.id);
        updateJob(job.id, { status: 'error' });
      }
    }
  });
}

// ============================================================
// キーワード一致数カウント（大文字小文字を区別しない）
// ============================================================
function countKeywords(text, keywords) {
  if (!text || !keywords || keywords.length === 0) return 0;
  var lower = text.toLowerCase();
  var count = 0;
  keywords.forEach(function(kw) {
    if (kw && lower.indexOf(kw.toLowerCase()) !== -1) count++;
  });
  return count;
}

// ============================================================
// ジョブ実行（抽選）
// ============================================================
function executeJob(jobId) {
  var job = getJob(jobId);
  if (!job) throw new Error('ジョブが見つかりません');

  updateJob(jobId, { status: 'running' });

  var postId = extractPostId(job.postUrl);
  var config = getConfig();

  addLog(jobId, '━━━ 抽選処理を開始します ━━━');
  addLog(jobId, '対象ポストID: ' + postId);

  // 確率アップ設定
  var announceBaseMode = job.announceBaseMode || 'all';
  var keywordTargets = job.keywordTargets || ['quote'];
  var weightBothBonus = (job.weightBothBonus != null) ? Number(job.weightBothBonus) : 1;

  // 基準タイムスタンプの決定
  var announceTimestamp = null;
  if (announceBaseMode === 'custom' && job.announcePostUrl) {
    var announcePostId = extractPostId(job.announcePostUrl);
    try {
      var tweetData = fetchTweetTimestamp(announcePostId, config);
      announceTimestamp = tweetData ? tweetData.created_at : null;
      var announceJst = announceTimestamp
        ? new Date(new Date(announceTimestamp).getTime() + 9*60*60*1000).toISOString().replace('T',' ').slice(0,19) + ' JST'
        : null;
      addLog(jobId, '確率アップ基準ポストID: ' + announcePostId);
      addLog(jobId, '確率アップ基準時刻: ' + (announceJst || '取得失敗'));
    } catch(e) {
      addLog(jobId, '基準ポスト時刻取得失敗（スキップ）: ' + e.message);
    }
  } else {
    addLog(jobId, '確率アップ基準: 制限なし（全引用・リプライが対象）');
  }

  // 参加条件フラグ
  var requireLike          = !!job.requireLike;
  var requireRepostOrQuote = !!job.requireRepostOrQuote;
  var requireRepost        = !!job.requireRepost;
  var requireQuote         = !!job.requireQuote;
  // キーワード（未設定の場合はボーナスなし）
  var keywords = (job.keywords && job.keywords.length > 0)
    ? job.keywords.filter(function(k) {
        var text = (k && k.text != null) ? k.text : k;
        return text && String(text).trim() !== '';
      })
    : [];

  addLog(jobId, '─── 参加条件設定 ───');
  addLog(jobId, '  いいね必須: ' + (requireLike ? 'ON' : 'OFF'));
  addLog(jobId, '  リポスト or 引用必須: ' + (requireRepostOrQuote ? 'ON' : 'OFF'));
  addLog(jobId, '  リポスト必須: ' + (requireRepost ? 'ON' : 'OFF'));
  addLog(jobId, '  引用必須: ' + (requireQuote ? 'ON' : 'OFF'));
  addLog(jobId, '  両方ボーナス: ' + weightBothBonus + '票');
  if (keywords.length > 0) {
    addLog(jobId, '  キーワード対象: ' + keywordTargets.join(', '));
    addLog(jobId, '  キーワード/票: ' + keywords.map(function(kw) { return (kw.text || kw) + '(' + (kw.weight || 1) + '票)'; }).join(', '));
  } else {
    addLog(jobId, '  キーワード: なし');
  }

  // ① いいねユーザー取得
  var likers = {};
  if (requireLike) {
    addLog(jobId, '─── いいねユーザー取得中... ───');
    var likingUsers = fetchLikingUsers(postId, config);
    likingUsers.forEach(function(u) { likers[u.id] = u; });
    addLog(jobId, '  取得件数: ' + Object.keys(likers).length + '人');
  }

  // ② リポストユーザー取得
  var reposters = {};
  addLog(jobId, '─── リポストユーザー取得中... ───');
  var retweeters = fetchRetweeters(postId, config);
  retweeters.forEach(function(u) { reposters[u.id] = u; });
  addLog(jobId, '  取得件数: ' + Object.keys(reposters).length + '人');

  // ③ 引用ユーザー取得（ユーザーごとに全件を時系列順で保持）
  var quoteListMap = {}; // { userId: [post1, post2, ...] }
  addLog(jobId, '─── 引用ユーザー取得中... ───');
  var quoteUsers = fetchQuoteTweetUsers(postId, config, announceTimestamp);
  var quoteAllCount = 0;
  quoteUsers.forEach(function(u) {
    quoteAllCount++;
    if (!quoteListMap[u.id]) quoteListMap[u.id] = [];
    quoteListMap[u.id].push(u);
  });
  Object.keys(quoteListMap).forEach(function(id) {
    quoteListMap[id].sort(function(a, b) { return new Date(a.created_at) - new Date(b.created_at); });
  });
  addLog(jobId, '  取得件数（フィルタ前）: ' + quoteAllCount + '件');
  addLog(jobId, '  有効件数（重複排除後）: ' + Object.keys(quoteListMap).length + '人');

  // ④ リプライユーザー取得（キーワード対象に reply が含まれる場合のみ・全件時系列順）
  var replyListMap = {}; // { userId: [post1, post2, ...] }
  if (keywords.length > 0 && keywordTargets.indexOf('reply') !== -1) {
    addLog(jobId, '─── リプライユーザー取得中... ───');
    var replyUsers = fetchReplyUsers(postId, config, announceTimestamp);
    replyUsers.forEach(function(u) {
      if (!replyListMap[u.id]) replyListMap[u.id] = [];
      replyListMap[u.id].push(u);
    });
    Object.keys(replyListMap).forEach(function(id) {
      replyListMap[id].sort(function(a, b) { return new Date(a.created_at) - new Date(b.created_at); });
    });
    addLog(jobId, '  有効件数（重複排除後）: ' + Object.keys(replyListMap).length + '人');
  }

  // ⑤ 全ユーザーIDを集約
  var allUserIds = new Set();
  if (requireLike) {
    Object.keys(likers).forEach(function(id) { allUserIds.add(id); });
  } else {
    Object.keys(reposters).forEach(function(id) { allUserIds.add(id); });
    Object.keys(quoteListMap).forEach(function(id) { allUserIds.add(id); });
  }
  addLog(jobId, '─── ユーザー集約 ───');
  addLog(jobId, '  ユニークユーザー数: ' + allUserIds.size + '人');

  if (allUserIds.size === 0) {
    flushLogToProps(jobId);
    updateJob(jobId, { status: 'error' });
    addLog(jobId, 'エラー: 有効なエントリーがありません');
    flushLogToDrive(jobId);
    return;
  }

  // ⑥ 票数・重み計算
  var entryMap = {};
  var skippedCount = 0;
  allUserIds.forEach(function(id) {
    var hasLike   = !!likers[id];
    var hasRepost = !!reposters[id];
    var hasQuote  = !!quoteListMap[id];

    // 必須条件チェック
    if (requireLike && !hasLike) { skippedCount++; return; }
    if (requireRepostOrQuote && !hasRepost && !hasQuote) { skippedCount++; return; }
    if (requireRepost && !hasRepost) { skippedCount++; return; }
    if (requireQuote && !hasQuote) { skippedCount++; return; }

    var tickets = 0;
    var detail = [];

    // 基本1票
    tickets += 1;
    detail.push('基本1票');

    // 確率アップ①：リポスト＋引用の両方ボーナス
    if (hasRepost && hasQuote && weightBothBonus > 0) {
      tickets += weightBothBonus;
      detail.push('両方+' + weightBothBonus + '票');
    }

    // 確率アップ②：キーワードマッチ（時系列順に処理・各キーワードは最初のマッチのみ有効）
    if (keywords.length > 0) {
      var allPosts = [];
      if (keywordTargets.indexOf('quote') !== -1 && quoteListMap[id]) {
        allPosts = allPosts.concat(quoteListMap[id]);
      }
      if (keywordTargets.indexOf('reply') !== -1 && replyListMap[id]) {
        allPosts = allPosts.concat(replyListMap[id]);
      }
      allPosts.sort(function(a, b) { return new Date(a.created_at) - new Date(b.created_at); });

      var matchedKwMap = {}; // kwText → weight（マッチ済みのみ記録）
      allPosts.forEach(function(post) {
        if (!post.text) return;
        keywords.forEach(function(kw) {
          var kwText   = kw.text   != null ? String(kw.text)        : String(kw);
          var kwWeight = kw.weight != null ? Number(kw.weight) : 1;
          if (!kwText || matchedKwMap[kwText] !== undefined) return; // マッチ済みはスキップ
          if (post.text.toLowerCase().indexOf(kwText.toLowerCase()) !== -1) {
            matchedKwMap[kwText] = kwWeight;
          }
        });
      });

      var totalKwBonus = 0;
      var kwDetails = [];
      Object.keys(matchedKwMap).forEach(function(kwText) {
        totalKwBonus += matchedKwMap[kwText];
        kwDetails.push(kwText + '(+' + matchedKwMap[kwText] + '票)');
      });
      if (totalKwBonus > 0) {
        tickets += totalKwBonus;
        detail.push('キーワードボーナス+' + totalKwBonus + '票（' + kwDetails.join(', ') + '）');
      }
    }

    var u = likers[id] || reposters[id] || (quoteListMap[id] && quoteListMap[id][0]);
    entryMap[id] = {
      id: id,
      username: u.username || id,
      name: u.name || '',
      tickets: tickets,
      detail: detail.join(' / '),
    };
  });

  var eligible = Object.values(entryMap);

  // 条件チェック結果ログ
  addLog(jobId, '─── 条件チェック結果 ───');
  addLog(jobId, '  条件不足で除外: ' + skippedCount + '人');
  addLog(jobId, '  有効エントリー: ' + eligible.length + '人');

  // 票数分布ログ
  if (eligible.length > 0) {
    var ticketDist = {};
    var totalTickets = 0;
    eligible.forEach(function(e) {
      ticketDist[e.tickets] = (ticketDist[e.tickets] || 0) + 1;
      totalTickets += e.tickets;
    });
    addLog(jobId, '─── 票数分布 ───');
    Object.keys(ticketDist).sort(function(a,b){return a-b;}).forEach(function(t) {
      addLog(jobId, '  ' + t + '票: ' + ticketDist[t] + '人');
    });
    addLog(jobId, '  合計票数: ' + totalTickets + '票');
  }

  if (eligible.length === 0) {
    flushLogToProps(jobId);
    updateJob(jobId, { status: 'error' });
    addLog(jobId, 'エラー: 有効なエントリーがありません');
    flushLogToDrive(jobId);
    return;
  }

  // ⑦ 重み付き抽選（当選数×3倍を候補として選出）
  var bufferSize = Math.min(job.winnerCount * 3, eligible.length);
  addLog(jobId, '─── 抽選実行 ───');
  addLog(jobId, '  当選人数: ' + job.winnerCount + '名 / 候補バッファ: ' + bufferSize + '名');
  var selected = weightedSample(eligible, bufferSize);

  // 各ユーザーの票数詳細・候補者選出結果はDriveにのみ書き出し（ScriptPropertiesには保存しない）
  var detailLines = '─── 各ユーザーの票数詳細 ───\n';
  eligible.forEach(function(e) {
    detailLines += '  @' + e.username + ' → ' + e.tickets + '票 (' + e.detail + ')\n';
  });
  detailLines += '─── 候補者選出結果 ───\n';
  selected.forEach(function(u, i) {
    detailLines += '  ' + (i+1) + '位: @' + u.username + '（' + u.tickets + '票 / ' + u.detail + '）\n';
  });
  // DriveログファイルにdetailLinesを追記用に保持（flushLogToDriveで書き出す）
  DETAIL_BUFFER[jobId] = detailLines;

  var candidates = selected.map(function(u) {
    return {
      id: u.id,
      username: u.username,
      name: u.name,
      tickets: u.tickets,
      ticketDetail: u.detail,
      followChecked: false,
      followOk: null,
    };
  });

  updateJob(jobId, {
    status: 'pending_follow_check',
    candidates: candidates,
  });
  addLog(jobId, '━━━ 抽選完了。フォロー確認待ちです ━━━');
  flushLogToDrive(jobId);
  sendCompletionEmail(jobId);
}

// ============================================================
// 重み付きランダムサンプリング（非復元）
// ============================================================
function weightedSample(entries, n) {
  var pool = entries.slice(); // コピー
  var result = [];
  for (var i = 0; i < n && pool.length > 0; i++) {
    var totalTickets = pool.reduce(function(sum, e) { return sum + e.tickets; }, 0);
    var rand = Math.random() * totalTickets;
    var cumulative = 0;
    var chosen = -1;
    for (var j = 0; j < pool.length; j++) {
      cumulative += pool[j].tickets;
      if (rand < cumulative) { chosen = j; break; }
    }
    if (chosen === -1) chosen = pool.length - 1;
    result.push(pool[chosen]);
    pool.splice(chosen, 1); // 選んだ人を除外（非復元）
  }
  return result;
}

// ============================================================
// フォロー確認後の確定・発表・DM送信
// ============================================================
function confirmAndAnnounce(jobId) {
  var job = getJob(jobId);
  if (!job) return { ok: false, error: 'ジョブが見つかりません' };

  var config = getConfig();
  var postId = extractPostId(job.postUrl);

  var winners = job.candidates.filter(function(c) {
    return c.followChecked && c.followOk !== false;
  }).slice(0, job.winnerCount);

  if (winners.length < job.winnerCount) {
    return { ok: false, error: '当選者が足りません（' + winners.length + '/' + job.winnerCount + '人）。次点候補を確認してください。' };
  }

  addLog(jobId, '当選者確定: ' + winners.map(function(w) { return '@' + w.username; }).join(', '));

  // 発表投稿（任意：announceTypeが設定されている場合のみ）
  if (job.announceType) {
    var mentionText = winners.map(function(w) { return '@' + w.username; }).join(' ');
    var announceText = job.announceTemplate
      ? job.announceTemplate.replace('{winners}', mentionText)
      : '当選者発表🎉 ' + mentionText + ' おめでとうございます！';

    var tweetPayload = { text: announceText };
    if (job.announceType === 'reply') {
      tweetPayload.reply = { in_reply_to_tweet_id: postId };
    } else {
      tweetPayload.quote_tweet_id = postId;
    }

    var tweetRes = postTweet(tweetPayload, config);
    addLog(jobId, '発表投稿完了: ' + JSON.stringify(tweetRes));
  } else {
    addLog(jobId, '発表投稿スキップ（未設定）');
  }

  // DM送信（任意：dmTemplateが設定されている場合のみ）
  if (job.dmTemplate) {
    winners.forEach(function(w) {
      try {
        sendDm(w.id, job.dmTemplate, config);
        addLog(jobId, 'DM送信: @' + w.username);
      } catch(e) {
        addLog(jobId, 'DM送信エラー @' + w.username + ': ' + e.message);
      }
      Utilities.sleep(1000);
    });
  } else {
    addLog(jobId, 'DM送信スキップ（未設定）');
  }

  updateJob(jobId, { status: 'done', winners: winners });
  addLog(jobId, '完了');
  flushLogToDrive(jobId);
  return { ok: true };
}

// ============================================================
// フォロー確認の更新（当選者が揃ったら自動done）
// ============================================================
function updateFollowCheck(jobId, candidateId, followOk) {
  var job = getJob(jobId);
  if (!job) return { ok: false };
  job.candidates = job.candidates.map(function(c) {
    if (c.id === candidateId) {
      c.followChecked = true;
      c.followOk = followOk;
    }
    return c;
  });

  // 発表・DM設定が両方ない場合は当選者が揃った時点で自動done
  var noAnnounce = !job.announceType && !job.dmTemplate;
  if (noAnnounce) {
    var confirmed = job.candidates.filter(function(c) {
      return c.followChecked && c.followOk !== false;
    }).length;
    if (confirmed >= job.winnerCount) {
      var winners = job.candidates.filter(function(c) {
        return c.followChecked && c.followOk !== false;
      }).slice(0, job.winnerCount);
      job.status = 'done';
      job.winners = winners;
      addLog(jobId, '当選者確定（自動完了）: ' + winners.map(function(w) { return '@' + w.username; }).join(', '));
      saveJobs(getJobs().map(function(j) { return j.id === jobId ? job : j; }));
      flushLogToDrive(jobId);
      return { ok: true };
    }
  }

  saveJobs(getJobs().map(function(j) { return j.id === jobId ? job : j; }));
  return { ok: true };
}

// ============================================================
// ユーザーのpublic_metricsを一括取得（100件ずつ）
// ============================================================
function fetchUserPublicMetrics(userIds, config) {
  var userMap = {};
  for (var i = 0; i < userIds.length; i += 100) {
    var chunk = userIds.slice(i, i + 100);
    var url = API_BASE + '/users';
    var params = { ids: chunk.join(','), 'user.fields': 'public_metrics,username,name' };
    var res = bearerGet(url, params, config);
    if (res.data) {
      res.data.forEach(function(u) { userMap[u.id] = u; });
    }
    Utilities.sleep(300);
  }
  return userMap;
}

// ============================================================
// ユーザー名からIDを取得
// ============================================================
function fetchUserIdByUsername(username, config) {
  var url = API_BASE + '/users/by/username/' + username;
  var params = { 'user.fields': 'public_metrics' };
  var res = bearerGet(url, params, config);
  return res.data || null;
}

// ============================================================
// フォロー確認コスト試算
// ============================================================
function estimateFollowCheckCost(jobId) {
  var job = getJob(jobId);
  if (!job) return { ok: false, error: 'ジョブが見つかりません' };

  var config = getConfig();
  var candidates = job.candidates || [];
  var followAccounts = job.followAccounts || [];

  if (followAccounts.length === 0) {
    return { ok: false, error: 'フォロー確認アカウントが設定されていません' };
  }

  // 確認アカウントのフォロワー数を取得
  var followersTotal = 0;
  var followAccountDetails = [];
  followAccounts.forEach(function(username) {
    try {
      var u = fetchUserIdByUsername(username, config);
      if (u && u.public_metrics) {
        var fc = u.public_metrics.followers_count || 0;
        followersTotal += fc;
        followAccountDetails.push({ username: username, followers_count: fc });
      }
    } catch(e) {}
  });

  // 候補者のフォロー数を取得
  var candidateIds = candidates.map(function(c) { return c.id; });
  var candidateMetrics = fetchUserPublicMetrics(candidateIds, config);
  var followingTotal = 0;
  var candidateDetails = [];
  candidates.forEach(function(c) {
    var m = candidateMetrics[c.id];
    var fc = m && m.public_metrics ? m.public_metrics.following_count : 0;
    followingTotal += fc;
    candidateDetails.push({ username: c.username, following_count: fc });
  });

  // コスト計算（$0.01/リソース）
  var followersCost = followersTotal * 0.01;
  var followingCost = followingTotal * 0.01;
  var recommended = followersCost <= followingCost ? 'followers' : 'following';

  return {
    ok: true,
    followers: {
      totalResources: followersTotal,
      estimatedCost: followersCost,
      details: followAccountDetails,
    },
    following: {
      totalResources: followingTotal,
      estimatedCost: followingCost,
      details: candidateDetails,
    },
    recommended: recommended,
  };
}

// ============================================================
// 自動フォロー確認実行
// ============================================================
function executeAutoFollowCheck(jobId, method) {
  var job = getJob(jobId);
  if (!job) return { ok: false, error: 'ジョブが見つかりません' };

  var config = getConfig();
  var candidates = job.candidates || [];
  var followAccounts = job.followAccounts || [];

  if (followAccounts.length === 0) {
    return { ok: false, error: 'フォロー確認アカウントが設定されていません' };
  }

  addLog(jobId, '─── 自動フォロー確認開始（方式: ' + method + '）───');

  // フォロー確認アカウントのIDを取得
  var followAccountIds = [];
  followAccounts.forEach(function(username) {
    try {
      var u = fetchUserIdByUsername(username, config);
      if (u) followAccountIds.push({ id: u.id, username: username });
    } catch(e) {
      addLog(jobId, '  アカウント取得失敗: @' + username + ' - ' + e.message);
    }
  });

  if (followAccountIds.length === 0) {
    return { ok: false, error: 'フォロー確認アカウントのID取得に失敗しました' };
  }

  var results = {}; // candidateId → { account: bool, ... }
  candidates.forEach(function(c) { results[c.id] = {}; });

  if (method === 'followers') {
    // 確認アカウントのフォロワー一覧を取得してcandidateが含まれるか確認
    followAccountIds.forEach(function(account) {
      addLog(jobId, '  @' + account.username + ' のフォロワーを取得中...');
      var followerIds = fetchAllFollowers(account.id, config);
      addLog(jobId, '  @' + account.username + ': ' + followerIds.size + '人取得');
      candidates.forEach(function(c) {
        results[c.id][account.username] = followerIds.has(c.id);
      });
      Utilities.sleep(500);
    });
  } else {
    // 候補者のフォロー一覧を取得して確認アカウントが含まれるか確認
    candidates.forEach(function(c) {
      addLog(jobId, '  @' + c.username + ' のフォロー中を取得中...');
      var followingIds = fetchAllFollowing(c.id, config);
      addLog(jobId, '  @' + c.username + ': フォロー中 ' + followingIds.size + '人');
      followAccountIds.forEach(function(account) {
        results[c.id][account.username] = followingIds.has(account.id);
      });
      Utilities.sleep(500);
    });
  }

  // 全確認アカウントをフォローしているか判定してcandidatesを更新
  var updatedCount = 0;
  job.candidates = job.candidates.map(function(c) {
    var allFollowed = followAccountIds.every(function(account) {
      return results[c.id][account.username] === true;
    });
    c.followChecked = true;
    c.followOk = allFollowed;
    var detail = followAccountIds.map(function(a) {
      return '@' + a.username + ': ' + (results[c.id][a.username] ? '✅' : '❌');
    }).join(' / ');
    addLog(jobId, '  @' + c.username + ' → ' + (allFollowed ? 'OK' : 'NG') + ' (' + detail + ')');
    updatedCount++;
    return c;
  });

  // 自動done判定
  var noAnnounce = !job.announceType && !job.dmTemplate;
  if (noAnnounce) {
    var confirmed = job.candidates.filter(function(c) {
      return c.followChecked && c.followOk !== false;
    }).length;
    if (confirmed >= job.winnerCount) {
      var winners = job.candidates.filter(function(c) {
        return c.followChecked && c.followOk !== false;
      }).slice(0, job.winnerCount);
      job.status = 'done';
      job.winners = winners;
      addLog(jobId, '当選者確定（自動完了）: ' + winners.map(function(w) { return '@' + w.username; }).join(', '));
    }
  }

  saveJobs(getJobs().map(function(j) { return j.id === jobId ? job : j; }));
  addLog(jobId, '─── 自動フォロー確認完了（' + updatedCount + '人処理）───');
  flushLogToDrive(jobId);
  return { ok: true };
}

// ============================================================
// フォロワー一覧を全件取得（IDのSetで返す）
// ============================================================
function fetchAllFollowers(userId, config) {
  var ids = new Set();
  var nextToken = null;
  var maxPages = 50; // 最大5,000人
  for (var i = 0; i < maxPages; i++) {
    var params = { max_results: '1000' };
    if (nextToken) params.pagination_token = nextToken;
    var url = API_BASE + '/users/' + userId + '/followers';
    var res = bearerGet(url, params, config);
    if (res.data) res.data.forEach(function(u) { ids.add(u.id); });
    nextToken = res.meta && res.meta.next_token ? res.meta.next_token : null;
    if (!nextToken) break;
    Utilities.sleep(500);
  }
  return ids;
}

// ============================================================
// フォロー中一覧を全件取得（IDのSetで返す）
// ============================================================
function fetchAllFollowing(userId, config) {
  var ids = new Set();
  var nextToken = null;
  var maxPages = 50; // 最大5,000人
  for (var i = 0; i < maxPages; i++) {
    var params = { max_results: '1000' };
    if (nextToken) params.pagination_token = nextToken;
    var url = API_BASE + '/users/' + userId + '/following';
    var res = bearerGet(url, params, config);
    if (res.data) res.data.forEach(function(u) { ids.add(u.id); });
    nextToken = res.meta && res.meta.next_token ? res.meta.next_token : null;
    if (!nextToken) break;
    Utilities.sleep(500);
  }
  return ids;
}

// ============================================================
// 接続テスト
// ============================================================
function testConnection() {
  var config = getConfig();
  try {
    var url = API_BASE + '/users/me';
    var res = oauthGet(url, {}, config);
    if (res.data) {
      return { ok: true, username: res.data.username, name: res.data.name };
    }
    return { ok: false, error: JSON.stringify(res) };
  } catch(e) {
    return { ok: false, error: e.message };
  }
}

// ============================================================
// X API - ポストのタイムスタンプ取得
// ============================================================
function fetchTweetTimestamp(tweetId, config) {
  var url = API_BASE + '/tweets/' + tweetId;
  var params = { 'tweet.fields': 'created_at' };
  var res = bearerGet(url, params, config);
  return res.data || null;
}

// ============================================================
// X API - いいねユーザー取得（OAuth 1.0a）
// ============================================================
function fetchLikingUsers(postId, config) {
  var users = [];
  var nextToken = null;
  var maxPages = 20;
  for (var i = 0; i < maxPages; i++) {
    var params = { max_results: '100', 'user.fields': 'username,name' };
    if (nextToken) params.pagination_token = nextToken;
    var url = API_BASE + '/tweets/' + postId + '/liking_users';
    var res = oauthGet(url, params, config);
    if (res.data) users = users.concat(res.data);
    nextToken = res.meta && res.meta.next_token ? res.meta.next_token : null;
    if (!nextToken) break;
    Utilities.sleep(500);
  }
  return users;
}

// ============================================================
// X API - リポストユーザー取得（Bearer Token）
// ============================================================
function fetchRetweeters(postId, config) {
  var users = [];
  var nextToken = null;
  var maxPages = 20;
  for (var i = 0; i < maxPages; i++) {
    var params = { max_results: '100', 'user.fields': 'username,name' };
    if (nextToken) params.pagination_token = nextToken;
    var url = API_BASE + '/tweets/' + postId + '/retweeted_by';
    var res = bearerGet(url, params, config);
    if (res.data) users = users.concat(res.data);
    nextToken = res.meta && res.meta.next_token ? res.meta.next_token : null;
    if (!nextToken) break;
    Utilities.sleep(500);
  }
  return users;
}

// ============================================================
// X API - 引用ユーザー取得（アナウンスポスト以降のみ）
// ============================================================
function fetchQuoteTweetUsers(postId, config, announceTimestamp) {
  var users = [];
  var nextToken = null;
  var maxPages = 20;
  for (var i = 0; i < maxPages; i++) {
    var params = {
      max_results: '100',
      'tweet.fields': 'created_at,author_id,text',
      'expansions': 'author_id',
      'user.fields': 'username,name',
    };
    if (nextToken) params.pagination_token = nextToken;
    var url = API_BASE + '/tweets/' + postId + '/quote_tweets';
    var res = bearerGet(url, params, config);

    if (res.data && res.includes && res.includes.users) {
      var userById = {};
      res.includes.users.forEach(function(u) { userById[u.id] = u; });

      res.data.forEach(function(tweet) {
        // アナウンスポスト以前の引用は除外
        if (announceTimestamp && new Date(tweet.created_at) <= new Date(announceTimestamp)) return;
        var author = userById[tweet.author_id];
        if (!author) return;
        users.push({
          id: author.id,
          username: author.username,
          name: author.name,
          created_at: tweet.created_at,
          text: tweet.text || '',
        });
      });
    }

    nextToken = res.meta && res.meta.next_token ? res.meta.next_token : null;
    if (!nextToken) break;
    Utilities.sleep(500);
  }
  return users;
}

// ============================================================
// X API - リプライユーザー取得（search/recent・Bearer Token）
// ============================================================
function fetchReplyUsers(postId, config, announceTimestamp) {
  var users = [];
  var nextToken = null;
  var maxPages = 20;
  for (var i = 0; i < maxPages; i++) {
    var params = {
      query: 'in_reply_to_tweet_id:' + postId,
      max_results: '100',
      'tweet.fields': 'created_at,author_id,text',
      'expansions': 'author_id',
      'user.fields': 'username,name',
    };
    if (nextToken) params.next_token = nextToken;
    var url = API_BASE + '/tweets/search/recent';
    var res = bearerGet(url, params, config);

    if (res.data && res.includes && res.includes.users) {
      var userById = {};
      res.includes.users.forEach(function(u) { userById[u.id] = u; });
      res.data.forEach(function(tweet) {
        if (announceTimestamp && new Date(tweet.created_at) <= new Date(announceTimestamp)) return;
        var author = userById[tweet.author_id];
        if (!author) return;
        users.push({
          id: author.id,
          username: author.username,
          name: author.name,
          created_at: tweet.created_at,
          text: tweet.text || '',
        });
      });
    }

    nextToken = res.meta && res.meta.next_token ? res.meta.next_token : null;
    if (!nextToken) break;
    Utilities.sleep(500);
  }
  return users;
}

// ============================================================
// X API - ツイート投稿（OAuth 1.0a）
// ============================================================
function postTweet(payload, config) {
  var url = API_BASE + '/tweets';
  return oauthPost(url, payload, config);
}

// ============================================================
// X API - DM送信（OAuth 1.0a）
// ============================================================
function sendDm(userId, text, config) {
  var url = API_BASE + '/dm_conversations/with/' + userId + '/messages';
  return oauthPost(url, { text: text }, config);
}

// ============================================================
// OAuth 1.0a GETリクエスト
// ============================================================
function oauthGet(baseUrl, queryParams, config) {
  var authHeader = buildOauthHeader('GET', baseUrl, queryParams, config);
  var queryString = buildQueryString(queryParams);
  var fullUrl = queryString ? baseUrl + '?' + queryString : baseUrl;
  var response = UrlFetchApp.fetch(fullUrl, {
    method: 'GET',
    headers: { 'Authorization': authHeader },
    muteHttpExceptions: true,
  });
  return JSON.parse(response.getContentText());
}

// ============================================================
// OAuth 1.0a POSTリクエスト
// ============================================================
function oauthPost(baseUrl, bodyPayload, config) {
  var authHeader = buildOauthHeader('POST', baseUrl, {}, config);
  var response = UrlFetchApp.fetch(baseUrl, {
    method: 'POST',
    headers: {
      'Authorization': authHeader,
      'Content-Type': 'application/json',
    },
    payload: JSON.stringify(bodyPayload),
    muteHttpExceptions: true,
  });
  return JSON.parse(response.getContentText());
}

// ============================================================
// Bearer Token GETリクエスト
// ============================================================
function bearerGet(baseUrl, queryParams, config) {
  var queryString = buildQueryString(queryParams);
  var fullUrl = queryString ? baseUrl + '?' + queryString : baseUrl;
  var response = UrlFetchApp.fetch(fullUrl, {
    method: 'GET',
    headers: { 'Authorization': 'Bearer ' + config.bearerToken },
    muteHttpExceptions: true,
  });
  return JSON.parse(response.getContentText());
}

// ============================================================
// OAuth 1.0a 署名生成
// ============================================================
function buildOauthHeader(method, baseUrl, queryParams, config) {
  var timestamp = Math.floor(Date.now() / 1000).toString();
  var nonce = Utilities.base64Encode(Utilities.getUuid()).replace(/[^a-zA-Z0-9]/g, '');

  var oauthParams = {
    oauth_consumer_key:     config.apiKey,
    oauth_nonce:            nonce,
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp:        timestamp,
    oauth_token:            config.accessToken,
    oauth_version:          '1.0',
  };

  var allParams = Object.assign({}, oauthParams);
  if (method === 'GET') Object.assign(allParams, queryParams);

  var sortedKeys = Object.keys(allParams).sort();
  var paramString = sortedKeys.map(function(k) {
    return pct(k) + '=' + pct(allParams[k]);
  }).join('&');

  var signatureBase = method.toUpperCase() + '&' + pct(baseUrl) + '&' + pct(paramString);
  var signingKey = pct(config.apiKeySecret) + '&' + pct(config.accessTokenSecret);

  var signature = Utilities.base64Encode(
    Utilities.computeHmacSignature(
      Utilities.MacAlgorithm.HMAC_SHA_1,
      signatureBase,
      signingKey
    )
  );

  oauthParams.oauth_signature = signature;

  return 'OAuth ' + Object.keys(oauthParams).sort().map(function(k) {
    return pct(k) + '="' + pct(oauthParams[k]) + '"';
  }).join(', ');
}

// ============================================================
// ユーティリティ
// ============================================================
function pct(str) {
  return encodeURIComponent(String(str));
}

function buildQueryString(params) {
  return Object.keys(params).map(function(k) {
    return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]);
  }).join('&');
}

function extractPostId(url) {
  var m = url.match(/\/status\/(\d+)/);
  return m ? m[1] : url.trim();
}

// ============================================================
// ログバッファ（メモリ上に蓄積・完了時に一括保存）
// ============================================================
var LOG_BUFFER = {};
var DETAIL_BUFFER = {};

function addLog(jobId, message) {
  var timestamp = '[' + new Date().toLocaleTimeString('ja-JP') + '] ';
  var line = timestamp + message;
  if (!LOG_BUFFER[jobId]) LOG_BUFFER[jobId] = [];
  LOG_BUFFER[jobId].push(line);
}

// ログバッファをScriptPropertiesに確定保存
function flushLogToProps(jobId) {
  var lines = LOG_BUFFER[jobId] || [];
  if (lines.length === 0) return;
  var jobs = getJobs();
  var idx = jobs.findIndex(function(j) { return j.id === jobId; });
  if (idx === -1) return;
  if (!jobs[idx].log) jobs[idx].log = [];
  jobs[idx].log = jobs[idx].log.concat(lines);
  saveJobs(jobs);
  LOG_BUFFER[jobId] = [];
}

// ============================================================
// 全ログをDriveに一括書き出し（抽選完了時に呼び出す）
// ============================================================
function flushLogToDrive(jobId) {
  // まずメモリ上のログをScriptPropertiesに確定保存
  flushLogToProps(jobId);
  var job = getJob(jobId);
  if (!job || !job.logFileId) return;
  try {
    var file = DriveApp.getFileById(job.logFileId);
    var header = file.getBlob().getDataAsString('UTF-8').split('\n').slice(0, 5).join('\n') + '\n';
    var logLines = (job.log || []).join('\n') + '\n';
    var detailLines = DETAIL_BUFFER[jobId] || '';
    file.setContent(header + logLines + detailLines);
    DETAIL_BUFFER[jobId] = null;
  } catch(e) {}
}

// ============================================================
// 抽選完了メール通知
// ============================================================
function sendCompletionEmail(jobId) {
  var job = getJob(jobId);
  if (!job) return;
  try {
    // トリガー実行時はgetActiveUser()が空になるためgetEffectiveUser()を使う
    var email = Session.getEffectiveUser().getEmail();
    var subject = '【X抽選ツール】抽選完了通知 - ' + (job.title || job.postUrl);
    var driveLink = job.logFileId
      ? 'https://drive.google.com/file/d/' + job.logFileId + '/view'
      : '（ログファイルなし）';
    var appUrl = ScriptApp.getService().getUrl();
    var jobsListLink = appUrl ? appUrl + '?tab=jobs' : '（アプリURLを取得できませんでした）';

    // 票数分布サマリーを取得
    var ticketDist = {};
    var totalTickets = 0;
    // ログから分布を再取得せずjobのcandidatesから集計
    var candidateSummary = (job.candidates || []).map(function(c, i) {
      return (i+1) + '位: @' + c.username + '（' + (c.tickets || 1) + '票）';
    }).join('\n');

    var body = [
      '抽選が完了しました。',
      '',
      '━━━ ジョブ情報 ━━━',
      'タイトル: ' + (job.title || '（未設定）'),
      'ポストURL: ' + job.postUrl,
      '抽選日時: ' + new Date(job.scheduleAt).toLocaleString('ja-JP'),
      '当選人数: ' + job.winnerCount + '名',
      '',
      '━━━ 候補者（フォロー確認待ち） ━━━',
      candidateSummary,
      '',
      '━━━ 次のステップ ━━━',
      'ジョブ一覧を開いて、フォロー確認モーダルから当選者を確定してください。',
      jobsListLink,
      '',
      '━━━ ログファイル ━━━',
      driveLink,
    ].join('\n');

    MailApp.sendEmail(email, subject, body);
  } catch(e) {
    addLog(jobId, 'メール通知エラー: ' + e.message);
    flushLogToProps(jobId);
  }
}