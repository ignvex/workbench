import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const bundle = await build({
  configFile: false,
  root: fileURLToPath(new URL("../", import.meta.url)),
  logLevel: "silent",
  build: { ssr: "src/tools/tools-ops.ts", write: false, minify: false },
});
const source = bundle.output.find((chunk) => chunk.isEntry)?.code;
assert.ok(source, "ops bundle entry missing");
const ops = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);

const {
  chmodFromSymbolic,
  chmodToSymbolic,
  convertEnv,
  cronToQuartz,
  dockerRunToCompose,
  envFromJson,
  envFromYaml,
  explainCron,
  filterLogs,
  formatEnv,
  nextCronRuns,
  parseCron,
  parseEnv,
  quartzToCron,
} = ops;

// Cron：5 字段、列表/范围/步长、传统 DOM/DOW OR 语义及未来预览。
const cron = parseCron("*/15 9-17 * * 1-5");
assert.equal(cron.source, "*/15 9-17 * * 1-5");
assert.ok(cron.values[0].has(0));
assert.ok(cron.values[0].has(45));
assert.ok(cron.values[1].has(9));
assert.ok(cron.values[4].has(1));
assert.ok(cron.values[4].has(5));
assert.match(explainCron("0 12 1 * 1"), /OR/u);
assert.throws(() => parseCron("* * * *"), /5 个字段/u);
assert.throws(() => parseCron("60 * * * *"), /范围/u);
assert.throws(() => parseCron("*/0 * * * *"), /步长/u);
assert.throws(() => parseCron("* * 20-10 * *"), /倒序/u);
assert.deepEqual(
  nextCronRuns("*/15 * * * *", new Date(2026, 0, 1, 0, 7, 42), 3).map((date) => [date.getHours(), date.getMinutes()]),
  [[0, 15], [0, 30], [0, 45]],
);
const orRuns = nextCronRuns("0 0 13 * 5", new Date(2026, 1, 12, 23, 59), 2);
assert.equal(orRuns[0].getDate(), 13); // 13 日命中，即使星期不匹配也应命中。

// Quartz：只转换可证明等价的有限 6 字段子集。
assert.equal(quartzToCron("0 */10 8-18 ? * 2-6"), "*/10 8-18 * * 1-5");
assert.equal(quartzToCron("0 0 9 15 * ?"), "0 9 15 * *");
assert.throws(() => quartzToCron("30 0 9 ? * 2"), /秒字段为 0/u);
assert.throws(() => quartzToCron("0 0 9 * * *"), /恰有一个使用 \?/u);
assert.throws(() => quartzToCron("0 0 9 15 * 2"), /恰有一个使用 \?/u);
assert.throws(() => quartzToCron("0 0 9 L * ?"), /无法等价/u);
assert.throws(() => quartzToCron("0 0 9 ? * MON"), /仅支持数字/u);
assert.equal(cronToQuartz("0 9 15 * *"), "0 0 9 15 * ?");
assert.equal(cronToQuartz("0 9 * * 1"), "0 0 9 ? * 2");
assert.throws(() => cronToQuartz("0 9 15 * 1"), /无法等价/u);
assert.throws(() => cronToQuartz("0 9 * * 1-5"), /仅支持单个数字星期/u);

// chmod：限制到普通 9 位 rwx / 3 位八进制，不假装支持 setuid/sticky 等扩展位。
assert.equal(chmodFromSymbolic("rwxr-xr--"), "754");
assert.equal(chmodFromSymbolic("---------"), "000");
assert.equal(chmodToSymbolic("754"), "rwxr-xr--");
assert.equal(chmodToSymbolic("0644"), "rw-r--r--");
assert.throws(() => chmodFromSymbolic("rwsr-xr-x"), /9 位/u);
assert.throws(() => chmodToSymbolic("1755"), /3 位/u);

