/**
 * After electron-builder, every production dependency that npm installed in app/node_modules
 * must be in the packaged program:
 *   - its package.json in app.asar, or on disk in app.asar.unpacked;
 *   - each native .node file it has on disk, on disk in app.asar.unpacked (asar cannot load them).
 *
 * 2026-11-26 one local build printed "cannot find path for dependency" and shipped without
 * koffi's win32-x64 package, yet still exited 0. The cause is unconfirmed, so this checks the
 * output directly instead of guessing at the build environment.
 *
 *   node scripts/assert-packaged-deps.js [win-unpacked folder]
 */
const fs = require("fs");
const path = require("path");

const APP = path.join(__dirname, "..", "app");

// The production packages npm actually installed, from npm's own record of node_modules.
// dev and devOptional ones are not packaged; an optional one that is not on disk (another
// platform's binary) is not expected either.
function productionPackages(appDir = APP) {
  const lockFile = path.join(appDir, "node_modules", ".package-lock.json");
  let lock;
  try {
    lock = JSON.parse(fs.readFileSync(lockFile, "utf8"));
  } catch (error) {
    throw new Error(`读不到 ${lockFile}（${error.message}），请先在 app 目录运行 npm ci`);
  }
  return Object.entries(lock.packages || {})
    .filter(([key, info]) => key.startsWith("node_modules/") && !info.dev && !info.devOptional && !info.link)
    .filter(([key, info]) => !info.optional || fs.existsSync(path.join(appDir, key, "package.json")))
    .map(([key]) => key);
}

// Native files of one package, not descending into its own node_modules (those are listed
// as packages of their own).
function nativeFiles(packageDir, rel = "") {
  const dir = path.join(packageDir, rel);
  if (!fs.existsSync(dir)) return [];
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules") found.push(...nativeFiles(packageDir, child));
    } else if (entry.isFile() && entry.name.endsWith(".node")) {
      found.push(child);
    }
  }
  return found;
}

function packagedProblems(unpackedDir, { appDir = APP, asar = require(require.resolve("@electron/asar", { paths: [APP] })) } = {}) {
  const archive = path.join(unpackedDir, "resources", "app.asar");
  const unpackedRoot = path.join(unpackedDir, "resources", "app.asar.unpacked");
  const onDisk = rel => fs.existsSync(path.join(unpackedRoot, rel));
  // listPackage names every entry, unpacked ones included, as "\node_modules\x\package.json".
  const listed = new Set(asar.listPackage(archive).map(name => name.replace(/\\/g, "/").replace(/^\//, "")));
  const inArchive = rel => listed.has(rel);
  const problems = [];
  for (const key of productionPackages(appDir)) {
    const manifest = `${key}/package.json`;
    if (!onDisk(manifest) && !inArchive(manifest)) problems.push(`缺依赖 ${key.slice("node_modules/".length)}（app.asar 和 app.asar.unpacked 里都没有 package.json）`);
    for (const file of nativeFiles(path.join(appDir, key))) {
      if (!onDisk(`${key}/${file}`)) problems.push(`缺原生模块 ${key.slice("node_modules/".length)}/${file}（应在 app.asar.unpacked 里）`);
    }
  }
  return problems;
}

function assertPackagedDeps(unpackedDir, options) {
  const problems = packagedProblems(unpackedDir, options);
  if (problems.length) throw new Error(`打包结果缺少生产依赖：\n  ${problems.join("\n  ")}`);
}

if (require.main === module) {
  try {
    const dir = path.resolve(process.argv[2] || path.join(APP, "dist", "win-unpacked"));
    assertPackagedDeps(dir);
    console.log(`生产依赖齐全：${dir}`);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

module.exports = { productionPackages, nativeFiles, packagedProblems, assertPackagedDeps };
