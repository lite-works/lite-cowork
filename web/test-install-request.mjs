import assert from "node:assert/strict";
import { explicitSkillInstallLink, installRequest } from "./src/installRequest.ts";

for (const value of ["安装技能", "请安装技能", "请帮我安装技能", "帮我安装技能", "麻烦帮我安装技能", "安装新的 skill", "please install skill", "Install a new skill", "Please help me install a new skill", "could you install skills", "请安装技能。", "帮我安装技能.", "帮我安装这一个技能", "帮我安装这个技能", "安装这一个 skill", "please install this one skill"]) {
  assert.equal(installRequest(value), "skill", value);
}
for (const value of ["安装轻应用", "安装 LiteApp", "帮我安装 LiteApp。", "安装新的 light app", "please install liteapp", "Install a new light app!", "Could you please install a new LiteApp.", "请帮我安装新的 light app。", "帮我安装 light app"]) {
  assert.equal(installRequest(value), "liteapp", value);
}
for (const value of [
  "请不要安装技能", "我想了解安装技能", "‘安装技能’", "他说安装技能",
  "安装技能后运行它", "可以安装 LiteApp 吗", "不要安装轻应用",
  "安装技能 C:\\temp\\folder", "请安装技能\n并运行它", "“安装技能”", "他说安装技能",
  "please install skill?", "帮我安装技能到 D:\\skills", "安装 skill 并打开它",
]) {
  assert.equal(installRequest(value), undefined, value);
}
process.stdout.write("install request routing: pass\n");

for (const [value, expected] of [
  ["帮我安装这个技能 https://github.com/owner/repo/tree/main/skill", "https://github.com/owner/repo/tree/main/skill"],
  ["帮我安装这一个技能 https://github.com/owner/repo/tree/main/skill", "https://github.com/owner/repo/tree/main/skill"],
  ["帮我安装这个skill:https://github.com/owner/repo/tree/main/skill", "https://github.com/owner/repo/tree/main/skill"],
  ["帮我安装这一个技能https://github.com/owner/repo/tree/main/skill", "https://github.com/owner/repo/tree/main/skill"],
  ["Please help me install this one skill https://github.com/owner/repo/tree/main/skill", "https://github.com/owner/repo/tree/main/skill"],
  ["帮我安装这一个技能\nhttps://github.com/owner/repo/tree/main/skill", "https://github.com/owner/repo/tree/main/skill"],
  ["帮我安装这个技能：https://github.com/owner/repo/blob/main/skill/SKILL.md。", "https://github.com/owner/repo/blob/main/skill/SKILL.md"],
  ["安装技能:https://github.com/owner/repo/tree/main/skill", "https://github.com/owner/repo/tree/main/skill"],
  ["安装 skill https://github.com/owner/repo/tree/main/skill.", "https://github.com/owner/repo/tree/main/skill"],
  ["Please help me install this skill: https://github.com/owner/repo/tree/main/skill!", "https://github.com/owner/repo/tree/main/skill"],
  ["请安装技能\nhttps://github.com/owner/repo/tree/main/skill", "https://github.com/owner/repo/tree/main/skill"],
  ["帮我安装这个技能 https://example.com/private", "https://example.com/private"],
]) assert.equal(explicitSkillInstallLink(value), expected, value);
for (const value of [
  "https://github.com/owner/repo/tree/main/skill",
  "请不要安装这个技能 https://github.com/owner/repo/tree/main/skill",
  "引用：‘帮我安装这个技能 https://github.com/owner/repo/tree/main/skill’",
  "帮我安装这个技能 https://github.com/owner/repo/tree/main/skill\n顺便运行它",
  "帮我安装这个技能 https://github.com/owner/repo/tree/main/skill https://github.com/other/repo",
  "安装技能 教程",
  "帮我安装这一个技能教程",
  "请帮我安装这个技能\n并运行它",
]) assert.equal(explicitSkillInstallLink(value), undefined, value);
process.stdout.write("explicit Skill link routing: pass\n");
