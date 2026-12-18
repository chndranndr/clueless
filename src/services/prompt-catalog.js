const fs = require('node:fs');
const path = require('node:path');

const BUILT_IN_SKILLS = Object.freeze(['general', 'code-review', 'dsa', 'coding-test', 'system-design', 'explain']);
const LANGUAGE_SKILLS = new Set(['code-review', 'dsa', 'coding-test', 'system-design']);

function validateSkillId(skillId) {
  if (typeof skillId !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skillId)) {
    throw new Error(`Invalid skill id: ${skillId}`);
  }
  return skillId;
}

class PromptCatalog {
  constructor(options = {}) {
    this.promptDir = path.resolve(options.promptDir || path.join(__dirname, '..', '..', 'prompts'));
    this.skills = options.skills || BUILT_IN_SKILLS;
    if (!fs.existsSync(this.promptDir) || !fs.statSync(this.promptDir).isDirectory()) {
      throw new Error(`Prompt directory is unavailable: ${this.promptDir}`);
    }
  }

  getSkillPrompt(skillId = 'general', language = 'auto') {
    validateSkillId(skillId);
    if (!this.skills.includes(skillId)) throw new Error(`Unknown skill: ${skillId}`);
    const filePath = path.join(this.promptDir, `${skillId}.md`);
    if (!fs.existsSync(filePath)) throw new Error(`Prompt file is missing: ${filePath}`);
    const prompt = fs.readFileSync(filePath, 'utf8').trim();
    if (!prompt) throw new Error(`Prompt file is empty: ${filePath}`);
    if (!LANGUAGE_SKILLS.has(skillId) || !language || language === 'auto') return prompt;
    if (typeof language !== 'string' || !/^[a-z0-9+#.-]+$/i.test(language)) {
      throw new Error(`Invalid programming language: ${language}`);
    }
    return `${prompt}\n\nLanguage constraint: use ${language} for code examples and recommendations.`;
  }

  listSkills() {
    return [...this.skills];
  }
}

module.exports = {
  BUILT_IN_SKILLS,
  LANGUAGE_SKILLS,
  PromptCatalog,
  validateSkillId
};
