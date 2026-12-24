export type InstallRequest = "skill" | "liteapp";

export function explicitSkillInstallLink(text: string): string | undefined {
  const lines = text.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.length < 1 || lines.length > 2) return undefined;
  const value = lines.join(" ");
  const match = value.match(/^(?:(?:请|麻烦|帮我|请帮我|麻烦帮我)\s*)?(?:安装(?:这一个|这个|此|新的|一个)?\s*(?:技能|skill)|(?:please\s+)?(?:help(?: me)?\s+)?install\s+(?:this(?:\s+one)?\s+)?(?:a\s+)?skill)(?:\s*[:：]\s*|\s+|(?=(?:https?|ftp|file):\/\/))((?:https?|ftp|file):\/\/\S+)\s*[。.!！]?$/i);
  if (!match) return undefined;
  return match[1].replace(/[。.!！,，;；]+$/, "");
}

// Only short, complete commands open a local installer. Quoted, negated,
// explanatory, and ordinary task text continues through the normal composer.
export function installRequest(text: string): InstallRequest | undefined {
  if (/[\r\n]/.test(text)) return undefined;
  const value = text.trim().replace(/\s+/g, " ").replace(/[.。!！]+$/, "").trim();
  const englishPrefix = "(?:(?:please|kindly)\\s+)?(?:(?:help(?: me)?|(?:could|can|would) you(?:\\s+please)?)\\s+)?";
  const chinesePrefix = "(?:(?:请|麻烦|帮我|请帮我|麻烦帮我)\\s*)?";
  if (new RegExp(`^${englishPrefix}install\\s+(?:(?:a\\s+)?new\\s+)?(?:this\\s+(?:one\\s+)?|a\\s+)?skills?$`, "i").test(value)
    || new RegExp(`^${chinesePrefix}安装(?:这一个|这个|一个|新的)?\\s*(?:技能|skills?)$`, "i").test(value)) return "skill";
  if (new RegExp(`^${englishPrefix}install\\s+(?:(?:a\\s+)?new\\s+)?(?:lite\\s*apps?|light\\s+apps?)$`, "i").test(value)
    || new RegExp(`^${chinesePrefix}安装(?:一个|新的)?\\s*(?:轻应用|Lite\\s*Apps?|light\\s+apps?)$`, "i").test(value)) return "liteapp";
  return undefined;
}
