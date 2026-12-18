import { addons, types, useGlobals, type API } from "storybook/manager-api"
import { createElement, useSyncExternalStore, type ChangeEvent } from "react"
import { createThemeSelector } from "@bezel-labs/loupe"
import { CONTEXTS } from "@radium/ui/styles/contexts"
import { themes, type ThemeVars } from "storybook/theming"
import { createLivePreviewRelay, DEFAULT_PARENT_ORIGINS, isOriginAllowed } from "@bezel-labs/crystal"

/**
 * Lets a parent app that embeds this Storybook in an iframe control the
 * manager chrome (left nav, top toolbar, addons panel) and its theme two ways:
 *
 *  1. URL query params on load, e.g.
 *     `?nav=false&toolbar=false&panel=false&navSize=0&theme=dark`
 *  2. Live `postMessage` (no reload), e.g.
 *     iframe.contentWindow.postMessage(
 *       { type: "radium:storybook-ui", target: "nav", show: false }, "*")
 *     iframe.contentWindow.postMessage(
 *       { type: "radium:storybook-ui", target: "theme", value: "dark" }, "*")
 *     For visibility targets, omit `show` to flip the current state.
 *     For "theme", omit `value` to flip between light/dark.
 *
 * postMessage is cross-origin-safe (works from an embedding parent on a
 * different origin); reading our own `location.search` is same-origin to this
 * iframe document.
 */

const BRAND = {
  brandTitle: "Radium by Bezel",
  brandUrl: "https://bezel.new/?utm_source=radium&utm_medium=referral&utm_content=storybook_brand",
  brandTarget: "_blank",
} as const

// Surfaces matched to the Bezel app's dark theme so the embedded manager chrome blends into its
// panels: `--sidebar` (oklch 0.205) for the toolbar/content and `--border` (oklch 0.269) for lines.
// Accents use the neutral gray family so the manager shows no bright blue or pink; the selected
// row paints white text on `colorSecondary`, so it stays a mid-dark gray.
const BEZEL_DARK_SURFACES: Partial<ThemeVars> = {
  appBg: "#171717",
  appContentBg: "#171717",
  barBg: "#171717",
  appBorderColor: "#262626",
  appHoverBg: "#262626",
  colorPrimary: "#737373",
  colorSecondary: "#525252",
  barSelectedColor: "#e5e5e5",
  barHoverColor: "#a3a3a3",
}

const BEZEL_LIGHT_ACCENTS: Partial<ThemeVars> = {
  appHoverBg: "#f5f5f5",
  colorPrimary: "#737373",
  colorSecondary: "#404040",
  barSelectedColor: "#171717",
  barHoverColor: "#525252",
}

const THEME_OVERRIDES: Record<"light" | "dark", Partial<ThemeVars>> = {
  light: BEZEL_LIGHT_ACCENTS,
  dark: BEZEL_DARK_SURFACES,
}

const buildTheme = (name: "light" | "dark") =>
  ({ ...themes[name], ...THEME_OVERRIDES[name], ...BRAND }) as ThemeVars

addons.setConfig({ theme: buildTheme("dark") })

const MESSAGE_TYPE = "radium:storybook-ui"

type Target = "nav" | "toolbar" | "panel" | "fullscreen" | "theme"
type ThemeName = "light" | "dark"

interface UiControlMessage {
  type: typeof MESSAGE_TYPE
  target: Target
  /** Visibility targets (nav/toolbar/panel/fullscreen); omit to toggle. */
  show?: boolean
  /** "theme" target; omit to flip between light/dark. */
  value?: ThemeName
}

// The manager starts dark (see setConfig above); track it so an omitted
// `value` can flip to the opposite.
let currentTheme: ThemeName = "dark"

function applyTheme(api: API, value?: ThemeName) {
  const next = value ?? (currentTheme === "dark" ? "light" : "dark")
  currentTheme = next
  api.setOptions({ theme: buildTheme(next) })
}

function applyTarget(api: API, message: UiControlMessage) {
  switch (message.target) {
    case "nav":
      return api.toggleNav(message.show)
    case "toolbar":
      return api.toggleToolbar(message.show)
    case "panel":
      return api.togglePanel(message.show)
    case "fullscreen":
      return api.toggleFullscreen(message.show)
    case "theme":
      return applyTheme(api, message.value)
  }
}

function isUiControlMessage(value: unknown): value is UiControlMessage {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { type?: unknown }).type === MESSAGE_TYPE
  )
}

const selector = createThemeSelector(CONTEXTS)

function ThemeTool() {
  const [globals] = useGlobals()
  const { themes: options } = useSyncExternalStore(selector.subscribe, selector.getSnapshot)
  return createElement("select", {
    "aria-label": "Theme",
    value: globals.context ?? "default",
    onChange: (event: ChangeEvent<HTMLSelectElement>) => selector.select(event.target.value),
    style: { background: "transparent", color: "inherit", border: 0, font: "inherit" },
  }, options.map(({ id, label }) => createElement("option", { key: id, value: id }, label)))
}

addons.register("radium/ui-control", (api) => {
  addons.add("radium/theme", { type: types.TOOL, title: "Theme", render: ThemeTool })
  // 1) Initial visibility from this iframe's own URL query params.
  const query = new URLSearchParams(window.location.search)
  const boolParam = (key: string): boolean | undefined => {
    if (!query.has(key)) return undefined
    const raw = query.get(key)
    return raw !== "false" && raw !== "0"
  }

  // Defer to the next tick so the layout store is initialized before we toggle.
  setTimeout(() => {
    const nav = boolParam("nav")
    const toolbar = boolParam("toolbar")
    const panel = boolParam("panel")
    if (nav !== undefined) api.toggleNav(nav)
    if (toolbar !== undefined) api.toggleToolbar(toolbar)
    // Hide the addons panel by default; ?panel=true (or the toolbar / "A" shortcut /
    // postMessage) can still reveal it.
    api.togglePanel(panel ?? false)
    if (query.has("navSize")) api.setSizes({ navSize: Number(query.get("navSize")) })
    const theme = query.get("theme")
    if (theme === "light" || theme === "dark") applyTheme(api, theme)
  }, 0)

  // 2) Live control from the embedding parent, no reload.
  window.addEventListener("message", (event: MessageEvent) => {
    if (!isUiControlMessage(event.data)) return
    applyTarget(api, event.data)
  })

  // The manager owns the selection and propagates it to the nested preview.
  const extraOrigins = (process.env.STORYBOOK_ALLOWED_ORIGINS ?? "").split(",").filter(Boolean)
  const allowedOrigins = [...DEFAULT_PARENT_ORIGINS, ...extraOrigins]
  if (window.location.hostname === "localhost") allowedOrigins.push("http://localhost:4207")
  selector.subscribe(({ selected }) => api.updateGlobals({ context: selected }))
  selector.connect((origin) => isOriginAllowed(origin, allowedOrigins))

  createLivePreviewRelay({
    allowedOrigins,
    getTargetWindow: () =>
      (document.getElementById("storybook-preview-iframe") as HTMLIFrameElement | null)
        ?.contentWindow,
    targetOrigin: window.location.origin,
  })
})
