"use strict";

const { holdMs } = require("./speech-bubble");
const { t } = require("./i18n");

const SURFACES = ["desktop", "wallpaper"];
const ACTIVITIES = ["active", "balanced", "calm"];
const ID = "^[a-z][a-z0-9_-]{2,47}$";
const LINE = "^[a-z][a-z0-9_]{2,47}$";
const TAG = "^[a-z][a-z0-9-]{1,31}$";
const CLIP = "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$";
const string = (options = {}) => ({ type: "string", ...options });
const enumeration = values => string({ enum: values });
const number = (minimum, maximum, type = "number") => ({ type, minimum, maximum });
const integer = (min, max) => number(min, max, "integer");
const boolean = { type: "boolean" };
const array = (items, maxItems, minItems = 0) => ({ type: "array", items, maxItems, minItems });
const object = (properties, required = []) => ({ type: "object", additionalProperties: false, properties, required });

const flag = (label, ready = true) => ({ comparison: "is", label, ready });
const membership = values => ({ comparison: "in", values, ready: true });
const range = (min, max) => ({ comparison: "range", min, max, ready: true });
const gestures = ["poke", "pet", "grab"];
const interactionLabels = { poke: "戳一下", pet: "摸摸", grab: "拎起", chat: "聊天", timeout: "超时" }; // i18n-keep: authoring CLI
const stepFacts = {
  interaction: { comparison: "is", values: [...gestures, "timeout"], localOnly: true, labels: interactionLabels },
  space: membership(SURFACES), asleep: flag("睡着"), activity: membership(ACTIVITIES), // i18n-keep: Chinese authoring CLI action and fact descriptions
  localHour: range(0, 24), weekday: membership(["1", "2", "3", "4", "5", "6", "7"]),
  idleMinutes: range(0, 10080), mealAgoMinutes: range(0, 10080),
  systemIdleMinutes: { ...range(0, 10080), localOnly: true, label: "电脑无操作分钟" }, // i18n-keep: authoring CLI
  previousIdleMinutes: { ...range(0, 10080), localOnly: true, idleOnly: true, label: "恢复前无操作分钟" }, // i18n-keep: authoring CLI
  returned: { ...flag("刚恢复操作"), localOnly: true, idleOnly: true }, // i18n-keep: authoring CLI
  desktopAvailable: flag("桌面可用"), wallpaperAvailable: flag("壁纸可用"), // i18n-keep: Chinese authoring CLI action and fact descriptions
  nestAvailable: flag("小窝在"), inNest: flag("在小窝里"), foodAvailable: flag("有食物"), // i18n-keep: Chinese authoring CLI action and fact descriptions
  occluded: flag("壁纸被遮住"), canWalk: flag("能走"), position: range(0, 1), // i18n-keep: Chinese authoring CLI action and fact descriptions
  cursorAvailable: flag("鼠标位置可用"), cursorNear: flag("鼠标靠近"), // i18n-keep: Chinese authoring CLI action and fact descriptions
  windowAvailable: flag("有可用的窗口"), onWindow: flag("在窗口顶边"), // i18n-keep: Chinese authoring CLI action and fact descriptions
  playedToday: { ...membership(null), pattern: TAG },
};

const places = {
  left: {}, center: {}, right: {}, cursor: { desktop: true, transient: true, fact: "cursorAvailable" },
  door: { wallpaper: true }, nest: { desktop: true, pet: true, transient: true, fact: "nestAvailable" },
  food: { desktop: true, pet: true, transient: true, fact: "foodAvailable" }, home: { ground: true },
  window: { desktop: true, ready: true, transient: true, fact: "windowAvailable" },
};
const DISTANCE = { minimum: 8, maximum: 900, default: 220 };
const DIRECTIONS = { desktop: ["left", "right"], wallpaper: ["left", "right", "up", "down"] };
const found = (key, schema) => ({ ...schema, vocabulary: key });
const v1to = values => values.filter(value => ["left", "center", "right", "cursor"].includes(value));

function capability(feature, callers, channel, host, options = {}) {
  return { feature, callers: callers.split(" "), channel, host, spaces: SURFACES, ...options };
}

