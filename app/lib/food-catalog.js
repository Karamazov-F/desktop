"use strict";

function food(id, rarity, nameKey, descriptionKey, acquisition = "drop") {
  return Object.freeze({ id, rarity, acquisition, nameKey, descriptionKey, icon: "food/" + id + ".png" });
}

const foods = Object.freeze([
  food("fish_rice_ball", "common", "food.fish_rice_ball.name", "food.fish_rice_ball.description", "unlimited"),
  food("paw_cookie", "green", "food.paw_cookie.name", "food.paw_cookie.description"),
  food("strawberry_gummy", "green", "food.strawberry_gummy.name", "food.strawberry_gummy.description"),
  food("cream_puff", "green", "food.cream_puff.name", "food.cream_puff.description"),
  food("star_jelly", "blue", "food.star_jelly.name", "food.star_jelly.description"),
  food("cloud_cotton_candy", "blue", "food.cloud_cotton_candy.name", "food.cloud_cotton_candy.description"),
  food("rainbow_ice_pop", "blue", "food.rainbow_ice_pop.name", "food.rainbow_ice_pop.description"),
  food("wobble_pudding", "purple", "food.wobble_pudding.name", "food.wobble_pudding.description"),
  food("fizzy_soda", "purple", "food.fizzy_soda.name", "food.fizzy_soda.description"),
  food("birthday_cake", "orange", "food.birthday_cake.name", "food.birthday_cake.description", "gift"),
  food("castle_sundae", "orange", "food.castle_sundae.name", "food.castle_sundae.description"),
  food("gem_candy_box", "orange", "food.gem_candy_box.name", "food.gem_candy_box.description"),
]);
const dropRules = Object.freeze({
  firstAfterMs: 5 * 60_000,
  nextAfterMs: 20 * 60_000,
  dailyLimit: 8,
  pityAfterMisses: 10,
  rarityWeights: Object.freeze({ green: 60, blue: 28, purple: 10, orange: 2 }),
  birthdayGift: "birthday_cake",
});

const byId = new Map(foods.map(item => [item.id, item]));
const rarities = Object.entries(dropRules.rarityWeights);
const totalWeight = rarities.reduce((total, [, weight]) => total + weight, 0);
const dropPools = Object.fromEntries(rarities.map(([rarity]) => [
  rarity, foods.filter(item => item.rarity === rarity && item.acquisition === "drop"),
]));

function getFood(id) { return byId.get(id); }

function drawFood(misses, random = Math.random) {
  let rarity = "purple";
  if (misses < dropRules.pityAfterMisses) {
    let draw = random() * totalWeight;
    rarity = rarities.find(([, weight]) => (draw -= weight) < 0)[0];
  }
  const pool = dropPools[rarity];
  return pool[Math.floor(random() * pool.length)];
}

module.exports = { foods, getFood, drawFood, dropRules };
