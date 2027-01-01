"use strict";

const { validRect, contains, intersectRect } = require("./window-perch");
const { uncoveredArea } = require("./wallpaper-observer");
const { scaleAt } = require("./scene-ground");

const point = value => Array.isArray(value) ? { x: value[0], y: value[1] } : value;
const bounds = value => Array.isArray(value)
  ? { left: value[0], top: value[1], right: value[2], bottom: value[3] } : value;
const validPoint = p => p && Number.isFinite(p.x) && Number.isFinite(p.y);
const bottomCenter = r => ({ x: r.left + (r.right - r.left) / 2, y: r.bottom });
const rectArea = r => (r.right - r.left) * (r.bottom - r.top);
const validSize = s => s && Number.isFinite(s.width) && Number.isFinite(s.height) && s.width > 0 && s.height > 0;
const mapRect = (r, from, to, scale) => ({ left: to.x + (r.left - from.x) * scale,
  right: to.x + (r.right - from.x) * scale, top: to.y + (r.top - from.y) * scale,
  bottom: to.y + (r.bottom - from.y) * scale });

function enclosingRect(rectangles) {
  return rectangles.filter(validRect).reduce((a, b) => a ? { left: Math.min(a.left, b.left), top: Math.min(a.top, b.top),
    right: Math.max(a.right, b.right), bottom: Math.max(a.bottom, b.bottom) } : b, null);
}

// Only called when preparing a new scene. readImages returns normalized alpha bounds in source order.
async function prepareWallpaperHome(scene, readImages) {
  const idle = scene?.states?.idle;
  if (!idle || !validSize(scene.size)) return null;
  const [x, y, width, height] = idle.placement ?? [0, 0, scene.size.width, scene.size.height];
  if (!validPoint({ x, y }) || !validSize({ width, height })) return null;
  const read = async sources => sources.length && readImages ? await readImages(sources) : [];
  // The maker's body box for the rest state comes first. Without it, the frames the
  // wallpaper actually draws at rest, never the anchor picture: an anchor canvas may be
  // the whole scene rather than the placement (滚滚), so its normalized bounds do not map onto it.
  let outline = bounds(idle.bodyBounds);
  if (!validRect(outline)) {
    const authored = [], missing = new Set();
    for (const clip of idle.variants || [idle]) {
      for (const [i, file] of (clip.frames || []).entries()) {
        const frame = bounds(clip.frameBounds?.[i]);
        if (validRect(frame)) authored.push(frame);
        else if (clip.frameBounds?.[i] == null) missing.add(file);
      }
    }
    outline = enclosingRect([...authored, ...(await read([...missing])).map(bounds)]);
  }
  if (!validRect(outline)) return null;
  const home = point(scene.ground?.home);
  const frame = { left: x + outline.left * width, top: y + outline.top * height,
    right: x + outline.right * width, bottom: y + outline.bottom * height };
  // The player's ground placement scales around the authored home even at rest.
  const placed = validPoint(home) && scene.ground.states?.includes("idle")
    ? mapRect(frame, home, home, scaleAt(home.y, scene.ground.calibration)) : frame;
  return validRect(placed) ? { frame: placed, foot: validPoint(home) ? home : bottomCenter(placed) } : null;
}

function wallpaperPose({ direction, home, pose, identity }) {
  if (direction === "return") return home || null;
  if (direction !== "exit" || pose?.painted !== true || !identity ||
      !["roleId", "epoch", "generation", "sceneGeneration"].every(key =>
        identity[key] != null && pose.identity?.[key] === identity[key])) return null;
  const frame = bounds(pose.bounds), foot = point(pose.foot);
  if (validRect(frame)) return { frame, foot: validPoint(foot) ? foot : bottomCenter(frame) };
  return pose.bounds == null && pose.atHome === true ? home || null : null;
}

function createDisplayProjection(display, physical) {
  const { bounds: dip, scaleFactor } = display || {};
  if (!validSize(dip) || !validPoint(dip) || !validSize(physical) || !validPoint(physical) ||
      !Number.isFinite(scaleFactor) || scaleFactor <= 0) return null;
  // Remove floating-point noise at integral Win32 edges while retaining subpixel geometry.
  function toPhysical(value, dipOrigin, physicalOrigin) {
    const pixel = physicalOrigin + (value - dipOrigin) * scaleFactor;
    const whole = Math.round(pixel);
    return Math.abs(pixel - whole) < 1e-7 ? whole : pixel;
  }
  const monitor = { left: physical.x, top: physical.y, right: physical.x + physical.width, bottom: physical.y + physical.height };
  const bottomDip = dip.y + physical.height / scaleFactor;
  const groundLimit = Math.ceil(bottomDip) + 1;
  return {
    pointToPhysical: p => validPoint(p) ? {
      x: toPhysical(p.x, dip.x, physical.x), y: toPhysical(p.y, dip.y, physical.y),
    } : null,
    frameToPhysical: r => validRect(r) ? {
      left: toPhysical(r.left, dip.x, physical.x),
      top: toPhysical(r.top, dip.y, physical.y),
      right: toPhysical(r.right, dip.x, physical.x),
      bottom: toPhysical(r.bottom, dip.y, physical.y),
    } : null,
    // The viewport reports an integer CSS height. Allow one DIP of viewport
    // drift beyond the enclosed physical edge, then use the exact edge for landing.
    normalizeGroundY: y => y > bottomDip && y <= groundLimit ? bottomDip : y,
    monitor,
  };
}

