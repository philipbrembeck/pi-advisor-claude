import { readFileSync, writeFileSync } from "node:fs";

const version = process.argv[2];
if (!version || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  throw new Error("Expected a semantic release version as the first argument");
}

const jsonFiles = ["package.json", ".claude-plugin/plugin.json"];
const updates = jsonFiles.map((path) => {
  const contents = readFileSync(path, "utf8");
  const matches = [...contents.matchAll(/^  "version": "[^"]+",?$/gm)];
  if (matches.length !== 1) throw new Error(`Expected one top-level version in ${path}`);
  return [path, contents.replace(matches[0][0], matches[0][0].replace(/"version": "[^"]+"/, `"version": "${version}"`))];
});

const serverPath = "server/index.ts";
const server = readFileSync(serverPath, "utf8");
const matches = [...server.matchAll(/^const SERVER_VERSION = "[^"]+";$/gm)];
if (matches.length !== 1) throw new Error("Expected one SERVER_VERSION in server/index.ts");
updates.push([serverPath, server.replace(matches[0][0], `const SERVER_VERSION = "${version}";`)]);

for (const [path, contents] of updates) writeFileSync(path, contents);
