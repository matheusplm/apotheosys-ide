'use strict';

function agyArgs({ mode, access, body, timeout, model, effort, addDirs, settingsFile, cwd, conversation, sandboxCommands = true }) {
  // ALLOWED_MODES só deixa chegar "auto" com acesso total; a checagem dupla é defesa
  const skip = mode === "auto" && access === "full";
  const args = ["-p", body, "--output-format", "json"];
  if (conversation) args.push("--conversation", conversation);
  if (skip) args.push("--dangerously-skip-permissions");
  else {
    args.push("--mode", mode === "auto" ? "plan" : mode);
    // terminal só dentro do sandbox do agy (sem gravar e sem rede)
    if (sandboxCommands) args.push("--sandbox");
  }
  if (settingsFile) args.push("--settings", settingsFile);
  args.push("--print-timeout", `${timeout}s`);
  const dirs = [...(mode === "accept-edits" && cwd ? [cwd] : []), ...(addDirs || [])];
  [...new Set(dirs)].forEach((d) => args.push("--add-dir", d));
  if (model) args.push("--model", model);
  if (effort) args.push("--effort", effort);
  return args;
}

module.exports = { agyArgs };
