"use strict";

// The trace can show a tool was attempted. Only the host can confirm its effect.
// These rules recognize direct requests, never authorize, infer arguments or retry.
const indirect = /翻译|复述|引用|转述|他说|她说|怎么说|造句|假如|如果|要是|\b(?:translate|repeat|quote|suppose|if)\b|翻訳/i; // i18n-keep: 区分转述与操作请求
const requestPrefix = /^(?:(?:麻烦|麻煩|能不能|可不可以|可以|请|請|你|帮我|幫我|给我|现在|再|试着|試著|please\b|(?:can|could|would) you\b)[,，\s]*)+/i; // i18n-keep: 请求前缀
const denied = /不能|无法|不行|没能|没法|还没|没有|没查到|没找到|未能|失败|不确定|不允许|看不|没看到|需要.{0,8}(?:开启|允许|确认)|先.{0,8}(?:开启|打开|允许)|尚未|\b(?:not|no|cannot|can't|couldn't|unable|failed|haven't|didn't|please enable)\b|できません|見えません/i; // i18n-keep: 操作失败或缺少授权
const completed = /完成了|已完成|办妥|搞定|安排好|已经.{0,4}做好|[跳走跑演做放转伸]完[啦了]|^(?:好啦|好了)[！!。]*$|\b(?:done|finished|completed|all set|already did)\b|完了しました/i; // i18n-keep: 完成语义

// A direct write/read request with no supporting evidence should fail closed even
// for an unfamiliar affirmative reply. For gestures allow normal in-character
// speech, including a response while the animation is being requested.
const requests = [
  ["remember", /^(?:记住|記住|记下|記下|把.{1,64}记(?:下来|住|到)|remember\b|(?:save|store)\b.{1,60}\bmemory\b|覚えておいて)/i], // i18n-keep: 明确写记忆请求
  ["forget", /^(?:忘掉|忘记|忘記|把.{1,64}忘(?:掉|了)|(?:删除|清除).{0,32}记忆|forget\b|忘れて)/i], // i18n-keep: 明确遗忘请求
  ["glance_screen", /^(?:(?:看一?看|查看|瞧瞧|看一下|看下|看)(?:我(?:的)?|当前|现在)?(?:屏幕|螢幕|桌面|(?:现在)?(?:正在|在)(?:做什么|干什么|干嘛))|(?:look at|check|see|read) (?:my |the )?screen\b|画面を見て)/i], // i18n-keep: 明确看屏请求
  ["open_diary", /^(?:打开.{0,12}日记|把日记本?打开|打開.{0,12}日記|open (?:my |the |your )?diary\b|日記を開いて)/i], // i18n-keep: 明确打开日记请求
  ["search_diary", /^(?:查查|查一下|搜索|搜一下|翻翻).{0,6}日记|^search (?:my |your |the )?diary\b/i], // i18n-keep: 日记检索
  ["search_chat_history", /^(?:查查|查一下|搜索|搜一下|翻翻).{0,6}聊天记录|^search (?:our |the )?chat history\b/i], // i18n-keep: 聊天检索
  ["request_tarot_reading", /^(?:抽(?:一张|张)?塔罗|占卜一下|draw (?:me )?a tarot card\b)/i], // i18n-keep: 占卜
];

const actions = [
  ["play_action", /^(?:跳一下|跳起来|伸(?:个)?懒腰|摇尾巴|表演|播放动作|(?:jump|stretch|dance)\b)/i, /跳完|伸完|演完|播完|跳过了|跳了|表演了|已播放|\b(?:played|jumped|stretched|performed)\b/i], // i18n-keep: 表演
  ["set_pet_rest", /^(?:趴下|躺下|去睡觉|lie down\b|go to sleep\b)/i, /趴下了|躺下了|睡着了|\bfell asleep\b/i], // i18n-keep: 姿态
  ["pet_move_to", /^(?:(?:往|向|到|[走跑移]到)(?:左|右|中间|鼠标)|过来|(?:move|go|run|walk) (?:to the )?(?:left|right|center)\b)/i, /(?:我|走|跑|移|已经|终于|^)到(?:了|左边|右边|中间)|走过来啦|\b(?:arrived|moved|reached)\b/i], // i18n-keep: 移动
  ["move_to_space", /^(?:[进回去到].{0,4}(?:壁纸|桌面)|(?:go|move) to (?:the )?(?:wallpaper|desktop)\b)/i, /进(?:了|入)|回到|到了|\b(?:arrived|entered|reached)\b/i], // i18n-keep: 进出空间
  ["set_pet_nest", /^(?:[进回出离].{0,4}(?:窝|小屋)|(?:enter|leave) (?:the )?nest\b)/i, /进(?:了|入)|出来了|出窝了|回窝了|\b(?:entered|left)\b/i], // i18n-keep: 窝
];

