(function (root) {
  const questions = Object.freeze([
    "tarot.question.suggestion_1", "tarot.question.suggestion_2",
    "tarot.question.suggestion_3", "tarot.question.suggestion_4",
    "tarot.question.suggestion_5", "tarot.question.suggestion_6",
    "tarot.question.suggestion_7", "tarot.question.suggestion_8",
    "tarot.question.suggestion_9", "tarot.question.suggestion_10",
    "tarot.question.suggestion_11", "tarot.question.suggestion_12",
    "tarot.question.suggestion_13", "tarot.question.suggestion_14",
    "tarot.question.suggestion_15", "tarot.question.suggestion_16",
    "tarot.question.suggestion_17", "tarot.question.suggestion_18",
    "tarot.question.suggestion_19", "tarot.question.suggestion_20",
  ]);
  function sample(random = Math.random) {
    const pool = [...questions];
    for (let i = pool.length - 1; i > 0; i--) {
      const value = random();
      if (!(value >= 0 && value < 1)) throw new Error("推荐问题随机源无效"); // i18n-keep: 随机源的内部参数诊断
      const j = Math.floor(value * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    return pool.slice(0, 4);
  }
  if (typeof module !== "undefined" && module.exports) module.exports = { questions, sample };
  else root.TarotQuestions = { questions, sample };
})(globalThis);
