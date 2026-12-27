import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";
import { createStarlightTypeDocPlugin } from "starlight-typedoc";

// Each published package gets its own plugin + sidebar-group pair —
// starlightTypeDoc's default export shares one singleton placeholder, so
// reusing it across packages would collide their reflection sets.
const apiPackages = [
  { label: "@usevantage/core", dir: "core", output: "api/core" },
  // `entries` lists extra subpath entry points (e.g. `@usevantage/tracker/items`) documented alongside `index`.
  { label: "@usevantage/tracker", dir: "tracker", output: "api/tracker", entries: ["index", "visibility", "items", "vitals", "context"] },
  { label: "@usevantage/adapter-memory", dir: "adapter-memory", output: "api/adapter-memory" },
  { label: "@usevantage/adapter-redis", dir: "adapter-redis", output: "api/adapter-redis" },
  { label: "@usevantage/adapter-postgres", dir: "adapter-postgres", output: "api/adapter-postgres" },
  { label: "@usevantage/adapter-bullmq", dir: "adapter-bullmq", output: "api/adapter-bullmq" },
];

const apiDocs = apiPackages.map(({ label, dir, output, entries = ["index"] }) => {
  const [plugin, sidebarGroup] = createStarlightTypeDocPlugin();
  return {
    sidebarGroup,
    plugin: plugin({
      entryPoints: entries.map((entry) => `../../packages/${dir}/src/${entry}.ts`),
      // A dedicated docs tsconfig (src only, no test/) — TypeDoc type-checks
      // the whole program a tsconfig resolves, not just entryPoints, so
      // pointing it at the package's real tsconfig.json (include: src+test)
      // fails the docs build on any test-file type issue that has nothing
      // to do with the public API being documented.
      tsconfig: `../../packages/${dir}/tsconfig.docs.json`,
      output,
      sidebar: { label },
    }),
  };
});

export default defineConfig({
  site: "https://vantage.adityasawant.dev",
  integrations: [
    starlight({
      title: "Vantage",
      head: [
        { tag: "meta", attrs: { property: "og:image", content: "https://vantage.adityasawant.dev/og.png" } },
        { tag: "meta", attrs: { property: "og:image:width", content: "1200" } },
        { tag: "meta", attrs: { property: "og:image:height", content: "630" } },
        { tag: "meta", attrs: { property: "og:image:alt", content: "Vantage" } },
      ],
      components: { Head: "./src/components/Head.astro" },
      sidebar: [{ label: "Guides", autogenerate: { directory: "guides" } }, ...apiDocs.map((d) => d.sidebarGroup)],
      // Generates API docs from TSDoc comments at build/dev time — no
      // hand-written markdown to drift from the code. Add a package to
      // apiPackages above when it ships docs.
      plugins: apiDocs.map((d) => d.plugin),
    }),
  ],
});
