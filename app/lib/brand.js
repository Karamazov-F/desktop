"use strict";

const path = require("node:path");
const { product } = require("./independent");

// 软件的对外显示名与不可更改的身份标识。显示名只用于用户看得到的地方；
// APP_ID 决定 Windows 把它当作哪一个程序（更新链、卸载项），USER_DATA_DIR_NAME
// 决定用户设置、Key、聊天、记忆所在目录。两者在改显示名时必须保持不变。
const PRODUCT_NAME = product?.exe ?? "Covekin";
const APP_ID = product?.id ?? "app.desktop-pet.custom";
const USER_DATA_DIR_NAME = product?.id ?? "desktop-pet";
const SESSION_DATA_DIR_NAME = USER_DATA_DIR_NAME + "-session";
const WINDOW_ICON_FILE = "build/icon.ico";
const WINDOW_ICON_PATH = path.join(__dirname, "..", WINDOW_ICON_FILE);

const installerFileName = (version) => `${PRODUCT_NAME}-Setup-${version}.exe`;
// 每次发版附在 Release 上、不含任何角色的通用免安装 zip；更新目录按这个名字认它。
const portableZipName = (version) => `${PRODUCT_NAME}-${version}-win-x64.zip`;
const displayName = () => product?.names[require("./i18n").getLanguage()] ?? PRODUCT_NAME;
const windowTitle = (label) => (label ? `${displayName()} · ${label}` : displayName());
// 托盘提示：软件名在前，有当前角色时附上角色名。
const trayTooltip = (characterName) => product ? displayName() : windowTitle(characterName);

module.exports = { PRODUCT_NAME, APP_ID, USER_DATA_DIR_NAME, SESSION_DATA_DIR_NAME, WINDOW_ICON_FILE, WINDOW_ICON_PATH,
  installerFileName, portableZipName, windowTitle, trayTooltip };
