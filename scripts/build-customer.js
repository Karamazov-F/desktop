#!/usr/bin/env node
"use strict";
/**
 * One command for a customer's portable build (zip, extract and run):
 *
 *   node scripts/build-customer.js --pack <客户.dpet 或角色目录> --market cn|overseas --out <输出目录> [--candidate]
 *   node scripts/build-customer.js --generic --out <输出目录>
 *
 * A customer's zip is built only from the newest version on the public releases page: the
 * commit tagged release/v<version>, with nothing changed. This looks the version up online. --candidate skips that for our own tests and
 * says so in the zip's name; such a zip is never sent to anyone.
 *
 * The build sees a packs folder that holds only this customer's character (nothing for
 * --generic, the zip attached to every release), never the repo's packs/ or characters/.
 * Afterwards the program folder and the zip are checked to hold exactly that one character
 * (none for --generic), the third-party notices and the portable channel; anything else
 * exits non-zero. Nothing is downloaded: Electron comes from
 * app/node_modules/electron/dist and the voice runtime from app/vendor/voice.
 */
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");
const { PORTABLE, PORTABLE_LAYOUT_VERSIONED, ROOT_MARKER } = require("../app/lib/data-layout");
const { isMarket } = require("../app/lib/market");
const { EXE } = require("../app/lib/portable-component-layout");
const { t } = require("../app/lib/i18n");
const { product: independent, isMochi } = require("../app/lib/independent");
const { isDeepStrictEqual } = require("node:util");

const ROOT = path.join(__dirname, "..");
const APP = path.join(ROOT, "app");
const PACKS_PREFIX = "resources/packs/";
const LAUNCHER = path.join(ROOT, "launcher");
const LAUNCHER_MANIFEST = `<?xml version="1.0" encoding="UTF-8"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <assemblyIdentity name="Juzi.Launcher" version="1.0.0.0" type="win32" />
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security>
      <requestedPrivileges>
        <requestedExecutionLevel level="asInvoker" uiAccess="false" />
      </requestedPrivileges>
    </security>
  </trustInfo>
  <application xmlns="urn:schemas-microsoft-com:asm.v3">
    <windowsSettings>
      <longPathAware xmlns="http://schemas.microsoft.com/SMI/2016/WindowsSettings">true</longPathAware>
    </windowsSettings>
  </application>
</assembly>
`;

class BuildError extends Error {}
const USAGE = "用法：node scripts/build-customer.js --pack <客户.dpet 或角色目录> --market cn|overseas --out <输出目录> [--candidate 仅自己测试]\n" +
  "　或：node scripts/build-customer.js --generic --out <输出目录>（不含角色的通用免安装版）";

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length;) {
    const key = argv[i], value = argv[i + 1];
    if (["--generic", "--candidate"].includes(key) && !args[key.slice(2)]) { args[key.slice(2)] = true; i += 1; continue; }
    if (!["--pack", "--out", "--market"].includes(key) || args[key.slice(2)] || !value || value.startsWith("--")) throw new BuildError(USAGE);
    args[key.slice(2)] = key === "--market" ? value : path.resolve(value);
    i += 2;
  }
  if (!args.out || Boolean(args.pack) === Boolean(args.generic) || args.generic && args.candidate) throw new BuildError(USAGE);
  validateMarket(args.generic, args.market);
  return args;
}

function validateMarket(generic, market) {
  if (generic ? market !== undefined : !isMarket(market)) throw new BuildError(USAGE);
}

function rootMarker(market) {
  if (independent) return { format: 1, market, product: independent.id, roleId: independent.roleId, exe: independent.exe };
  return { format: 1, ...(market === undefined ? {} : { market }) };
}

function checkRootMarker(raw, market) {
  let marker;
  try { marker = JSON.parse(raw); } catch { /* reported below */ }
  if (marker?.format !== 1 || marker.market !== market || marker.product !== independent?.id ||
      (independent && !isDeepStrictEqual(marker, rootMarker(market)))) {
    throw new BuildError(`zip 中 ${ROOT_MARKER} 的格式或市场与出包参数不符`);
  }
}

