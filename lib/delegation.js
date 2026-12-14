'use strict';

const { PROVIDERS, restricted } = require('./model-policy');

function bridgeProviders(lead, helpers, policy) {
  const bridges = PROVIDERS.filter(id => helpers[id] && (id !== lead || restricted(policy, id)));
  if (!bridges.length && PROVIDERS.includes(lead) && helpers[lead]) return [lead];
  return bridges;
}

function bridgeCall(lead, provider, tool = `ask_${provider}`) {
  if (lead === 'gemini') return `\`call_mcp_tool\` com \`ServerName\` = "${provider}", \`ToolName\` = "${tool}" e os parâmetros em \`Arguments\``;
  return `\`mcp__${provider}__${tool}\``;
}

module.exports = { bridgeProviders, bridgeCall };
