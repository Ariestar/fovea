# Fovea desktop design language

**Quiet Aperture.** Peripheral work recedes into calm graphite chrome; the current thought sits in a bright, precise work surface. Hierarchy comes from surface contrast, hairlines, spacing and type weight — not decoration. The interface stays monochrome; colour is reserved for the focus ring and real status.

This is the normative design system for `apps/fovea`. Product rationale lives in `docs/DESIGN.md`; orientation and feature scope live in `docs/ATTENTION-FIRST-ADE.md`.

## Foundations

### Surface ladder

Every surface has one role. Do not promote a region by adding a shadow; move it up one step of the ladder.

| Role | Token | Use |
|---|---|---|
| Navigation chrome | `sidebar` | Sidebar, settings navigation, brand cell |
| Reading surface | `background` | Conversation transcript and full-page content |
| Working surface | `canvas` | Inspector and workspace panes |
| Grouped content | `card` | Cards, grouped settings rows, agent and project rows |
| Inset / control wash | `surface` | Quiet chips, icon tiles, accordion triggers, inset panels |
| Inset emphasis | `surface-2` | Segmented tracks and denser control washes |
| Floating surface | `popover` | Popovers, menus, select lists, dialogs |
| Selection | `selection` / `selection-border` | Current row, selected menu item, active workspace choice |
| Sidebar selection | `sidebar-accent` | Current conversation, current settings section |
| User speech | `bubble` | Right-aligned user message |
| Structure | `rule-soft` / `rule` | Hairlines inside groups / stronger boundaries and focus-adjacent borders |
| Text | `ink` / `muted-foreground` / `subtle` | Primary / supporting / metadata |
| Action | `primary` / `primary-foreground` | Monochrome ink action: primary button, brand tile, tab underline |
| Focus | `ring` | Keyboard focus outline only |
| Status | `verified` / `warn` / `danger` (+ `-bg`) | Confirmed / needs attention / destructive or failure |

Rules:

- Surfaces are flat by default. Shadows belong only to floating elements (composer, popovers, dialogs).
- One primary action per surface. Ink carries selection and primary action; red/amber/green are reserved for actual status. Blue appears only in the keyboard focus ring.
- No raw hex, RGB/RGBA or palette classes in components. Values live in `nsh.json` and alternate palettes in `src/theme.ts`.
- Light and dark use the same roles; alternate `paper` and `slate` palettes override the same semantic tokens.

### Typography

Use the platform UI font for interface text and monospace only for paths, identifiers, shortcuts and aligned numbers.

| Step | Token | Size | Use |
|---|---|---|---|
| Heading | `size-heading` | 24 | Page/full-screen title |
| Title | `size-title` | 16 | Brand, section heading, empty state |
| Reading | `size-reading` | 15 | Transcript prose, list text and composer input |
| Body | `size-body` | 14 | Row titles and primary labels |
| Label | `size-label` | 13 | Controls, metadata lines, navigation, inspector tabs |
| Caption | `size-caption` | 12 | Group labels, badges, secondary metadata, shortcuts |

Use at most three sizes and two weights in one region. Semibold is for titles and current selection; medium for control labels; regular for supporting text. Never set body or reading text below 12 pt.

Use a tighter line height for multiline headings (1.25–1.4) than for prose. Keep numeric counts in the interface face with tabular figures. Reserve monospace for code, paths, identifiers and shortcuts. Never insert typographic spaces into user content.

### Spacing

Use the 4 pt-based Tailwind spacing scale (`0.5` = 2 pt, `1` = 4 pt, `2` = 8 pt, `3` = 12 pt, `4` = 16 pt, `5` = 20 pt, `6` = 24 pt, `8` = 32 pt, `10` = 40 pt). Arbitrary pixel spacing is not allowed; the UI layer normalizes compact values onto 2 pt steps.

Relationship scale:

- parts of one control: `gap-1` / `gap-1.5`
- related controls: `gap-2`
- one content group: `gap-3` / `gap-4`
- separate sections: `gap-6`
- page bands and empty state: `gap-8`

Padding belongs to the component; gaps belong to the parent. Cards do not double the panel inset. Align siblings to shared leading/trailing spines.

