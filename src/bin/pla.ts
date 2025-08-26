#!/usr/bin/env node
import { startWsControl } from "../wsControl";

const args = process.argv.slice(2);
const get = (flag: string, def = "") => {
  const i = args.indexOf(flag);
  return i !== -1 && args[i + 1] ? args[i + 1] : def;
};

const backendWsUrl = get("--backend-ws", ""); // ws://<host>:8080/ws/agent
const agentId = get(
  "--agent-id",
  "agent-" + Math.random().toString(36).slice(2, 8)
);

console.log("Starting test-studio-local-agent", { backendWsUrl, agentId });
startWsControl({ backendWsUrl, agentId });