// docker run：只翻译明确支持的参数；未知旗标必须保留并告警。
const docker = dockerRunToCompose(
  "docker run -d --name web -p 8080:80 -v ./data:/data -e MODE=prod --restart unless-stopped -it nginx:1.27 sh -c 'echo ok'",
);
assert.match(docker.yaml, /image: "nginx:1\.27"/u);
assert.match(docker.yaml, /container_name: "web"/u);
assert.match(docker.yaml, /restart: "unless-stopped"/u);
assert.match(docker.yaml, /- "8080:80"/u);
assert.match(docker.yaml, /- "\.\/data:\/data"/u);
assert.match(docker.yaml, /- "MODE=prod"/u);
assert.match(docker.yaml, /stdin_open: true/u);
assert.match(docker.yaml, /tty: true/u);
assert.match(docker.yaml, /- "sh"/u);
assert.match(docker.yaml, /- "-c"/u);
assert.match(docker.yaml, /- "echo ok"/u);
assert.match(docker.yaml, /x-docker-run-runtime-flags/u);
assert.ok(docker.warnings.some((warning) => warning.includes("detach")));
const unknown = dockerRunToCompose("docker run --mystery alpine");
assert.deepEqual(unknown.preservedUnknown, ["--mystery"]);
assert.match(unknown.yaml, /x-docker-run-unknown-options/u);
assert.ok(unknown.warnings.some((warning) => warning.includes("--mystery")));
assert.throws(() => dockerRunToCompose("podman run alpine"), /docker run/u);
assert.throws(() => dockerRunToCompose("docker run --name"), /缺少参数值/u);

// .env：支持 export、单双引号、常见双引号转义和多行引号；不执行变量展开。
const env = parseEnv([
  "# comment",
  "export A=plain",
  "B='hello world'",
  "C=\"line1\\nline2\"",
  "D=\"literal $A\"",
  "E=unquoted # tail",
  "F='multi",
  "line'",
].join("\n"));
assert.deepEqual({ ...env }, {
  A: "plain",
  B: "hello world",
  C: "line1\nline2",
  D: "literal $A",
  E: "unquoted",
  F: "multi\nline",
});
assert.throws(() => parseEnv("1BAD=x"), /无效环境变量名/u);
assert.throws(() => parseEnv("BROKEN"), /KEY=VALUE/u);
assert.deepEqual({ ...envFromJson('{"A":1,"B":true,"C":null,"D":"x"}') }, { A: "1", B: "true", C: "", D: "x" });
assert.throws(() => envFromJson('{"A":{}}'), /必须是字符串/u);
assert.deepEqual({ ...envFromYaml("A: hello\nB: 'it''s ok'\nC: \"x\\ny\"\nD: null") }, {
  A: "hello", B: "it's ok", C: "x\ny", D: "",
});
assert.throws(() => envFromYaml("A:\n  child: value"), /无效环境变量名|扁平/u);
assert.match(formatEnv({ A: "hello world", B: "x'y" }, "export"), /export A='hello world'/u);
assert.match(formatEnv({ A: "hello world" }, "env"), /^A="hello world"$/u);
assert.equal(convertEnv("A=1\nB=two", "env", "json"), '{\n  "A": "1",\n  "B": "two"\n}');
assert.equal(convertEnv('{"A":"x"}', "json", "yaml"), 'A: "x"');

// 日志过滤：级别识别、文本查询、大小写及正则。
const logs = [
  "2026-01-01 INFO boot ok",
  "2026-01-01 WARN retry timeout",
  '{"level":"error","msg":"timeout hard"}',
  "DEBUG cache hit",
  "plain line",
].join("\n");
assert.equal(filterLogs(logs, { levels: ["warn", "error"] }), [
  "2026-01-01 WARN retry timeout",
  '{"level":"error","msg":"timeout hard"}',
].join("\n"));
assert.equal(filterLogs(logs, { query: "TIMEOUT" }), [
  "2026-01-01 WARN retry timeout",
  '{"level":"error","msg":"timeout hard"}',
].join("\n"));
assert.equal(filterLogs(logs, { levels: ["error"], query: "timeout hard", regex: true }), '{"level":"error","msg":"timeout hard"}');
assert.equal(filterLogs("Info x\ninfo x", { query: "Info", caseSensitive: true }), "Info x");
assert.throws(() => filterLogs(logs, { query: "[", regex: true }), /regular expression|Invalid/u);
assert.throws(() => filterLogs(logs, { query: "x".repeat(257) }), /256/u);

console.log("Ops 工作区通过：cron/Quartz、chmod、docker run、env 转换与日志过滤。支持范围均以测试覆盖的有限子集为准。");
