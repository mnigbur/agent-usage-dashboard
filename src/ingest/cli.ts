import { runImport } from "./index.ts";

const started = performance.now();
const result = await runImport();
const seconds = ((performance.now() - started) / 1000).toFixed(1);
if (result.skipped) console.log("Another import is running; skipped.");
else console.log(`Imported ${result.filesChanged} changed of ${result.filesSeen} files in ${seconds}s.`);