### Radii

| Token | Value | Use |
|---|---|---|
| `radius-control` | 8 px | Buttons, inputs, rows, chips, icon tiles, inset surfaces |
| `radius-inner` | 10 px | Inner panels nested in a 14 px card/menu |
| `radius-panel` | 14 px | Group cards, inspector cards, menus, page tiles |
| `radius-composer` | 18 px | The single large composer shell |
| `radius-pill` | 999 px | Status pills, avatars, circular icon buttons |

Nested surfaces are concentric: an inner control inside a 14 px card with 4 pt inset uses 10 px; controls use 8 px. Avoid `rounded-full` on rectangles.

### Density

- Shell chrome is compact: 32–40 pt rows, 28–32 pt icon controls.
- Page content is comfortable: 56 pt setting rows, 16 pt card padding, 24 pt section gaps.
- Conversation reading is spacious: 15 pt body with 1.6 leading, 16 pt inline padding shared with the composer.
- Inspector is data-dense but scannable: 36–44 pt rows, fixed icon/name/actions lanes.

### Icons

- One SVG family through `Glyph`, typed by `IconName`. Never use text characters or emoji as icons, and never fall back to text for a missing asset.
- Default icon is 16 pt; optical overrides are limited to transport/status marks.
- Icon-only controls always use `IconButton` with an accessible name and tooltip.
- Stroke weight and optical size stay consistent within a group.
- Never use tiny colored circles for status. Use an explicit label, a semantic icon, a check mark or selection surface instead.

## Layout grammar

### Application shell

- One shared 48 pt custom title bar aligned to real pane boundaries. The brand cell shares the sidebar width and surface; the path and global actions sit in the reading surface.
- The three-pane desktop shell is `sidebar | conversation anchor | workspace inspector`, separated by resizable handles.
- The conversation anchor is the stable focal point. The workspace inspector hosts recursive dock leaves and tabs.
- The product has one implicit workspace; legacy multi-Home data is consolidated automatically and Home is not a navigation or configuration concept.
- Attention lives in the left sidebar as Needs judgment and Digest ready. Default to three items per section with expansion, fifteen-minute deferral and persistent read state; machine progress never enters the queue. Opening a decision preserves the conversation and workspace.
- Composer owns Project and Branch selection. The Project menu also attaches referenced projects; read-only is the default and writable access is an explicit per-project toggle. Worktree appears only when the task is actually isolated; concurrent writable tasks are isolated by the daemon before launch. Git surfaces are for inspection and feedback; creation and writes belong to the agent.
- Compact windows turn navigation and the inspector into full-page surfaces.
- Settings, shortcuts, merge, PR detail and directive detail are full-page surfaces, not floating popups. Escape returns to the origin.

### Page anatomy

1. **Page header** — `PageHeader`: 22 pt monochrome icon, 24 pt title, optional compact meta, optional trailing actions.
2. **Sections** — separate with `gap-6` and 13 pt medium group labels. Use `SectionGroup` for labelled groups of rows.
3. **Rows** — put rows inside one grouped card, not individual cards. Row anatomy is fixed lanes: leading icon/tile, flexible title/meta stack, trailing value/action. Rows are flat and separated by a single hairline.
4. **Empty state** — `EmptyState`: 44 pt quiet mark ring, 16 pt title, optional single line, one action. No explanatory paragraphs.
5. **Loading/error** — preserve layout; in-place status in the affected row or a compact callout; errors use `danger` and never replace context.

### Inspector and dock

- Pane header: 44 pt, `body` semibold title, quiet layout/width/close actions.
- Dock tabs use one shared underline indicator in `ink`; active tab uses `ink` medium; inactive uses `muted-foreground`.
- Drag states: edge drop zones show a quiet highlight; focus dim lowers non-focused leaves to 0.75 opacity.
- Evidence is a flat inspector for changed files, pull-request checks and the selected run diff. Follow mode tracks the focused message; Pinned keeps current evidence unchanged. Decisions and narration stay in the conversation and sidebar.

### Forms

