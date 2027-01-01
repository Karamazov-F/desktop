(function (root, factory) {
  const colors = factory();
  if (typeof module === "object" && module.exports) module.exports = colors;
  else root.PetFoodRarity = colors;
})(globalThis, function () {
  const palette = new Map([
    ["common", { main: "#cdb593", light: "#fff3da", dockBorder: "#e6d7c1" }],
    ["green", { main: "#87a477", light: "#dfeed2" }],
    ["blue", { main: "#7e9fbf", light: "#dcebf7" }],
    ["purple", { main: "#ac8eb7", light: "#efe2f4" }],
    ["orange", { main: "#d49a55", light: "#ffe4b0" }],
  ]);
  for (const colors of palette.values()) Object.freeze(colors);
  const colors = rarity => palette.get(rarity) || palette.get("common");
  return {
    colors,
    dockBorder(rarity) {
      const { main, dockBorder } = colors(rarity);
      return dockBorder ?? main;
    },
  };
});
