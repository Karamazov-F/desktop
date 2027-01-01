"use strict";
const BagReturn = require("../lib/bag-return");
const { foods, getFood } = require("../lib/food-catalog");
const { t } = require("../lib/i18n");
const { surfaceCapabilities } = require("../lib/capability-catalog");

const finite = Number.isFinite;
const inside = (point, area) => finite(point?.x) && finite(point?.y) &&
  point.x >= area.x && point.x < area.x + area.width && point.y >= area.y && point.y < area.y + area.height;
const velocity = value => finite(value) ? Math.max(-2200, Math.min(2200, value)) : 0;
function owns(event, window) {
  const contents = window && !window.isDestroyed() ? window.webContents : null;
  return Boolean(contents?.mainFrame && event?.sender === contents && event.senderFrame === contents.mainFrame);
}

function attachFood({ runtime, getStage, getInput, getInventory, getArea, onEaten }) {
  let pack = null, id = 0, food = null, lastDrop = null, dropNotice = 0;
  let packRevision = 0;
  const bagBounds = new Map();
  const eligible = () => pack?.kind === "pet" && Boolean(pack.behaviorTree) &&
    surfaceCapabilities(pack, { surface: "pet" }).directions.length > 0;
  const hasBag = () => runtime.play?.owns(pack);
  // Nest placement doesn't need a gait. Its return target must survive
  // even when this role cannot chase food.
  const canPlaceNest = () => hasBag() && Boolean(runtime.nest?.bagItem?.());
  const desktopAllowed = () => runtime.space?.snapshot()?.allowed.desktop === true;
  const present = () => eligible() && desktopAllowed() && dragSurface() === "pet";
  const dragSurface = () => {
    const space = runtime.space?.snapshot();
    return space?.travel ? null : space?.activeSurface ?? null;
  };
  const stageArea = () => {
    const stage = getStage();
    if (eligible() && desktopAllowed() && food && stage && !stage.isDestroyed()) {
      const bounds = stage.getBounds();
      if (inside(food, bounds)) return bounds;
    }
  };
  const send = (win, channel, payload) => {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel, payload);
  };
  const describe = item => ({ ...item, name: t(item.nameKey),
    description: t(hasBag() && item.id === "fish_rice_ball" ?
      (runtime.play.shared ? "play.shared.rice_ball" : "play.rice_ball") : item.descriptionKey) });
  function state(surface) {
    const stock = getInventory()?.snapshot();
    const space = runtime.space?.snapshot();
    const nest = runtime.nest?.bagItem?.();
    if (surface && (space?.activeSurface !== surface || space.travel)) return { enabled: false };
    const feeding = eligible() && !!stock;
    const shared = runtime.play?.shared;
    const tabs = hasBag() ? {
      shared, bag: t("play.bag"), food: feeding ? t("play.food") : nest?.name, toys: t("play.toys"), plants: t("play.plants"),
      foodSource: feeding ? t(shared ? "play.shared.food_source" : "play.food_source") : "",
      toysSource: runtime.play.collectedToys(pack.id) ? t(shared ? "play.shared.all_toys" : "play.all_toys") :
        t(shared ? "play.shared.unlock" : "play.unlock"),
      guide: t("play.desktop"), close: t("play.close"), unavailable: t("play.busy"),
    } : null;
    if (!feeding && !tabs) return { enabled: false };
    return { enabled: true, ...(tabs && { tabs, returningFood: surface === "wallpaper" && !!food?.held && food.heldSurface === surface }),
      nest, desktopAllowed: desktopAllowed(), writable: feeding && stock.writable,
      packRevision, epoch: space?.epoch,
      bagReturnEnabled: !space?.travel && desktopAllowed(),
      labels: { feed: t("food.ui.feed"), chat: t("food.ui.chat"), bag: t("food.ui.bag"), desktopOff: t("food.ui.desktop_off") },
      items: feeding ? foods.map(item => ({ ...describe(item), count: item.acquisition === "unlimited" ? null : stock.stock[item.id] || 0 })) : [],
      active: feeding ? food?.item.id ?? null : null, drop: feeding && lastDrop && { id: lastDrop.id, item: describe(lastDrop.item) } };
  }
  function openBag() {
    const surface = dragSurface();
    const view = surface === "pet" ? getStage() : surface === "wallpaper" ? getInput() : null;
    const next = state(surface);
    if (!next.tabs || !view || view.isDestroyed() || view.webContents.isDestroyed()) return false;
    send(view, "food-bag", { ...next, open: true });
    return true;
  }
  function publish() {
    const stage = getStage();
    const area = stageArea();
    const world = area ? { id: food.id, version: food.version, icon: food.item.icon, x: food.x - area.x, y: food.y - area.y,
      vx: food.vx, vy: food.vy, held: food.held, resting: food.settled === true, interactive: Boolean(dragSurface()) } : null;
    send(stage, "stage-food", world);
    send(stage, "food-bag", state("pet"));
    send(getInput(), "food-bag", state("wallpaper"));
    runtime.syncDesktopProps();
  }
  function changed() {
    if (!desktopAllowed()) food = null;
    else if (food?.held && food.heldSurface !== dragSurface()) releaseHeldFood();
    publish();
  }
  function releaseHeldFood() {
    food.held = false;
    food.version++;
  }
  function accept(event, payload) {
    const stage = getStage();
    const fromStage = owns(event, stage), window = fromStage ? stage : getInput();
    if (!owns(event, window)) return false;
    if (!eligible() && (!(payload?.type === "bag-bounds" || payload?.type === "nest-place") || !canPlaceNest())) return false;
    const surface = fromStage ? "pet" : "wallpaper", space = runtime.space?.snapshot();
    const matches = space && !space.travel && space.activeSurface === surface &&
      payload?.packRevision === packRevision && payload.epoch === space.epoch;
    if (payload?.type === "bag-bounds") {
      if (!matches || !Array.isArray(payload.rects) || payload.rects.length > 2) return false;
      const area = window.getBounds();
      const rects = payload.rects.filter(rect => inside(rect, { x: 0, y: 0, width: area.width, height: area.height }) &&
        finite(rect.width) && finite(rect.height) && rect.width > 0 && rect.height > 0 &&
        rect.x + rect.width <= area.width + 1 && rect.y + rect.height <= area.height + 1);
      bagBounds.set(surface, { window, rects, epoch: space.epoch, packRevision });
      return true;
    }
    if (payload?.type === "ack") {
      if (payload.id === lastDrop?.id) { lastDrop = null; publish(); }
      return true;
    }
    if (!desktopAllowed()) return false;
    if (payload?.type === "nest-place") {
      const area = getArea();
      return Boolean(matches && area && inside(payload, area) &&
        runtime.nest?.place?.({ x: payload.x, y: payload.y, vx: velocity(payload.vx), vy: velocity(payload.vy) }));
    }
    if (payload?.type === "throw") {
      const store = getInventory()?.snapshot(), item = getFood(payload.item);
      const screen = getArea();
      if (!matches) return false;
      if (food || !store?.writable || !item || !screen || !inside(payload, screen) ||
          item.acquisition !== "unlimited" && !(store.stock[item.id] > 0)) return false;
      food = { item, id: ++id, version: 1, x: payload.x, y: payload.y, vx: velocity(payload.vx), vy: velocity(payload.vy), held: false };
    } else {
      const stageBounds = fromStage && stage.getBounds();
      const surface = dragSurface();
      if (!food || payload?.id !== food.id || payload.version !== food.version || !stageBounds ||
          (payload.type !== "settled" && !surface)) return false;
      if (payload.type === "hold" && !food.held && inside(payload, stageBounds)) {
        Object.assign(food, { x: payload.x, y: payload.y, held: true, heldSurface: surface, settled: false, vx: 0, vy: 0, version: food.version + 1 });
        runtime.tree.cancelFood();
      } else if (payload.type === "release" && food.held) {
        if (!inside(payload, getArea() || stageBounds) || (surface === "wallpaper" && payload.rethrow !== false &&
            BagReturn.outcome(bagTargets(), payload) === "return")) food = null;
        else Object.assign(food, { x: payload.x, y: payload.y, vx: velocity(payload.vx), vy: velocity(payload.vy), held: false, version: food.version + 1 });
      } else if (payload.type === "return" && food.held) {
        food = null;
      } else if (payload.type === "settled" && !food.held && !food.settled && inside(payload, stageBounds)) {
        Object.assign(food, { x: payload.x, y: payload.y, vx: 0, vy: 0, settled: true });
        return true;
      } else {
        return false;
      }
    }
    publish();
    if (food && !food.held) {
      // A cancelled drag also releases the food, without a new feeding intent.
      if (payload.type === "throw" || (payload.type === "release" && payload.rethrow === true)) runtime.quiet?.finish(pack.id);
      runtime.tree.dispatch("food");
    }
    return true;
  }
  function target() {
    const stage = getStage(), area = stage && !stage.isDestroyed() && stage.getBounds();
    if (food && !food.held && area && inside(food, area)) return { id: food.id, version: food.version, x: food.x - area.x };
    return null;
  }
  function consume(ticket) {
    const current = food, roleId = pack?.id;
    if (!present() || !current?.settled || current.id !== ticket?.id || current.version !== ticket?.version ||
        current.held || !getInventory()?.consume(current.item.id, roleId)) return false;
    food = null;
    const view = describe(current.item);
    send(getStage(), "stage-food-eaten", { id: current.id, rarity: view.rarity });
    publish();
    onEaten(view, roleId);
    return true;
  }
  function bagTargets() {
    const space = runtime.space?.snapshot(), bag = bagBounds.get(space?.activeSurface);
    if (!bag || (!eligible() && !canPlaceNest()) || space.travel || space.epoch !== bag.epoch || packRevision !== bag.packRevision ||
        bag.window.isDestroyed() || !bag.window.isVisible()) return [];
    const bounds = bag.window.getBounds();
    return bag.rects.map(rect => ({ ...rect, x: rect.x + bounds.x, y: rect.y + bounds.y }));
  }
  return { accept, changed, consume, publish, state, openBag, target, bagTargets, onStage: () => Boolean(stageArea()),
    available: () => eligible() && desktopAllowed() && Boolean(food && !food.held),
    stateFor(event) {
      if (owns(event, getStage())) return state("pet");
      if (owns(event, getInput())) return state("wallpaper");
      return null;
    },
    active: () => Boolean(food) && eligible(),
    stageResized(bounds) {
      if (!food) return;
      runtime.tree.cancelFood();
      if (!inside(food, bounds)) food = null;
      else {
        releaseHeldFood();
        food.settled = false;
      }
      publish();
    },
    update(next, replaced) {
      if (next?.id !== pack?.id || replaced) {
        packRevision++;
        if (food?.held) releaseHeldFood();
      }
      pack = next;
      changed();
    },
    dropped(items) {
      if (!items.length) return;
      lastDrop = { id: ++dropNotice, item: getFood(items.at(-1).id) };
      publish();
    },
    context(roleId) {
      if (!eligible() || roleId !== pack.id) return null;
      const day = getInventory()?.snapshot().day;
      const byRole = day?.eatenByRole;
      const eaten = byRole && Object.hasOwn(byRole, roleId) ? byRole[roleId] : null;
      const list = counts => Object.entries(counts || {}).map(([key, count]) => {
        const item = getFood(key);
        return item && { ...describe(item), count };
      }).filter(Boolean);
      return { earned: list(day?.earned), eaten: list(eaten), chasing: food && !food.held ? describe(food.item) : null };
    },
  };
}
module.exports = { attachFood };