const capabilities = {
  say: capability("speech", "tree script schedule react", "speech", "say", {
    tree: ["say"], fields: { line: string({ pattern: LINE }), pool: string({ pattern: ID }) },
    modelFields: { text: string() }, oneOfFields: ["line", "pool"], modelRequired: ["text"], v1: true,
    reactNow: true, react: { say: "text" }, timing: (step, _clips, texts) => {
      const seconds = (step.text === undefined ? texts : [step.text]).map(text => holdMs(text.trim()) / 1000);
      return seconds.length ? [Math.min(...seconds), Math.max(...seconds)] : [0, 0];
    },
    render: (step, { lineText, poolText }) => step.line ? `说「${lineText(step.line)}」` : `说一句〔${poolText(step.pool)}〕`, // i18n-keep: Chinese authoring CLI action and fact descriptions
  }),
  emote: capability(null, "tree script schedule react", "face", "emote", {
    tree: ["emote"], fields: { expression: found("expressions", string({ pattern: ID })) }, required: ["expression"], v1: true,
    reactNow: true, react: { expression: "expression" }, render: step => `露出${({ magnify: "放大镜", curious: "好奇" })[step.expression] ?? step.expression}`, // i18n-keep: Chinese authoring CLI action and fact descriptions
  }),
  act: capability("perform", "user tree script schedule react", "body", "play", {
    tree: ["play"], fields: { performance: found("performances", string({ pattern: CLIP })) }, required: ["performance"], v1: true,
    timing: (step, clips) => [clips?.guaranteedPerformances?.[step.performance] ?? 0, clips?.performances?.[step.performance] ?? 0],
    needs: "performances", react: { performance: "performance" }, completion: "completed/settled",
    render: step => ({ stretch: "伸懒腰", meow: "叫一声" })[step.performance] ?? `表演 ${step.performance}`, // i18n-keep: Chinese authoring CLI action and fact descriptions
  }),
  pose: capability("rest", "user tree script schedule react", "body", "play", {
    tree: ["play"], fields: { posture: found("postures", string()) }, required: ["posture"], v1: true,
    timing: (step, clips) => [0, clips?.postures?.[step.posture] ?? 0],
    needs: "postures", react: { posture: "posture" }, completion: "painted_sleep/painted_awake/completed/settled",
    render: step => ({ idle: "起身", sleep: "睡觉", stand: "站立", sit: "坐下", lie: "趴下" })[step.posture] ?? `姿势 ${step.posture}`, // i18n-keep: Chinese authoring CLI action and fact descriptions
  }),
  walk: capability("move", "user tree script schedule react", "body", "move", {
    tree: ["move"], v1: true, v1Fields: ["to", "toRatio", "run"], needs: "canWalk",
    fields: { to: found("places", string()), toRatio: number(0, 1), dir: found("directions", string()),
      distance: { type: "number", ...DISTANCE }, run: boolean },
    oneOfFields: ["to", "toRatio", "dir"], requiresField: { distance: "dir" },
    react: { to: "to", toRatio: "toRatio", dir: "dir", distance: "distance", run: "run" },
    completion: "arrival",
    render: step => {
      const gait = step.run ? "跑" : "走"; // i18n-keep: Chinese authoring CLI action and fact descriptions
      if (step.dir) return `向${({ left: "左", right: "右", up: "上", down: "下" })[step.dir]} ${gait} ${step.distance ?? DISTANCE.default} 像素`; // i18n-keep: Chinese authoring CLI action and fact descriptions
      return `${gait}到${({ left: "最左", center: "中间", right: "最右", cursor: "鼠标", nest: "小窝", food: "食物", home: "壁纸落脚点", door: "门", window: "窗口边" })[step.to] ?? `${Math.round(100 * step.toRatio)}%`}`; // i18n-keep: Chinese authoring CLI action and fact descriptions
    },
  }),
  roam: capability("move", "tree script schedule", "body", "roam", {
    tree: ["roam"], needs: "canWalk", fields: { minRatio: { ...number(0, 1), exclusiveMinimum: 0 }, maxRatio: number(0, 1), run: boolean },
    required: ["minRatio"], upperBounds: { maxRatio: "minRatio" }, completion: "arrival",
    render: step => `在活动范围内${step.run ? "跑动" : "漫步"}`, // i18n-keep: Chinese authoring CLI action and fact descriptions
  }),
  waitInteraction: capability(null, "script", "none", "waitInteraction", {
    playerOnly: true, spaces: ["desktop"],
    fields: { seconds: number(0.5, 600), accept: array(enumeration([...gestures, "chat"]), gestures.length + 1, 1),
      grabLine: string({ pattern: LINE }) },
    required: ["seconds", "accept"], timing: step => [0, step.seconds], completion: "interaction or timeout",
    render: (step, { lineText }) => `等回应（${step.accept.map(name => interactionLabels[name]).join("、")}，最多 ${step.seconds} 秒）` + // i18n-keep: authoring CLI
      (step.grabLine ? `，拎起时说「${lineText(step.grabLine)}」` : ""), // i18n-keep: authoring CLI
  }),
  waitWindowClose: capability(null, "script", "body", "waitWindowClose", {
    playerOnly: true, spaces: ["desktop"], transient: true, transition: "perch",
    fields: { seconds: number(0.5, 60) }, required: ["seconds"],
    timing: step => [0, step.seconds], completion: "bound window closed and landing confirmed",
    render: step => `等脚下窗口关闭（最多 ${step.seconds} 秒），落地后继续，超时停演`, // i18n-keep: authoring CLI
  }),
  wait: capability(null, "tree script schedule", "none", "wait", {
    tree: ["wait"], v1: true, v1Fields: ["seconds", "secondsMax"], fields: { seconds: number(0.5, 600), secondsMax: number(0.5, 600), until: { conditionList: true } },
    timing: step => [step.until ? 0 : step.seconds, step.secondsMax ?? step.seconds],
    required: ["seconds"], upperBounds: { secondsMax: "seconds" }, completion: "timer or facts",
    render: (step, { conditions }) => step.until ? `等${conditions(step.until)}（最多 ${step.secondsMax ?? step.seconds} 秒）` // i18n-keep: Chinese authoring CLI action and fact descriptions
      : `等 ${step.seconds}${step.secondsMax === undefined ? "" : `–${step.secondsMax}`} 秒`, // i18n-keep: Chinese authoring CLI action and fact descriptions
  }),
  face: capability("face", "user script schedule react", "body", "face", {
    spaces: ["desktop"], fields: { direction: enumeration(["left", "right", "cursor"]) }, required: ["direction"],
    targets: { cursor: "cursorAvailable" },
    reactNow: true, react: { face: "direction" }, render: step => `朝${({ left: "左", right: "右", cursor: "鼠标" })[step.direction]}转身`, // i18n-keep: Chinese authoring CLI action and fact descriptions
  }),
  space: capability("space", "user tree script schedule react", "body", "switchSpace", {
    tree: ["switchSpace"], needs: "travel", ground: true, transient: true, transition: "space",
    fields: { toSpace: found("spaces", string()) }, required: ["toSpace"], react: { toSpace: "toSpace" },
    completion: "destination painted", abort: "handoff completes after cancellation",
    render: step => step.toSpace === "desktop" ? t("capability.space.desktop", undefined, "zh") : "回壁纸落脚点", // i18n-keep: Chinese authoring CLI action and fact descriptions
  }),
  nest: capability("nest", "user tree script schedule react", "body", "nest", {
    tree: ["nest", "moveToNest", "play"], spaces: ["desktop"], pet: true, ground: true, transient: true, target: "nestAvailable",
    fields: { toNest: enumeration(["inside", "outside"]) }, required: ["toNest"], react: { toNest: "toNest" },
    render: step => step.toNest === "inside" ? "进小窝" : "出小窝", // i18n-keep: Chinese authoring CLI action and fact descriptions
  }),
  eat: capability("food", "tree script schedule", "body", "eat", {
    tree: ["eat", "chaseFood", "eatFood"], spaces: ["desktop"], pet: true, ground: true, transient: true, target: "foodAvailable",
    fields: {}, completion: "food consumed", render: () => "吃掉食物", // i18n-keep: Chinese authoring CLI action and fact descriptions
  }),
  perch: capability(null, "script schedule", "body", "perch", {
    ready: true, spaces: ["desktop"], transient: true, transition: "perch",
    fields: { toPerch: enumeration(["window", "ground"]) }, required: ["toPerch"],
    render: step => step.toPerch === "window" ? "上到窗口顶（走到窗口边跳上去，走不到就原地淡出、在窗口顶淡入）" : "下来", // i18n-keep: Chinese authoring CLI action and fact descriptions
  }),
  ...Object.fromEntries([
    ["remember", "remember", "memory"], ["markTime", "markTime"], ["runProposal", "runProposal"],
    ["chatter", "chatter"], ["runScript", "runScript"], ["treeClip", "play", "treeClip"],
  ].map(([op, host, feature]) => [op, capability(feature, "tree", "none", host, { tree: [host] })])),
  ...Object.fromEntries([
    ["diary", "openDiary"], ["tarot", "tarot", "request_tarot_reading", "request_daily_tarot_reading"],
    ["vision", "glanceScreen", "glance_screen"], ["speech", "openChat", "compose", "history", "chat"],
    ["settings", "settings"], ["importRole", "importRole"], ["quit", "quit"],
    ["display", "hidePet"], ["nestVisibility", "toggleNest"], ["voice", "voiceInput"],
  ].flatMap(([feature, ...ops]) => ops.map(op => [op, capability(feature, "user", "none", op)]))),
};