// Reads and checks the customer's character; a .dpet is decrypted into scratch to check it.
function readCustomerPack(src, scratch) {
  const { readPackDir } = require("../app/lib/packs");
  const { isSafePackId } = require("../app/lib/safe-path");
  const { packProblems } = require("./check-packs");
  let stat;
  try { stat = fs.lstatSync(src); } catch { throw new BuildError(`找不到角色包：${src}`); }
  let dir = src, kind = "dir";
  if (stat.isFile() && /\.dpet$/i.test(src)) {
    kind = "dpet";
    dir = path.join(scratch, "dpet-check");
    try { require("../app/lib/dpet").decryptToDir(src, dir); }
    catch (error) { throw new BuildError(`.dpet 角色包无法解开（${error.message}），请重新导出这个角色包`); }
  } else if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new BuildError(`--pack 需要是角色目录或 .dpet 文件：${src}`);
  }
  const { raw, problems } = packProblems(dir, path.basename(src));
  if (problems.length) throw new BuildError(`角色包有问题，请修正后再打包：\n${problems.join("\n")}`);
  // A folder may take its folder name as id; a .dpet has no name of its own to fall back on.
  if (kind === "dpet" && raw.id === undefined) throw new BuildError("角色包缺少 id，请重新导出");
  if (raw.id !== undefined && !isSafePackId(raw.id)) throw new BuildError(`角色 id「${raw.id}」只能用小写字母、数字、- 和 _`);
  const pack = readPackDir(dir);
  if (!pack) throw new BuildError(`角色包的 pack.json 读不出来：${src}`);
  return { src, kind, id: pack.id, name: pack.name, entry: kind === "dpet" ? `${pack.id}.dpet` : pack.id };
}

