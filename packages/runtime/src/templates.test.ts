import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { ensureSessionTemplate, routerTsx } from "./templates.js"

const workspaces: string[] = []
afterEach(async () => {
  await Promise.all(workspaces.splice(0).map((workspace) => rm(workspace, { force: true, recursive: true })))
})

it("keeps the default fresh router source byte-identical through legacy compatibility changes", () => {
  // Default output at 0c9d99c; Avibe's generated resource uses these exact bytes.
  expect(createHash("sha256").update(routerTsx()).digest("hex"))
    .toBe("8c52b21c4b71edfc1dcfefaa8c02d61c3f67ad741719dce6d9dbe78e5240c489")
})

async function workspaceWithStyles(styles: string): Promise<string> {
  const workspace = await mkdtemp(join(tmpdir(), "show-theme-imports-"))
  workspaces.push(workspace)
  await mkdir(join(workspace, "src"), { recursive: true })
  await writeFile(join(workspace, "src", "App.tsx"), "export default function App() { return null }\n")
  await writeFile(join(workspace, "src", "styles.css"), styles)
  return workspace
}

describe("theme import ordering", () => {
  it("leaves the author's blank lines after valid imports alone on cold start", async () => {
    const styles = '@import "tailwindcss";\n@import "@avibe/show-ui/theme.css";\n\nbody {}\n'
    const workspace = await workspaceWithStyles(styles)
    await ensureSessionTemplate(workspace)
    expect(await readFile(join(workspace, "src", "styles.css"), "utf8")).toBe(styles)
  })

  it.each([
    ["both imports", `@import "./brand.css";\n@import "@avibe/show-ui/theme.css";\n@import "tailwindcss";\n`],
    ["only Tailwind", `@import "./brand.css";\n@import "tailwindcss";\n`],
    ["only the theme", `@import "./brand.css";\n@import "@avibe/show-ui/theme.css";\n`],
    ["neither import", `@import "./brand.css";\n`]
  ])("normalizes %s into one canonical prefix", async (_label, imports) => {
    const workspace = await workspaceWithStyles(`${imports}.page { color: var(--foreground); }\n`)

    await ensureSessionTemplate(workspace)
    const path = join(workspace, "src", "styles.css")
    const migrated = await readFile(path, "utf8")
    expect(migrated.startsWith('@import "tailwindcss";\n@import "@avibe/show-ui/theme.css";\n')).toBe(true)
    expect(migrated.indexOf('@import "@avibe/show-ui/theme.css";')).toBeLessThan(migrated.indexOf('@import "./brand.css";'))
    expect(migrated.match(/@import "tailwindcss";/g)).toHaveLength(1)
    expect(migrated.match(/@import "@avibe\/show-ui\/theme\.css";/g)).toHaveLength(1)

    await ensureSessionTemplate(workspace)
    expect(await readFile(path, "utf8")).toBe(migrated)
  })

  it("does not treat import-shaped comments or strings as real imports", async () => {
    const workspace = await workspaceWithStyles(`/* @import "@avibe/show-ui/theme.css"; */
.label { content: '@import "tailwindcss";'; }
`)

    await ensureSessionTemplate(workspace)
    const migrated = await readFile(join(workspace, "src", "styles.css"), "utf8")
    expect(migrated.indexOf("/* @import")).toBeLessThan(migrated.indexOf('@import "tailwindcss";'))
    expect(migrated).toContain('@import "tailwindcss";\n@import "@avibe/show-ui/theme.css";')
    expect(migrated).toContain(`content: '@import "tailwindcss";'`)
  })

  it("preserves leading layer order and replaces qualified duplicates with managed imports", async () => {
    const workspace = await workspaceWithStyles(`@charset "utf-8";
/* layer contract */
@layer theme, overrides;
@import "tailwindcss" print;
@import "./brand.css";
@import "@avibe/show-ui/theme.css" screen;
@import "tailwindcss";
@import "@avibe/show-ui/theme.css";
`)

    await ensureSessionTemplate(workspace)
    const path = join(workspace, "src", "styles.css")
    const migrated = await readFile(path, "utf8")
    expect(migrated.startsWith(`@charset "utf-8";
/* layer contract */
@layer theme, overrides;
@import "tailwindcss";
@import "@avibe/show-ui/theme.css";
@import "./brand.css";`)).toBe(true)
    expect(migrated.match(/@import "tailwindcss"/g)).toHaveLength(1)
    expect(migrated.match(/@import "@avibe\/show-ui\/theme\.css"/g)).toHaveLength(1)

    await ensureSessionTemplate(workspace)
    expect(await readFile(path, "utf8")).toBe(migrated)
  })

  it("does not promote layer statements that followed managed imports", async () => {
    const workspace = await workspaceWithStyles(`@import "tailwindcss";
@layer overrides, theme;
@import "@avibe/show-ui/theme.css";
@import "./brand.css";
`)

    await ensureSessionTemplate(workspace)
    const migrated = await readFile(join(workspace, "src", "styles.css"), "utf8")
    const tailwind = migrated.indexOf('@import "tailwindcss";')
    const theme = migrated.indexOf('@import "@avibe/show-ui/theme.css";')
    const layer = migrated.indexOf("@layer overrides, theme;")
    const brand = migrated.indexOf('@import "./brand.css";')
    expect(tailwind).toBe(0)
    expect(theme).toBeGreaterThan(tailwind)
    expect(layer).toBeGreaterThan(theme)
    expect(brand).toBeGreaterThan(layer)
  })

  it("recognizes comments around managed import specifiers", async () => {
    const workspace = await workspaceWithStyles(`@import /* managed */ "@avibe/show-ui/theme.css";
@import "./brand.css";
@import "tailwindcss"/* managed */;
`)

    await ensureSessionTemplate(workspace)
    const migrated = await readFile(join(workspace, "src", "styles.css"), "utf8")
    expect(migrated.startsWith('@import "tailwindcss";\n@import "@avibe/show-ui/theme.css";\n@import "./brand.css";')).toBe(true)
    expect(migrated.match(/@import "tailwindcss"/g)).toHaveLength(1)
    expect(migrated.match(/@import "@avibe\/show-ui\/theme\.css"/g)).toHaveLength(1)
  })
})