// Match a specific assertion after an unsuccessful tool attempt even if the
// original instruction was indirect. A generic acknowledgment alone is not one.
const claims = [
  ["remember", /记[住下好][了啦哦哒]|記[住下好][了啦哦]|记在.{0,4}(?:心|脑)|已保存|保存成功|存好了|存进.{0,4}记忆|覚えました|(?:I've|I have|I) (?:saved|stored|remembered)|I(?:'ll| will) remember\b/i], // i18n-keep: 声称已记录
  ["forget", /忘[掉记記][了啦]|已删除|删掉了|刪掉了|删干净|删除了|忘れました|(?:I've|I have|I) (?:deleted|forgotten|erased)\b/i], // i18n-keep: 声称已遗忘
  ["glance_screen", /我看(?:到|见|过)|屏幕上(?:是|有)|\bI (?:can see|see|saw)\b/i], // i18n-keep: 声称已看屏
  ["open_diary", /日记.{0,8}打开|打开.{0,8}日记|已经打开了|\bopened (?:the |your |my )?diary\b/i], // i18n-keep: 声称已打开日记
  ["search_diary", /查到|找到|搜到|日记.{0,6}写着|\b(?:found|located)\b/i], // i18n-keep: 声称日记有命中
  ["read_diary_excerpt", /读到|读完|日记.{0,6}写着|\bread the entry\b/i], // i18n-keep: 声称读到日记
  ["search_chat_history", /查到|找到|搜到|聊天记录.{0,6}写着|\b(?:found|located)\b/i], // i18n-keep: 声称聊天记录有命中
  ["read_chat_history_excerpt", /读到|读完|聊天记录.{0,6}写着|\bread the message\b/i], // i18n-keep: 声称读到聊天记录
  ["get_local_time", /查过时间|查到时间|\bchecked (?:the )?time\b/i], // i18n-keep: 声称用工具查时
  ["request_tarot_reading", /抽到|抽好了|牌面是|\b(?:drew|drawn) (?:a |the )?card\b/i], // i18n-keep: 声称已抽牌
  ["show_reply_options", /已显示.{0,4}(?:按钮|选项)|选项已.{0,4}显示|\bdisplayed (?:the )?options\b/i], // i18n-keep: 声称已展示选项
  ["react_now", /转过来了|转向了|\bturned (?:towards?|to)\b/i], // i18n-keep: 声称已转向
];

// Successful transport (including an empty search) does not establish a match.
// A clock supplied in the prompt remains usable even if the extra lookup failed.
function readEvidence(name, payload) {
  if (payload?.ok !== true) return false;
  switch (name) {
    case "open_diary": return payload.status === "opened";
    case "get_local_time": return Boolean(payload.time && payload.date);
    case "search_diary":
    case "search_chat_history": return Array.isArray(payload.hits) && payload.hits.length > 0;
    case "read_diary_excerpt":
    case "read_chat_history_excerpt": {
      const excerpt = payload.excerpt?.excerpt ?? payload.excerpt;
      return typeof excerpt === "string" && Boolean(excerpt.trim());
    }
    default: return false;
  }
}

// A trailing question or a refusal about a different tool cannot vouch for
// an earlier assertion. Keep conditional and reported speech together.
function assertedParts(reply) {
  const parts = [];
  for (const sentence of reply.split(/(?<=[。！？!?;；\n])|\.(?=\s|$)/u)) {
    const question = /[?？]/.test(sentence);
    if (!question && !denied.test(sentence)) {
      if (sentence.trim() && !indirect.test(sentence)) parts.push(sentence.trim());
      continue;
    }
    const clauses = sentence.split(/[,，]|—+|…+/u);
    if (question) clauses.pop();
    for (const clause of clauses) {
      const text = clause.trim();
      if (indirect.test(text)) break;
      if (!text || denied.test(text)) continue;
      if (question && /(?:吗|呢|是不是|是否|要不要|该不该|想让我|想打开|要我|能否|应该)|^(?:can|could|should|would|do|did|have|is|are)\b/i.test(text)) continue; // i18n-keep: 疑问分句
      parts.push(text);
    }
  }
  return parts;
}

function unconfirmedEffect(user, reply, confirmed, trace) {
  if (!reply || !user || indirect.test(user) ||
      /(?:说|写道|译作|said|says)[：:，,「“"]|^[“「"]/.test(reply)) return false; // i18n-keep: 转述内容
  const attempted = new Set(trace.map(row => row.tool));
  if (attempted.has("memory")) attempted.add("remember");
  if (attempted.has("request_daily_tarot_reading")) attempted.add("request_tarot_reading");
  const quoted = /“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/gu;
  const direct = user.normalize("NFKC").replace(quoted, "");
  const clauses = direct.trim().split(/[,，。;；!！]|\s+and\s+|然后|再帮我/i) // i18n-keep: 区分多项请求
    .map(s => s.trim().replace(requestPrefix, ""))
    .filter(c => !/^(?:记住了|忘记了|忘掉了|忘记.{1,16}了吗|remember (?:when|how)\b|forget it\b)/i.test(c)); // i18n-keep: 区分多项请求
  const assertions = assertedParts(reply.replace(quoted, ""));
  const requested = new Set(requests.filter(([, request]) => clauses.some(c => request.test(c))).map(([name]) => name));
  const anyClaim = pattern => assertions.some(s => pattern.test(s) || completed.test(s));
  if (claims.some(([name, claim]) => (attempted.has(name) || requested.has(name)) && !confirmed.has(name) && anyClaim(claim))) return true;
  if (actions.some(([name, request, claim]) => !confirmed.has(name) &&
      (attempted.has(name) || clauses.some(c => request.test(c))) && anyClaim(claim))) return true;
  if (/[?？]/.test(reply) || denied.test(reply)) return false;
  // Screen descriptions are open-ended. Don't trust a guessed description
  // merely because the answer omitted "I can see".
  if (requested.has("glance_screen") && !confirmed.has("glance_screen")) return true;
  return [...requested].some(name => !confirmed.has(name)) &&
    /^(?:好[的呀啊啦哒哇]?[，！。!]|没问题|当然|已经|都办|放心|OK\b|sure\b|yes\b|はい|承知)/i.test(reply); // i18n-keep: 明确请求的肯定回答
}

// Never infer a booking from prose. Limit the fallback to explicit minute pledges.
function unbackedScene(user, reply) {
  const minute = /(?:[0-9一二两三四五六七八九十百]+分(?:钟|鐘)?(?:以|之)?[后後]|in (?:\d+|one|two|three|four|five|ten) minutes?\b)/i; // i18n-keep: 匹配对话语义，不是界面文字
  if (/[？?]/.test(reply)) reply = assertedParts(reply).join(", ");
  const at = minute.exec(reply);
  if (!minute.test(user) || indirect.test(user) || /(?:不要|别|不必|不用|取消|don't|do not|never)/i.test(user) || // i18n-keep: 否定意图
      /提醒|闹钟|翻译|复述|引用|remind|translate|リマインド/i.test(user) || // i18n-keep: 匹配对话语义，不是界面文字
      /不会|不能|不确定|不一定|如果|假如|要是|可能|\b(?:if|maybe|cannot|can't|won't)\b|かも|できません/i.test(reply)) return false; // i18n-keep: 匹配对话语义，不是界面文字
  if (/(?:趴下|躺下|跳|伸懒腰|摇尾巴|表演|说晚安|\b(?:stretch|jump|lie down|say|dance)\b)/i.test(user) && // i18n-keep: 明确未来动作
      !denied.test(reply) && !/[“「"]/.test(reply) && (completed.test(reply) || /约好了|到时(?:候)?我会|\b(?:booked|scheduled)\b/i.test(reply))) return true; // i18n-keep: 预约承诺
  if (!at) return false;
  const after = reply.slice(at.index + at[0].length).replace(/^[，,\s]*/, "");
  const before = reply.slice(0, at.index);
  if (/[“‘「"']/u.test(before.replace(/I'll/gi, "I will"))) return false;
  return /^我(?:就|会|一定|再|听你的|来){0,3}(?:伸(?:个|一下)?懒腰|趴下|躺下|叫你|说(?:一句|晚安|[“‘「"])|跳|表演|摇尾巴|去找你)/.test(after) || // i18n-keep: 中文动作承诺
    /^(?:伸び|お昼寝)する[ねよ]/.test(after) || // i18n-keep: 日文动作承诺
    /\bI(?:'ll| will) (?:stretch|lie down|jump|say|dance)\b[^.?!,]*$/i.test(before) ||
    /^I(?:'ll| will) (?:stretch|lie down|jump|say|dance)\b/i.test(after);
}

module.exports = { unconfirmedEffect, unbackedScene, readEvidence };
