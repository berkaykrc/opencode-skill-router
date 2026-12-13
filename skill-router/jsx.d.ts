// Local typecheck stub for OpenTUI Solid JSX.
//
// The real JSX namespace comes from @opentui/solid inside the OpenCode
// TUI host. That package is not installed in this repo (the plugin runs
// in the host; devDependencies only cover @opencode/plugin). This stub
// lets `npm run typecheck` check tui.tsx locally. The host bundles only
// index.ts and tui.tsx by name, so this declaration file is inert there.
declare namespace JSX {
  interface IntrinsicElements {
    text: { children?: unknown }
  }
  type Element = unknown
}
