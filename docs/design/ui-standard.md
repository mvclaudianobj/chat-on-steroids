# Renderer UI standard

Use this standard for new settings, Company screens and native modal dialogs. Extend the shared
classes before adding screen-specific spacing or colors. The reference screens are the current
Appearance and Workspace pages, which already use the same page, section and surface structure.

## Tokens

- **Spacing rhythm:** use 4, 8, 12, 16, 24 and 28 px for control gaps, row gaps, section padding and
  section separation. Page content uses 36 px horizontal padding at desktop width and 18–24 px on
  narrow windows. Keep a surface's first control inside its padding; do not place controls against
  its border. The codebase has no shared `--space-*` variables, so do not invent a second token set.
- **Typography:** scale interface sizes with `--text-scale`; use `--line-spacing` for user-facing
  text blocks. Page titles are 30 px/1.2, section titles 16 px/1.35, descriptions 12–14 px with
  1.45–1.6 line height. Labels stay readable at the selected appearance size.
- **Radii:** `--r-xs` (6 px), `--r-sm` (10 px), `--r-md` (14 px), `--r-lg` (18 px), `--r-xl`
  (24 px), or `--pill` for pill controls. Do not add a one-off radius.
- **Surfaces and states:** use `--page`, `--card`, `--sunk`, `--ink`, `--soft`, `--faint`, `--line`,
  `--edge`, `--hover`, and the semantic `--accent*`, `--green*`, `--red*`, and `--warn*` groups.
  Appearance writes these values for the selected theme; hard-coded screen colors bypass that
  setting and are out of standard.

## Page sections

- A page starts with `.settings-page-head`: title and short description, followed by the standard
  30 px separation before its first section.
- Each section uses `.settings-section` and `.settings-section-head`. Keep the title and its
  explanatory sentence together; put optional actions in the same header so they can wrap below
  the text at narrow widths. The standard header keeps a 12 px gap before its content.
- Put grouped controls in `.settings-surface`. Settings rows use `.setting`; lists use a grid or
  column stack with an 8–12 px gap and 12–16 px inner padding. Prefer separators inside a compact
  settings surface, and separate standalone cards with the shared section gap.
- Screen-specific layout classes may arrange columns or domain content. They must use the shared
  typography, spacing rhythm, radii and semantic colors above.

## Form columns and responsive sizing

- Inputs, selects and textareas inside a form field or grid column fill **100% of that column**:
  `width: 100%; min-width: 0; box-sizing: border-box`. The field and grid child also need
  `min-width: 0`; use `minmax(0, 1fr)` for fluid tracks to prevent horizontal overflow.
- Collapse multi-column field grids to one `minmax(0, 1fr)` track when the content area
  is narrow, including at a 900 px application window with the Settings sidebar. Prefer
  a content/container query where the sidebar reduces the effective width. Actions use
  `flex-wrap: wrap`, a visible gap and buttons with `max-width: 100%` and wrapping labels.
- Form textareas fill their field, have a consistent minimum height (96 px for multi-line
  forms) and `resize: vertical`. Do not apply this rule to the chat composer.
- **Deliberate compact exceptions:** checkbox/radio toggles, inline icon controls, native
  date/time pickers and actions beside a field keep their purpose-sized dimensions. Numeric
  controls in form grids still fill the column; the compact numeric exceptions are explicit:
  `.num` is 92 px in `src/renderer/styles.css`, and `input[type=number]` inside
  `.slot-settings-fields .slot-field` keeps its 110–225 px range in `src/renderer/settings.css`.
  Do not exclude every `input[type=number]` from the shared full-width rule. Document any new
  compact exception next to its selector.

## Modal component

Use `createUiDialog()` from `src/renderer/ui-dialog.ts` and the returned native dialog frame:

```text
dialog.app-dialog[aria-labelledby]
  header.app-dialog-head: title + Close button
  div.app-dialog-body: form or content; this is the scrolling region
  footer.app-dialog-actions: secondary action, then primary action
```

The Close button has a localized accessible name and closes the native dialog. Cancel/secondary
comes first; the primary action is last and visually prominent. Keep the footer visible while long
body content scrolls. Use native `showModal()`/`close()` for focus trapping and Escape behavior.
Do not make an inline popover or `role="dialog"` card modal by applying this component.

The canonical declarations are in `src/renderer/settings.css`, `src/renderer/styles.css`, and
`src/renderer/modal-center.css`; this document records their shared contract rather than adding
another CSS variable layer.

## Settings sidebar disclosure groups

- `.tabs-group` has a native `.tabs-group-toggle` button with a visible label, a chevron,
  `aria-expanded`, and `aria-controls` naming `.tabs-group-items`. The wrapper retains
  `role="group"` with its label referenced by `aria-labelledby`.
- Group contents use `[hidden]` when collapsed; the shared Settings stylesheet enforces
  `display: none` so hidden descendants cannot receive keyboard focus. Arrow Up/Down
  navigates visible controls; Home/End move to the first/last; Left/Right collapse/expand
  a group; Enter/Space remain native button activation.
- Only boolean presentation choices are remembered in local storage. Navigating to an
  active page (including deep links and Settings search) reveals its group without
  overwriting the saved choice. There is no side effect on chat, permissions or business state.
- Labels use existing `t()` keys, and any new key is translated into every shipped locale.
  Styles borrow `--sunk`, `--hover`, `--ink`, `--accent`, `--r-sm` and `--text-scale`.