const capabilityTable = { capabilities, facts: stepFacts, places };

// Share the same visibility rules between generation, validation and model input.
function factsFor(table, caller, bucket) {
  return Object.fromEntries(Object.entries(table.facts).filter(([, fact]) =>
    (!fact.localOnly || caller === "script") && (!fact.idleOnly || !bucket || bucket === "idle")));
}
const treeActionNames = new Set(Object.values(capabilities).filter(row => row.callers.includes("tree")).flatMap(row => row.tree));
function fieldsFor(row, caller, version = 2) {
  const fields = caller === "script" ? row.fields : row.modelFields ?? row.fields;
  if (version === 1 && row.v1Fields) return Object.fromEntries(row.v1Fields.map(key => [key, fields[key]]));
  return fields;
}

function opAllowed(op, row, surface, space, vocabulary) {
  if (!surface || !row.spaces.includes(space)) return false;
  if (row.playerOnly) return true; // Playback control is independent of the pack's frozen surface vocabulary.
  if (surface.ops) return surface.ops.includes(op);
  if (row.needs === "travel") return Object.keys(vocabulary.surfaces).length > 1;
  if (row.needs === "canWalk") return surface.canWalk;
  return !row.pet && (!row.needs || surface[row.needs]?.length > 0);
}

function placesFor(table, space, { canWalk, pet, ground, wallpaper }) {
  if (!canWalk) return [];
  return Object.entries(table.places).filter(([, place]) => place.ready !== false &&
    (!place.desktop || space === "desktop") && (!place.ground || (space === "wallpaper" && ground)) &&
    (!place.wallpaper || wallpaper) && (!place.pet || pet)).map(([name]) => name);
}

