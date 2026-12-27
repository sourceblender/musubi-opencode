// skills.js — register the plugin's bundled skill with OpenCode.
// Transforms are synchronous, so the SKILL.md is read before registration.
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { Skill } from "@opencode/plugin"

const SKILL_ID = "musubi"

function parseSkill(raw) {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/)
  if (!match) throw new Error("skill_frontmatter_missing")
  const fields = {}
  for (const line of match[1].split(/\r?\n/)) {
    const cut = line.indexOf(":")
    if (cut < 1) continue
    fields[line.slice(0, cut).trim()] = line.slice(cut + 1).trim()
  }
  const content = match[2].trim()
  if (!fields.name || !fields.description || !content) throw new Error("skill_incomplete")
  return { name: fields.name, description: fields.description, content }
}

export function skillPath() {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "skills", SKILL_ID, "SKILL.md")
}

export function skillInfo() {
  const path = skillPath()
  const parsed = parseSkill(readFileSync(path, "utf8"))
  return {
    id: Skill.ID.make(SKILL_ID),
    name: Skill.Name.make(parsed.name),
    description: parsed.description,
    path,
    content: parsed.content,
  }
}

export async function registerPluginSkill(ctx) {
  if (!ctx.skill?.transform) return null
  const skill = skillInfo()
  return ctx.skill.transform((editor) => {
    editor.add(skill)
  })
}
