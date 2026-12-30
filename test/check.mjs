// Use Pi's actual peer declarations without installing another Pi runtime into the extension.
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const ts = createRequire(new URL("./.tools/package.json", import.meta.url))("typescript");
const install = join(homedir(), ".pi", "agent", "install");
const modules = process.argv[2] ? resolve(process.argv[2])
  : join(install, "releases", readFileSync(join(install, "current-version"), "utf8").trim(), "node_modules");
const files = ["index.ts", ...["src", "test"].flatMap(dir => readdirSync(dir).filter(file => file.endsWith(".ts")).map(file => join(dir, file)))];
const program = ts.createProgram(files, {
  noEmit: true, strict: true, noUncheckedIndexedAccess: true, skipLibCheck: true,
  allowImportingTsExtensions: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler, types: ["node"], typeRoots: [join(modules, "@types")],
  paths: Object.fromEntries(["@earendil-works/pi-coding-agent", "@earendil-works/pi-tui", "typebox"].map(name => [name, [join(modules, name)]])),
});
const errors = ts.getPreEmitDiagnostics(program);
if (errors.length) {
  console.error(ts.formatDiagnostics(errors, { getCanonicalFileName: s => s, getCurrentDirectory: process.cwd, getNewLine: () => "\n" }));
  process.exitCode = 1;
} else console.log(`Checked ${files.length} TypeScript files with TypeScript ${ts.version}.`);
