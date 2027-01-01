function devHookArguments(argv = process.argv, env = process.env) {
  const fromEnv = Boolean(env && env.PET_DEV_HOOKS === "1");
  const fromArg = Array.isArray(argv) && argv.includes("--pet-dev-hooks");
  return fromEnv || fromArg ? ["--pet-dev-hooks"] : [];
}

module.exports = { devHookArguments };
