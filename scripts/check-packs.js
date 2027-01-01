const fs = require("fs");
const path = require("path");
const { readAirborne } = require("../app/lib/packs");
const { readActionTexts } = require("../app/lib/pack-action-texts");

// node scripts/check-packs.js [packsDir]   (default: the repo's packs/)
const DEFAULT_PACKS_DIR = path.join(__dirname, "..", "packs");

function frameList(value) {
  if (typeof value === "string") return [value];
  if (value && Array.isArray(value.frames)) return value.frames;
  if (value && value.file) return [value.file];
  return [];
}

// Problems of one character folder: manifest, state frames and the optional still.
function packProblems(dir, name = path.basename(dir)) {
  const man = path.join(dir, "pack.json");
  if (!fs.existsSync(man)) return { problems: [`${name}：缺少 pack.json`] };
  let raw;
  try { raw = JSON.parse(fs.readFileSync(man, "utf8")); }
  catch (error) { return { problems: [`${name}：pack.json 不是有效的 JSON（${error.message}），请修正这个文件或重新导出角色包`] }; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { problems: [`${name}：pack.json 里不是角色设置，请重新导出角色包`] };
  if (!raw.states?.idle) return { raw, problems: [`${name}：pack.json 缺少待机动作 states.idle`] };
  const problems = [];
  try { readActionTexts(raw); }
  catch (error) { problems.push(`${name}：texts：${error.message}`); }
  for (const [k, val] of Object.entries(raw.states)) {
    const frames = frameList(val);
    if (!frames.length) {
      problems.push(`${name}：动作 ${k} 没有帧`);
      continue;
    }
    for (const rel of frames) {
      if (!fs.existsSync(path.join(dir, rel))) problems.push(`${name}：动作 ${k} 缺少帧文件 ${rel}`);
    }
  }
  if (Object.hasOwn(raw, "airborne")) {
    try { readAirborne(dir, raw); }
    catch (error) { problems.push(`${name}：airborne：${error.message}`); }
  }
  return { raw, problems };
}

// { failed, checked }: problems found, and how many character folders were looked at.
function checkPacks(packsDir = DEFAULT_PACKS_DIR) {
  let failed = 0, checked = 0;
  for (const name of fs.readdirSync(packsDir)) {
    const dir = path.join(packsDir, name);
    if (!fs.statSync(dir).isDirectory()) continue;
    checked += 1;
    const { raw, problems } = packProblems(dir, name);
    for (const problem of problems) console.error(problem);
    failed += problems.length;
    if (!problems.length) console.log("通过", raw.id || name, raw.name, "动作：", Object.keys(raw.states).join(","));
  }
  return { failed, checked };
}

if (require.main === module) {
  const { failed, checked } = checkPacks(process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_PACKS_DIR);
  if (failed) {
    console.error(`共 ${failed} 处问题，请按上面的说明修正后再检查`);
    process.exit(1);
  }
  console.log(checked ? "全部角色包检查通过" : "没有内置角色包：packs/ 里没有角色包文件夹，没有可检查的内容");
}

module.exports = { packProblems, checkPacks };