- Use the semantic control first: `ToggleRow` for immediate booleans, `SettingChoice`/`SelectField` for bounded lists, segmented `Tabs`/`ToggleGroup` for 2–3 visible choices, `Labeled` + `Input`/`Textarea` for editable values.
- Fields have a visible 12 pt label above and 8 pt internal gap. Place validation directly beside the field.
- Reveal project creation only on request; open a dedicated inline card for multi-field agent editing.
- Keep the add/edit agent form collapsed until requested. While saving, preserve input and disable only the committing action.

## Component contract

Use the app `ui` layer; feature files compose components and layout and do not invent new button/field looks.

- **Press**: wraps `nsh-ui` `Button`; variants `primary`, `secondary`, `outline`, `ghost`, `danger`; sizes `xs`, `sm`, `md`. Use `variant` instead of pixel heights. `row` makes a full-width left-aligned action. Ghost buttons are the default for quiet toolbar actions.
- **IconButton**: square icon-only `Button` with tooltip, accessible name and `expanded` / `disclosure` semantics; selected state uses `ink` on a subtle wash.
- **Chip**: 28 pt toolbar trigger built on `Press`, with one horizontal padding/gap and `quiet`, `surface`, `warn`, `danger` tones. Use it for composer agent/model/mode/config/project/permission chips and other compact toolbar triggers.
- **MenuRow**: 36 pt popover/dropdown option row with shared inset, hover wash and selected fill (`selection`).
- **Badge**: 20 pt pill, caption medium, tabular numerals; neutral by default, semantic tone only for real status.
- **Glyph**: one typed icon set (`IconName`); missing or invented icon names are a type error, never a text fallback.
- **SectionGroup** / **PageHeader** / **EmptyState** / **Label**: shared surfaces and typography; see `src/ui/system.tsx`.
- **Row** (`controls.tsx`): 56 pt, 16 pt horizontal inset, 12 pt vertical padding, hairline bottom, no last border.
- **ToggleRow / InfoRow / ActionRow / SettingChoice**: row presets; one grouped card per meaning.
- **SelectField**: native `nsh-ui` Select with shared trigger, popup and option rendering; popup at least as wide as trigger.
- **Tabs**: `nsh-ui` `Tabs` for semantic selection; line variant for page/dock tab rows, vertical list for settings navigation.
- **Accordion**: native `Accordion` for disclosures; trigger is a 32 pt `surface` strip with a quiet chevron.
- **Dialog pages**: `PageDialog` with 48 pt title bar, 24 pt page inset, 20 pt section gap, 820 pt max content width for long documents.
- **Command palette**: `nsh-ui` `CommandDialog`; rows use `selection` focus fill, 40 pt minimum row height, caption mono hints.

### Interaction states

| State | Treatment |
|---|---|
| Hover | Quiet wash: `hover`/`surface` shift, 100–140 ms, no layout change |
| Pressed | Native Button sink; rows deepen background instead of scaling |
| Focus | 2 pt `ring` outline outside the border; never removed |
| Selected | `selection`/`sidebar-accent` fill + ink text; tabs use a 2 pt ink underline |
| Disabled | 50% opacity, no hover/press response, still readable |
| Loading | Preserve layout, show inline progress/label in the action or affected row |
| Error | `danger` text/icon/bg-soft callout near the failing control |

## Motion system

Tokens live in `src/ui/motion.ts`.

| Token | Value | Use |
|---|---|---|
| `instant` | 100 ms | Hover wash, colour change |
| `fast` | 140 ms | Press feedback, small state swaps |
| `normal` | 180 ms | Selection move, tab underline, pane dim, section change |
| `emphasized` | 240 ms | Page entrance, branch/fork transition |
| Easing | `standard` `(0.2,0,0,1)`, `enter` `(0.16,1,0.3,1)`, `exit` `(0.4,0,1,1)` | Entering / moving / leaving |
| Travel | 10 pt | Shared directional entrance distance |
| Spring | `reveal` 360/32/1, `exit` 4000/128/1 | Native reveals and quiet exits |
| Spotlight dim | panel 0.72, secondary 0.78, quiet 0.32, ghost 0.2 | Peripheral opacity under focus |

### Motion inventory