// File-name part: the character's name when it is usable in a file name, else its id.
function fileLabel({ id, name }) {
  const clean = String(name || "").replace(/[<>:"/\\|?*\u0000-\u001f$]/g, "").trim().replace(/\s+/g, "-");
  return clean && !/^\.+$/.test(clean) ? clean : id;
}

function customerConfig(base, { packsDir, outputDir, electronDist, sign }) {
  const config = structuredClone(base);
  const resources = config.extraResources.filter(item => item.from !== "../characters");
  if (!resources.some(item => item.from === "../packs")) throw new BuildError("app/package.json 的 extraResources 里没有 ../packs，打包配置变了，请先更新本脚本");
  config.extraResources = resources.map(item => (item.from === "../packs" ? { ...item, from: packsDir } : item));
  config.extraMetadata = { ...config.extraMetadata, channel: PORTABLE, portableLayout: PORTABLE_LAYOUT_VERSIONED };
  config.directories = { ...config.directories, output: outputDir };
  config.electronDist = electronDist;
  // Icon and version info are always written; only code signing waits for a certificate.
  config.win = {
    ...config.win,
    executableName: path.basename(EXE, ".exe"),
    target: [{ target: "dir", arch: ["x64"] }],
    signAndEditExecutable: true,
    signExecutable: sign,
  };
  return config;
}

// Problems with the zip's file list: exactly the customer's character (none when entry is
// null: the generic zip), no character cards.
function zipProblems(entries, { entry = null, exe, version }) {
  let names = entries.map(name => name.replace(/\\/g, "/").replace(/^\/+/, ""));
  const problems = [];
  // Check the entire archive, including files inside the expected customer pack.
  for (const name of names) {
    if (/(^|\/)Juzi\.exe$/i.test(name)) problems.push(`包里有旧程序文件名 ${name}`);
  }
  if (version !== undefined) {
    const prefix = `app-${version}/`;
    const rootFiles = [exe, ROOT_MARKER, "README.txt"];
    for (const name of rootFiles) if (!names.includes(name)) problems.push(`根目录缺少 ${name}`);
    for (const name of names) {
      if (!name.startsWith(prefix) && !rootFiles.includes(name)) problems.push(`根目录有多出的条目 ${name}`);
    }
    if (!names.includes(prefix + ".complete")) problems.push(`缺少 ${prefix}.complete`);
    names = names.filter(name => name.startsWith(prefix)).map(name => name.slice(prefix.length));
  }
  const tops = new Set(names.filter(n => n.startsWith(PACKS_PREFIX)).map(n => n.slice(PACKS_PREFIX.length).split("/")[0]).filter(Boolean));
  const inPack = n => n === PACKS_PREFIX + entry || n.startsWith(`${PACKS_PREFIX}${entry}/`);
  if (!names.includes(exe)) problems.push(`缺少程序 ${exe}`);
  if (entry && !tops.has(entry)) problems.push(`缺少客户角色 ${PACKS_PREFIX}${entry}`);
  for (const top of tops) if (top !== entry) problems.push(`多出角色 ${PACKS_PREFIX}${top}`);
  if (names.some(n => n === "resources/characters" || n.startsWith("resources/characters/"))) problems.push("包里有 resources/characters（不应内置角色卡）");
  const roleFiles = independent ? independentFiles(independent) : [];
  const included = names.filter(n => /^resources\/independent\//i.test(n));
  if (!isDeepStrictEqual(included.sort(), roleFiles.sort())) problems.push("独立角色资源缺失或混入其他内容");
  for (const n of names) {
    if (roleFiles.includes(n)) continue;
    if (entry && inPack(n)) continue;
    if (/\.dpet$/i.test(n)) problems.push(`多出角色包文件 ${n}`);
    else if (/(^|\/)pack\.json$/i.test(n)) problems.push(`多出角色 ${n}`);
  }
  return problems;
}

async function checkPortableZip(zipFile, options) {
  const unzipper = require(require.resolve("unzipper", { paths: [path.join(APP, "node_modules", "app-builder-lib"), APP] }));
  const directory = await unzipper.Open.file(zipFile);
  const problems = zipProblems(directory.files.map(file => file.path), options);
  if (problems.length) throw new BuildError(`zip 内容不对：\n${problems.join("\n")}`);
  const markers = directory.files.filter(file => file.path === ROOT_MARKER);
  if (markers.length !== 1) throw new BuildError(`zip 应恰好包含一份 ${ROOT_MARKER}`);
  checkRootMarker(await markers[0].buffer(), options.market);
}

// customer null: the generic build, whose packs folder is empty or absent. The notices and
// production-dependency checks are passed in by tests, which have no full program folder.
function checkUnpacked(unpackedDir, customer, {
  assertPackaged = require("./assert-packaged-notices").assertPackaged,
  assertDeps = require("./assert-packaged-deps").assertPackagedDeps,
  versioned = false,
} = {}) {
  assertPackaged(unpackedDir);
  try {
    assertDeps(unpackedDir);
  } catch (error) {
    throw new BuildError(error.message);
  }
  const asar = require(require.resolve("@electron/asar", { paths: [APP] }));
  const manifest = JSON.parse(asar.extractFile(path.join(unpackedDir, "resources", "app.asar"), "package.json").toString("utf8"));
  if (!isDeepStrictEqual(manifest.independent ?? null, independent)) throw new BuildError("产品身份不符");
  if (manifest.channel !== PORTABLE) throw new BuildError(`打包后的 package.json 没有 "channel": "portable"（实际 ${manifest.channel}）`);
  if (versioned && manifest.portableLayout !== PORTABLE_LAYOUT_VERSIONED) {
    throw new BuildError(`打包后的 package.json 没有 "portableLayout": "${PORTABLE_LAYOUT_VERSIONED}"`);
  }
  const packsDir = path.join(unpackedDir, "resources", "packs");
  const packs = fs.existsSync(packsDir) ? fs.readdirSync(packsDir) : [];
  const wanted = customer ? [customer.entry] : [];
  if (packs.join("\n") !== wanted.join("\n")) {
    throw new BuildError(`程序目录里的角色不对：${packs.join(", ") || "（空）"}，${customer ? `应只有 ${customer.entry}` : "通用版不应有任何角色"}`);
  }
  if (fs.existsSync(path.join(unpackedDir, "resources", "characters"))) throw new BuildError("程序目录里有 resources/characters（不应内置角色卡）");
}

function localElectron(manifest) {
  const dist = path.join(APP, "node_modules", "electron", "dist");
  let version = "";
  try { version = require(path.join(APP, "node_modules", "electron", "package.json")).version; } catch { /* reported below */ }
  const wanted = manifest.devDependencies.electron;
  if (version !== wanted || !fs.existsSync(path.join(dist, "electron.exe"))) {
    throw new BuildError(`本机没有 Electron ${wanted}（app/node_modules/electron/dist），请先在 app 目录运行 npm ci 和 npx --no install-electron；本脚本不下载`);
  }
  return dist;
}

function runBuilder(configFile) {
  const cli = path.join(APP, "node_modules", "electron-builder", "cli.js");
  const env = { ...process.env };
  if (independent) {
    for (const key of Object.keys(env)) if (/^(WIN_)?CSC_/i.test(key)) delete env[key];
  }
  if (!env.CSC_LINK) env.CSC_IDENTITY_AUTO_DISCOVERY = "false";
  const run = spawnSync(process.execPath, [cli, "--win", "--x64", "--dir", "--publish", "never", "--config", configFile], {
    cwd: APP, stdio: "inherit", env, windowsHide: true,
  });
  if (run.error) throw new BuildError(`electron-builder 没能启动：${run.error.message}`);
  if (run.status !== 0) throw new BuildError(`electron-builder 失败（退出码 ${run.status}），看上面的输出`);
}

function checkPortableVersion(version) {
  if (typeof version !== "string" || version.length > 251 ||
      !/^(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}$/.test(version)) {
    throw new BuildError(`免安装版需要 x.y.z 正式版本号（实际 ${version}），请修改 app/package.json 的版本号后重试`);
  }
}

function compileLauncher(exe, { sources = [], main = "Launcher" } = {}) {
  const windows = process.env.WINDIR || process.env.SystemRoot;
  const csc = windows && path.join(windows, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  if (process.platform !== "win32" || !csc || !fs.existsSync(csc)) {
    throw new BuildError("找不到系统 .NET Framework 4.x 的 csc.exe，请在 Windows x64 上打包");
  }
  const manifest = exe + ".manifest";
  const textSource = exe + ".messages.cs";
  const csharpString = value => JSON.stringify(value).replace(/[\u0085\u2028\u2029]/g, char =>
    "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));
  const messages = { ExeName: EXE, ProductId: independent?.id ?? "", RoleId: independent?.roleId ?? "" };
  for (const [lang, suffix] of [["zh", "Zh"], ["en", "En"], ["ja", "Ja"]]) {
    if (lang === "ja" && !independent?.languages.includes("ja")) {
      messages.AppNameJa = messages.NoVersionJa = messages.RollbackJa = "";
      continue;
    }
    messages["AppName" + suffix] = t("app.name", undefined, lang);
    messages["NoVersion" + suffix] = independent ? t("independent.no_version", undefined, lang) : t("launcher.no_version", undefined, lang);
    messages["Rollback" + suffix] = independent ? t("independent.rolled_back_failed", undefined, lang) : "";
  }
  const constants = Object.entries(messages).map(([name, value]) =>
    `    internal const string ${name} = ${csharpString(value)};`).join("\n");
  fs.writeFileSync(manifest, LAUNCHER_MANIFEST, { flag: "wx" });
  try {
    fs.writeFileSync(textSource, `internal static class LauncherText {\n${constants}\n}\n`, { flag: "wx" });
    try {
      execFileSync(csc, [
        "/nologo", "/utf8output", "/codepage:65001", "/langversion:5", "/target:winexe", "/platform:x64",
        "/optimize+", "/r:System.Web.Extensions.dll", "/r:System.Windows.Forms.dll",
        `/main:${main}`, `/win32icon:${path.join(APP, "build", "icon.ico")}`,
        `/win32manifest:${manifest}`, `/out:${exe}`, path.join(LAUNCHER, "Launcher.cs"), textSource, ...sources,
      ], { env: { ...process.env, TEMP: path.dirname(exe), TMP: path.dirname(exe) }, windowsHide: true, stdio: "inherit" });
    } finally {
      fs.rmSync(textSource);
    }
  } finally {
    fs.rmSync(manifest);
  }
}

function independentFiles(product) {
  return ["resources/independent/cards.json", "resources/independent/packs/" + product.roleId + ".dpet",
    ...(product.collection ? ["resources/independent/collection.json"] : [])];
}

// Read by Launcher.cs without running the candidate. All critical files travel together.
function completionMarker(product, version, index) {
  const files = [...index.components.exe.files, ...index.components.app.files];
  const paths = [product.exe + ".exe", "resources/app.asar", ...independentFiles(product)];
  const hashes = paths.map(name => {
    const hash = files.find(item => item.path === name)?.sha256;
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new BuildError("Missing indexed resource " + name);
    return hash;
  });
  return [product.id, product.roleId, version, ...hashes].join("\n");
}

function portableReadme() {
  const rollback = `.\\${EXE} --previous`;
  const mochi = isMochi(independent);
  const data = mochi && "data-" + independent.id;
  const lines = [
    ...(mochi ? [
      "==== 中文 / English / 日本語 ====",
      "【换版保留进度】仅限年糕独立版，请先读完再启动。",
      "1. 在同一台电脑上使用同一个 Windows 账户，从托盘退出年糕，保留整个旧版文件夹。",
      "2. 将可信来源的新版年糕 ZIP 完整解压到新的空文件夹。先不要启动新版。",
      "3. 若新版已有数据或已启动过，请保留两份，不要合并或覆盖。要保留旧档，请另找空文件夹重新解压。",
      `4. 将旧版根目录下整个 ${data} 文件夹复制到新版 ${EXE} 旁，不要移动原件。`,
      "   不要复制 .update、程序或单独的角色文件。复制失败时，换个空文件夹从第 2 步重试。",
      `5. 双击新版根目录的 ${EXE}，核对语言、观察手册中的收藏以及选中的玩具。以后只用新版，检查快捷方式和开机自启。`,
      `若启动失败或进度不对，请先退出新版，再打开旧版根目录的 ${EXE}。`,
      "旧版只保留复制时的进度，两边不会同步。数据可能包含聊天和密钥，请不要上传或发给他人。",
      "",
      "【首次使用】仅限没有旧档时。",
    ] : []),
    `请将 ZIP 完整解压到新建的空文件夹，再双击根目录中的 ${EXE}。`,
    "首次启动失败时，请将 ZIP 重新完整解压到另一个新建的空文件夹后重试。不要覆盖已有数据。",
    ...(mochi ? ["", "【同目录回退】只切换程序，不恢复存档，也不会查找其他文件夹里的旧版。请先退出年糕。"] : []),
    "只有升级后同一目录中仍保留可用的上一版，才可回退。请在根目录打开 PowerShell，运行以下命令。",
    rollback,
    "",
    ...(mochi ? [
      "==== English ====",
      "[Keep your progress] For Mochi standalone only. Read before launching.",
      "1. On the same PC, use the same Windows account. Quit Mochi from the system tray. Keep the entire old folder.",
      "2. Extract the full new Mochi ZIP from a trusted source to a new, empty folder. Do not start Mochi yet.",
      "3. If you already started the new version or it has data, keep both copies and never overwrite or merge them.",
      "   To use the old save, extract the ZIP again into another empty folder.",
      `4. Copy the entire ${data} folder from the old root next to the new ${EXE} (do not move it).`,
      "   Do not copy .update, program files and individual character files. If copying fails, repeat step 2 in a fresh folder.",
      `5. Open ${EXE} in the new root. Check your language, Observation journal favorites and toys. Use only the new copy`,
      "   from now on. Check your shortcuts and Windows startup settings.",
      `If startup fails or progress is missing, quit the new version and open ${EXE} in the root of the old folder.`,
      "The old copy keeps only your progress at the time of copying. The folders do not sync.",
      "Never upload or share the data folder. It may contain chats and API keys.",
      "",
      "[First launch] Only if you have no previous save.",
    ] : []),
    `Extract the entire ZIP to a new, empty folder and double-click ${EXE} in the root folder.`,
    "If the first launch fails, extract the entire ZIP to another new, empty folder and try again. Do not overwrite existing data.",
    ...(mochi ? ["", "[Roll back in place] Quit Mochi first. This changes only the program version.",
      "It does not restore save data or search other folders for older versions."] : []),
    "You can roll back only after an upgrade and only if a usable previous version remains in the same folder. Open PowerShell in the root folder and run the following command.",
    rollback,
  ];
  if (independent?.languages.includes("ja")) {
    lines.push("",
      ...(mochi ? [
        "==== 日本語 ====",
        "【データを引き継ぐ】もち単体版専用です。起動前にお読みください。",
        "1. 同じパソコンで同じ Windows アカウントを使い、通知領域から「もち」を終了します。旧版のフォルダーは丸ごと残します。",
        "2. 信頼できる配布元から入手した新版の ZIP を新しい空のフォルダーにすべて展開します。まだ起動しないでください。",
        "3. 新版を起動済みの場合やデータがある場合は、両方を残し、統合せず、上書きしないでください。",
        "   旧版のデータを使うには、別の空のフォルダーに展開し直します。",
        `4. 旧版のルートにある ${data} フォルダーを丸ごと新版の ${EXE} と同じ場所にコピーします。移動しないでください。`,
        "   .update、プログラム、個別のキャラクターファイルはコピーしません。失敗したら別の空のフォルダーで手順 2 からやり直します。",
        `5. 新版のルートにある ${EXE} を開き、言語、観察ノートのお気に入り、おもちゃを確認します。以降は新版だけを使い、`,
        "   ショートカットや自動起動の設定も確認してください。",
        `起動できない場合やデータが違う場合は、新版を終了して旧版のルートにある ${EXE} を開いてください。`,
        "旧版のデータはコピー時点のままで、新版とは同期されません。チャットや API キーが含まれる場合があります。",
        "データフォルダーをアップロードしないでください。他の人にも渡さないでください。",
        "",
        "【初めて使う】以前のデータがない場合のみ。",
      ] : []),
      `ZIP ファイルを新しい空のフォルダーにすべて展開し、ルートフォルダーの ${EXE} をダブルクリックしてください。`,
      "初回起動に失敗した場合は、別の新しい空のフォルダーに ZIP ファイルをすべて展開し直し、再度起動してください。既存のデータは上書きしないでください。",
      ...(mochi ? ["", "【同じフォルダー内で戻す】先に「もち」を終了します。戻せるのはプログラムのみです。",
        "データは復元されません。別のフォルダーにある旧版も検索しません。"] : []),
      "アップデート後も同じフォルダーに使用可能な前のバージョンが残っている場合に限り、そのバージョンに戻せます。ルートフォルダーで PowerShell を開き、次のコマンドを実行してください。",
      rollback);
  }
  return lines.join("\r\n") + "\r\n";
}

// The pilot used ZipFile on Windows. Package the checked program folder once.
async function writePortableZip({ unpacked, staging, built, version, customer, market }) {
  validateMarket(!customer && !independent, market);
  checkPortableVersion(version);
  fs.mkdirSync(staging);
  compileLauncher(path.join(staging, EXE));
  const versionDir = path.join(staging, `app-${version}`);
  require("../app/lib/pack-seed").copyTree(unpacked, versionDir);
  const index = await require("./portable-release.cjs").indexPortableDirectory(versionDir);
  fs.writeFileSync(path.join(versionDir, "components.json"), JSON.stringify(index), { flag: "wx" });
  fs.writeFileSync(path.join(versionDir, ".complete"), independent ? completionMarker(independent, version, index) : "");
  if (independent) console.log("components.json SHA-256: " + require("node:crypto").createHash("sha256").update(JSON.stringify(index)).digest("hex"));
  fs.writeFileSync(path.join(staging, ROOT_MARKER), JSON.stringify(rootMarker(market)) + "\n");
  fs.writeFileSync(path.join(staging, "README.txt"), portableReadme());
  const shell = path.join(process.env.SystemRoot || process.env.WINDIR, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const zipCommand = [
    "$ErrorActionPreference = 'Stop'",
    "[AppContext]::SetSwitch('Switch.System.IO.Compression.ZipFile.UseBackslash', $false)",
    "Add-Type -AssemblyName System.IO.Compression.FileSystem",
    "[IO.Compression.ZipFile]::CreateFromDirectory($env:JUZI_ZIP_SOURCE, $env:JUZI_ZIP_DESTINATION, 'Optimal', $false, [Text.Encoding]::UTF8)",
  ].join("; ");
  execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command", zipCommand], {
    env: { ...process.env, JUZI_ZIP_SOURCE: staging, JUZI_ZIP_DESTINATION: built }, windowsHide: true, stdio: "inherit",
  });
  await checkPortableZip(built, { entry: customer?.entry ?? null, exe: EXE, version, market });
}

// On a tag build the generic zip must carry the tag's version: the update catalog looks it
// up by the release's version (brand.portableZipName).
function checkTagVersion(version, env = process.env) {
  if (env.GITHUB_REF_TYPE === "tag" && env.GITHUB_REF_NAME !== `v${version}`) {
    throw new BuildError(`标签 ${env.GITHUB_REF_NAME} 和 app/package.json 的版本 ${version} 不一致，请改成同一版本后重新打标签`);
  }
}

const CANDIDATE_HINT = "给用户的包只能从最新的已发布版本构建；自己测试请加 --candidate";

// GitHub redirects releases/latest to the newest public release, never to a draft or a
// prerelease. Local release/v* tags exist before that and may also be out of date.
async function publishedVersion(fetcher = fetch) {
  let location;
  try {
    const response = await fetcher(`${require("../app/lib/update-sources").RELEASES_URL}/latest`,
      { redirect: "manual", signal: AbortSignal.timeout(20000) });
    location = response.headers.get("location");
  } catch (error) {
    throw new BuildError(`查不到公开发布的最新版本（${error.cause?.code || error.message}），请检查网络后重试。${CANDIDATE_HINT}`);
  }
  const version = /\/releases\/tag\/v(\d+\.\d+\.\d+)$/.exec(location || "")?.[1];
  if (!version) throw new BuildError(`公开仓库没有返回最新版本（${location || "无跳转地址"}）。${CANDIDATE_HINT}`);
  return version;
}

// Customers only get the newest published version, built from its unchanged baseline commit.
function checkReleased(version, published, cwd = ROOT) {
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
  if (version !== published) throw new BuildError(`公开发布的最新版本是 ${published}，当前代码是 ${version}。${CANDIDATE_HINT}`);
  const tag = `release/v${version}`;
  let baseline;
  try { baseline = git("rev-parse", "--verify", `refs/tags/${tag}^{commit}`); }
  catch { throw new BuildError(`本地没有标签 ${tag}，请先 git fetch --tags`); }
  if (git("rev-parse", "HEAD") !== baseline) throw new BuildError(`当前提交不是 ${tag}。${CANDIDATE_HINT}`);
  const changed = git("status", "--porcelain", "--untracked-files=all", "--", "app", "launcher", "scripts");
  if (changed) throw new BuildError(`程序文件有未提交的改动：\n${changed}\n${CANDIDATE_HINT}`);
}

function independentZipName(product, version) {
  checkPortableVersion(version);
  const channel = version.startsWith("0.") ? "trial" : "candidate";
  return `${product}-${version}-${channel}-win-x64.zip`;
}

async function buildCustomer({ pack, out, generic = false, candidate = false, market, independentDir }) {
  if (Boolean(independentDir) !== Boolean(independent) || (independent && (pack || generic || candidate))) throw new BuildError(USAGE);
  validateMarket(generic, market);
  const manifest = JSON.parse(fs.readFileSync(path.join(APP, "package.json"), "utf8"));
  checkPortableVersion(manifest.version);
  if (generic) checkTagVersion(manifest.version);
  else if (!candidate && !independent) checkReleased(manifest.version, await publishedVersion());
  const electronDist = localElectron(manifest);
  if (!fs.existsSync(path.join(APP, "vendor", "voice"))) throw new BuildError("缺 app/vendor/voice（语音运行时），请先运行 npm run fetch-vendor");
  fs.mkdirSync(out, { recursive: true });
  const work = fs.mkdtempSync(path.join(out, ".juzi-customer-"));
  try {
    const customer = generic || independent ? null : readCustomerPack(pack, work);
    console.log(independent ? independent.id : customer ? `客户角色：${customer.name}（${customer.id}，${customer.kind}）` : "通用免安装版：不含任何角色");
    const packsDir = path.join(work, "packs");
    fs.mkdirSync(packsDir);
    if (customer) {
      const staged = path.join(packsDir, customer.entry);
      if (customer.kind === "dpet") fs.copyFileSync(customer.src, staged, fs.constants.COPYFILE_EXCL);
      else require("../app/lib/pack-seed").copyTree(customer.src, staged);
    }
    const product = manifest.build.productName;
    const zipName = independent ? independentZipName(product, manifest.version)
      : customer ? `${product}-${manifest.version}-${fileLabel(customer)}${candidate ? "-candidate" : ""}-win-x64.zip`
      : require("../app/lib/brand").portableZipName(manifest.version);
    const outputDir = path.join(work, "dist");
    const config = customerConfig(manifest.build, { packsDir, outputDir, electronDist, sign: !independent && Boolean(process.env.CSC_LINK) });
    if (independent) {
      config.extraResources.push({ from: independentDir, to: "independent" });
      config.publish = null;
    }
    const configFile = path.join(work, "electron-builder.json");
    fs.writeFileSync(configFile, JSON.stringify(config, null, 2));
    runBuilder(configFile);
    const unpacked = path.join(outputDir, "win-unpacked");
    checkUnpacked(unpacked, customer, { versioned: true });
    const built = path.join(work, zipName);
    await writePortableZip({ unpacked, staging: path.join(work, "versioned"), built, version: manifest.version, customer, market });
    const target = path.join(out, zipName);
    if (independent) fs.copyFileSync(built, target, fs.constants.COPYFILE_EXCL);
    else {
      fs.rmSync(target, { force: true });
      fs.renameSync(built, target);
    }
    fs.rmSync(work, { recursive: true, force: true });
    console.log(`完成：${target}（${(fs.statSync(target).size / 1024 / 1024).toFixed(1)} MB）`);
    return target;
  } catch (error) {
    console.error(`临时目录保留以便排查：${work}`);
    throw error;
  }
}

if (require.main === module) {
  Promise.resolve().then(() => buildCustomer(parseArgs(process.argv.slice(2)))).catch(error => {
    console.error(error instanceof BuildError ? error.message : error);
    process.exit(1);
  });
}

module.exports = { BuildError, parseArgs, readCustomerPack, fileLabel, customerConfig, zipProblems, checkUnpacked, checkRootMarker,
  completionMarker, independentFiles, independentZipName, portableReadme,
  publishedVersion, checkReleased, checkTagVersion, checkPortableVersion, compileLauncher, writePortableZip, buildCustomer };