function createWallpaperProjection(size, client) {
  if (!validSize(size) || !validSize(client) || !validPoint(client)) return null;
  const scale = Math.min(client.width / size.width, client.height / size.height);
  const origin = { x: client.x + (client.width - size.width * scale) / 2,
    y: client.y + (client.height - size.height * scale) / 2 };
  return {
    pointToScreen: p => validPoint(p) ? { x: origin.x + p.x * scale, y: origin.y + p.y * scale } : null,
    frameToScreen: r => validRect(r) ? mapRect(r, { x: 0, y: 0 }, origin, scale) : null,
  };
}

// desktopBody uses the stage's current scaled normal outline and its placement anchor, in the same DIP space.
function projectTransition({ direction, home, pose, identity, wallpaper, display, desktopBody, groundY }) {
  const body = wallpaperPose({ direction, home, pose, identity });
  const wallpaperFrame = display?.frameToPhysical(wallpaper?.frameToScreen(body?.frame));
  const originFoot = wallpaper?.pointToScreen(body?.foot) ?? null;
  const appearanceFoot = direction === "exit" ? originFoot : null;
  const landingFoot = appearanceFoot ? { x: appearanceFoot.x, y: display?.normalizeGroundY(groundY) ?? groundY } : originFoot;
  const landingDip = validRect(desktopBody?.frame) && validPoint(desktopBody.foot) && validPoint(landingFoot)
    ? mapRect(desktopBody.frame, desktopBody.foot, landingFoot, 1) : null;
  return { wallpaperFrame, appearanceFoot, landingFoot, landingFrame: display?.frameToPhysical(landingDip) };
}

function evaluateTransitionVisibility({ wallpaperFrame, landingFrame, displayId, snapshot } = {}) {
  const offscreen = { ratio: 0, landingClear: false, route: "edge", wallpaperSmoke: false };
  if (!snapshot?.ok || snapshot.fullscreen || snapshot.fullyOccluded || displayId == null || snapshot.displayId !== displayId ||
      !validRect(snapshot.monitor) || !validRect(wallpaperFrame)) return offscreen;
  const onScreen = intersectRect(wallpaperFrame, snapshot.monitor);
  const ratio = onScreen ? uncoveredArea(onScreen, snapshot.frames) / rectArea(wallpaperFrame) : 0;
  const landingClear = Boolean(validRect(landingFrame) && contains(snapshot.monitor, landingFrame) &&
    snapshot.frames.every(frame => !intersectRect(frame, landingFrame)));
  return { ratio, landingClear, route: ratio >= 0.5 && landingClear ? "jump" : "edge", wallpaperSmoke: ratio > 0 };
}

// Runs once in the wallpaper host's isolated world. Chromium decodes the same PNG/WebP the player uses.
async function decodeAlphaBounds(sources) {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const result = [];
  for (const source of sources) {
    let box = null;
    try {
      if (!source) { result.push(null); continue; }
      const image = new Image(); image.src = source;
      await image.decode();
      const width = canvas.width = image.naturalWidth, height = canvas.height = image.naturalHeight;
      ctx.drawImage(image, 0, 0);
      let left = width, top = height, right = -1, bottom = -1;
      const pixels = ctx.getImageData(0, 0, width, height).data;
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        if (!pixels[(y * width + x) * 4 + 3]) continue;
        left = Math.min(left, x); top = Math.min(top, y);
        right = Math.max(right, x); bottom = y;
      }
      if (right >= left) box = [left / width, top / height, (right + 1) / width, (bottom + 1) / height];
    } catch { /* Missing or undecodable art contributes no outline. */ }
    result.push(box);
  }
  return result;
}

async function readWallpaperImageBounds(webContents, sources) {
  const local = sources.map(source => typeof source === "string" && source.startsWith("file://") ? source : "");
  return webContents.executeJavaScriptInIsolatedWorld(1001, [{ code: `(${decodeAlphaBounds})(${JSON.stringify(local)})` }]);
}

module.exports = { prepareWallpaperHome, wallpaperPose, createDisplayProjection, createWallpaperProjection,
  projectTransition, evaluateTransitionVisibility, readWallpaperImageBounds };