| Surface and change | Native response | Reduced motion |
|---|---|---|
| Toolbar, chip, menu and form hover / press | Library Button feedback, fast token washes; keep labels and hit areas fixed | Final colour only |
| Sidebar branch selection and disclosure | One full-row wash behind text, fast; rotate chevron and reflow siblings on disclosure | Direct selection and layout |
| Conversation path, branch and fork | Keyed fast drop on location change; branchTransition for shared objects | No travel |
| Transcript branches | Each branch gets its own inline marker on its source row. Fast layout disclosure opens only that branch; hidden runs update its marker without inserting rows. | Immediate disclosure |
| Agent turn | Identity lives on the rail. Native disclosure opens a compact step tree. A running tool updates its label in place; no entrance animation on text deltas. | Static marker and immediate disclosure |
| Execution detail | Plan and tool rows join the same transcript rail as a nested sublayer: thinner, dimmer line and smaller nodes, branching from the run node and rejoining at the answer node. A running sublayer continues downward as a vertical dashed line; a finished sublayer rejoins its answer node, or closes with a small Git origin point when no answer row follows. Tool details use native Accordion. Streaming updates text in place. | Static rail and status changes |
| Agent disclosure | At rest the Agent icon; hover and keyboard focus crossfade it to a chevron, rotated while open. Click toggles the step tree without a hover underline. | Icon stays static; steps show immediately |
| Reading layout | Typography and width reflow directly; no per-line entrance, scale or tracking animation. | Identical |
| Transcript arrival and streaming | Normal rise per message; append deltas without restarting row motion; counts update in place | Static rows |
| Composer choices and command palette | Native popup and dismissal, check in a reserved trailing lane; no success colours for selection | No extra travel |
| Context selectors | Project and Branch native popovers; Worktree appears only when bound. Folder and clone destinations use system dialogs. |
| Composer layers | Content, Agent toolbar and context stack directly behind fixed hairlines; focus moves the border only. File reference chips and the inline `@` picker appear and clear in place with no travel. | Identical direct layout |
| Reference permissions and paths | Read-only is the default; writable is an explicit per-project toggle with Button feedback. Long paths truncate in the middle while the full path stays available to hover and focus. | Final state only |
| Reading width | Drag either edge symmetrically without easing. Release persists the width. Hover reveals the handle; keyboard users have the same slider in Appearance. |
| Sidebar decisions | Open in place with the existing shared bounds transition; Escape returns to the queue. Reduced motion skips the transition. |
| Spotlight, inspector and split focus | Normal opacity transition; side panes enter from their respective edges | Direct opacity and layout |
| Workspace tabs | Native line selection; stable icon lanes, scroll overflow and keyboard traversal | Direct selection |
| Dock drag, split preview and release | Quiet edge strip plus half-pane destination preview follows the pointer; tab insertion line shows before/after; clear on leave or cancellation; commit once on drop | Direct feedback |
| Dock close, restore and maximize | Tab removal and empty-pane pruning reflow immediately; `Mod+Shift+T` restores the previous split/tab in place; double-click maximize swaps to the full-page surface without extra travel | Direct swap |
| Per-pane follow and pin | Follow/Pinned updates in place on the pane header; evidence changes settle inside the owning pane without a page transition | Static |
| Files and Preview mode switches | Source/preview swaps directly; Preview reload/stop swaps only the trailing control while the web surface stays mounted | Direct swap |
| Terminal session tabs | Hover/press washes and drag reorder use existing fast feedback; middle-click close confirms in place for a running shell | Direct feedback |
| Overview evidence | Follow/Pinned state edits in place; diff loading settles without a page transition. Never animate polling or report missing data as clean | Static |
| Settings, projects, agents and document pages | Shared bounds from origin where available; normal section rise, fast layout on editor disclosure | Direct swap |
| Sidebar work views | Native tab selection swaps Project, Recent and Thought tree in place; keep the search entry and active conversation identity stable, with fast section fade only | Direct swap |
| Sidebar attention groups | Needs judgment stays ahead of Digest ready; real Run outcomes group by conversation and update in place. Reading or deferring collapses the row with fast layout; background arrivals never enter, pulse or steal focus | Static ordering and direct layout |
| Inline permission actions | Options disclose inside the owning attention row with fast layout; the pressed option becomes a quiet in-place busy label while siblings and cancel disable; failures remain beside the options | Immediate options and status |
| Attention source jump | Fast selection wash on the chosen row; opening a source conversation or message keeps the existing transcript reveal. Returning restores sidebar scroll and selection without re-entrance | Direct focus and scroll |
| Unified sidebar search | One pinned entry filters the current work view and searches message content; the clear control uses presence, and committed queries use fast list drop/fade while IME composition waits | Direct filtering |
| Sidebar defer and restore | Defer hides the row with fast layout and adds the deferred tray in place; restore returns it with fade only. A changed result version or condition re-enters as a fresh static row | Direct state change |

