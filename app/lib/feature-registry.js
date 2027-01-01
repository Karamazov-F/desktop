"use strict";

const { behaviorTypes } = require("./capability-catalog");
const { tarotAvailable } = require("./market");

function feature({ user, tree, tools = [], context = [], routes = [], menu = [], menuPrefix }) {
  return { user, tree, model: { execute: tools.length > 0, sense: context.length > 0, tools, context },
    routes, menu, menuPrefix };
}

const features = {
  perform: feature({ user: true, tree: true, tools: ["play_action"], routes: ["perform"] }),
  rest: feature({ user: true, tree: true, tools: ["set_pet_rest"], routes: ["rest"] }),
  move: feature({ user: true, tree: true, tools: ["pet_move_to"], context: ["position"], routes: ["move", "positionMove"] }),
  treeClip: feature({ user: false, tree: true, routes: ["treeClip"] }),
  space: feature({ user: true, tree: true, tools: ["move_to_space"], context: ["space"], menu: ["space:desktop", "space:wallpaper"] }),
  nest: feature({ user: true, tree: true, tools: ["set_pet_nest"], context: ["inNest"], routes: ["nest"] }),
  nestVisibility: feature({ user: true, tree: false, menu: ["toggle-nest"] }),
  pickup: feature({ user: true, tree: false, context: ["held"] }),
  food: feature({ user: true, tree: true, context: ["lastMeal"] }),
  play: feature({ user: true, tree: false, menu: ["play-mode", "play-bag"] }),
  speech: feature({ user: true, tree: true, routes: ["line"], menu: ["compose", "chat", "history", "chatter"] }),
  face: feature({ user: true, tree: false, menu: ["face-left", "face-right"] }),
  voice: feature({ user: true, tree: false, menu: ["voice"] }),
  interactions: feature({ user: true, tree: false, menu: ["interactions"] }),
  display: feature({ user: true, tree: false, menu: ["toggle-hidden", "display-details"] }),
  importRole: feature({ user: true, tree: false, menu: ["import-role"] }),
  tarot: { ...feature({ user: true, tree: false, tools: ["request_tarot_reading", "request_daily_tarot_reading"], menu: ["tarot"] }),
    available: tarotAvailable },
  diaryReader: feature({ user: true, tree: false, tools: ["open_diary"] }),
  settings: feature({ user: true, tree: false, menu: ["settings"] }),
  promptEdit: feature({ user: true, tree: false, menu: ["developer"], menuPrefix: "prompt-mid-hot-edit:" }),
  quit: feature({ user: true, tree: false, menu: ["quit"] }),
  memory: feature({ user: true, tree: false, tools: ["remember", "forget"], context: ["memory"] }),
  vision: feature({ user: true, tree: false, tools: ["glance_screen"] }),
  replyOptions: feature({ user: false, tree: false, tools: ["show_reply_options"] }),
};

function findUnregistered({ routes = [], items = [], actionTypes = new Map() }, registry = features) {
  const rows = Object.values(registry);
  const missing = routes.filter(route => !rows.some(row => row.routes.includes(route))).map(route => `route:${route}`);
  function visit(menuItems) {
    for (const { id, children } of menuItems) {
      const type = actionTypes.get(id);
      if (!rows.some(row => behaviorTypes.includes(type) ? row.routes.includes(type)
        : row.menu.includes(id) || (row.menuPrefix && id.startsWith(row.menuPrefix)))) missing.push(`menu:${id}`);
      if (children) visit(children);
    }
  }
  visit(items);
  return missing;
}

const needsTurnConfirmation = name => name !== "glance_screen" && Object.values(features).some(row =>
  row.user && row.model.tools.includes(name));

module.exports = { features, findUnregistered, needsTurnConfirmation };