function caps(vocabulary, table = capabilityTable) {
  return Object.entries(table.capabilities).flatMap(([op, row]) => {
    if (row.ready === false && vocabulary) return [];
    const spaces = vocabulary && row.fields ? row.spaces.filter(space => opAllowed(op, row, vocabulary.surfaces[space], space, vocabulary))
      : row.spaces.filter(space => !vocabulary || vocabulary.surfaces[space]);
    if (!spaces.length) return [];
    const vocabularyBySpace = vocabulary && row.fields ? Object.fromEntries(spaces.map(space => [space,
      Object.fromEntries(Object.entries(row.fields).filter(([, field]) => field.vocabulary).map(([key, field]) =>
        [key, field.vocabulary === "expressions" ? vocabulary.expressions : field.vocabulary === "spaces" ? Object.keys(vocabulary.surfaces)
          : vocabulary.surfaces[space][field.vocabulary]]))])) : undefined;
    const groups = row.oneOfFields ? `choose one of ${row.oneOfFields.join(", ")}; ` : "";
    const limits = Object.entries(row.fields ?? {}).map(([key, field]) => {
      if (field.items?.enum) return `${key}=[${field.items.enum.join("/")}]`;
      const values = field.enum ?? (field.vocabulary && vocabularyBySpace && [...new Set(spaces.flatMap(space => vocabularyBySpace[space][key] ?? []))]);
      if (values?.length) return `${key}=${values.join("/")}`;
      if (field.minimum !== undefined) return `${key} ${field.minimum}–${field.maximum}${field.default === undefined ? "" : ` (default ${field.default})`}`;
      return key;
    });
    const requirements = Object.entries(row.requiresField ?? {}).map(([key, required]) => `${key} requires ${required}`).join(", ");
    const directions = op === "walk" ? spaces.map(space => `${space}: ${(vocabularyBySpace?.[space].dir ?? DIRECTIONS[space]).join("/")}`).join("; ") : "";
    return [{ op, fields: row.fields ?? {}, modelFields: row.modelFields, required: row.required, modelRequired: row.modelRequired,
      oneOfFields: row.oneOfFields, requiresField: row.requiresField, spaces, callers: row.callers, channel: row.channel,
      host: row.host, tree: row.tree, react: row.react, pet: row.pet, needs: row.needs, target: row.target, ground: row.ground,
      transition: row.transition, completion: row.completion ?? "host confirms", abort: row.abort ?? "release channel",
      ready: row.ready !== false, vocabularyBySpace,
      description: `${op}: ${groups}${[limits.join(", "), requirements, directions].filter(Boolean).join("; ") || "no parameters"}` }];
  });
}

module.exports = { capabilityTable, treeActionNames, caps, fieldsFor, factsFor, opAllowed, placesFor, v1to, DIRECTIONS, DISTANCE, SURFACES, ACTIVITIES, ID, LINE, TAG, CLIP,
  string, enumeration, number, integer, boolean, array, object };