No ambient motion or sound. Use one command search entry per visible shell. A missing optional field takes no space. Keep primary action weight for sending or submitting; a neutral check signals a choice, not a successful operation.

## Accessibility and platform

- Every action is reachable by keyboard; Tab order follows visual order; arrows move within tabs/lists; Escape closes the topmost surface; focus returns to the trigger.
- Every icon-only control has a tooltip and accessible name. Selected/expanded/disabled states are exposed semantically.
- Status never relies on colour alone: pair dots/badges with text/icon.
- Contrast is verified by `Theme.test.tsx` for text/status token pairs in both schemes; all interactive surfaces keep visible focus rings.
- Desktop windows draw their own title bar in the app theme; window-drag regions stay native.
- Compact widths collapse navigation and inspector to full pages; content remains usable at the 380 px minimum window width.

## Design review checklist

Before finishing a UI change, verify:

- [ ] Surface roles match the ladder; no decorative card nesting or shadow creep; the interface stays monochrome outside status and focus.
- [ ] Type scale, weights and colour emphasis are restrained to one focal point per region.
- [ ] Spacing uses scale steps; sibling rows share inset and lanes.
- [ ] Radii come from tokens; nested shapes are concentric.
- [ ] Every interactive element has hover, pressed, focus-visible and disabled states.
- [ ] Light, dark, paper and slate remain legible; no raw colours.
- [ ] Empty, loading, error and long-content states are designed.
- [ ] Motion inventory covers the change, reduced motion is honoured and verified.
- [ ] Main task works keyboard-only; icon-only controls are named.
- [ ] Checked in the running app in light and dark at desktop and compact widths.

### Transcript continuity motion inventory

| Surface and change | Native response | Reduced motion |
|---|---|---|
| Reading width drag | Handle and column follow the pointer 1:1; no easing on the drag, commit on release; hover wash transitions with `fast` | Direct layout and commit |
| Reading width or panel reflow | Row height remeasures; the same relative reading position inside the anchored row is restored without animated scrolling | Direct reflow and anchor correction |
| Streaming follow | At the live edge, small text deltas follow in place; large layout changes use `maintainVisibleContentPosition` with native animated follow; upward wheel or drag releases follow immediately | Direct follow and release |
| New content while reading elsewhere | Floating jump control rises 10 pt with `fast`; pressing clears it at once and glides to the end; it never appears at the live edge or during width-only reflow | Control appears in place and jumps directly |
| Execution lifecycle | Running rail stays open with a dashed continuation; approval pauses expansion and marks `warn`; failure opens the failed position, marks `danger`, and keeps the error text visible after a user collapse | Static open/closed rail, same status text and expansion |
| Execution step hierarchy | Current tool or plan step uses medium ink; completed history recedes to muted; failed steps use danger. Steps update in place during streaming | Final weight and colour only |
| Activity and diff disclosure | Summary and diff toggles use `fast` `LayoutAnimation`; tool details keep native Accordion reveal | Immediate disclosure |
| Fork drag arming | Releasing the right-drag threshold uses `fast` layout for the destination badge; cancelling clears without travel | Badge appears or clears directly |

### Agent and model picker

Both composer triggers open the same two-pane picker. Agent selection retargets the model list without closing it; choosing a model closes the popover after the binding succeeds. On narrow windows the agent rail becomes horizontal. Stars move entries between the pinned and available lists with the shared fast layout transition. Search only filters local data; discovery is explicit and never sends a user prompt. The settings editor uses the same catalogue to choose a profile default. Honour reduced motion through the shared primitives.
