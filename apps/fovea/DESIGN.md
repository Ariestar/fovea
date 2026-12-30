# Fovea desktop interface

Keep the current conversation visually dominant. The left rail holds decisions and branches, and the right inspector holds working files, changes and terminals. Keep a single title bar aligned to the actual panel boundaries. In compact windows, open navigation and the inspector as full pages. Keep control names available to assistive technology when replacing a label with an icon.

## Visual system

Use the semantic theme in `nsh.json`. Use `background` for reading, `sidebar` for navigation, `canvas` for the inspector, `card` for editable surfaces, `sidebar-accent` for selection and `ring` for keyboard focus. Reserve `warn` for decisions, `danger` for failures and destructive changes, and `verified` for confirmed results. Keep foreground and muted text legible in both appearances. Alternate palettes inherit semantic aliases.

Use system type for text and monospace for paths, code and shortcuts. Body text is 14 pt, controls 13 pt, metadata 12 pt. Use semibold for the current context and section headings. Use 4 pt increments for spacing, 8 pt between related controls, 12–16 pt panel insets and 24 pt between sections. Use control, inner, panel and composer radii in increasing order. Keep information rows flat. Use one outline per input group. Use `Press`, `Glyph` and native NSH controls for interaction. Keep the same optical size and stroke weight across icons.

## Motion inventory

- Buttons and fields use the shared fast transition for hover, press and focus. Selection changes move the native tab indicator. Disabled controls stay still.
- Changing branches updates the title with a short vertical transition. Preserve scroll position and use the existing branch transition for related content. Keep transcript updates local to the changed row.
- Sidebar and inspector reveal from their respective edges. Reverse current motion on interruption. Resizing follows the pointer directly.
- Attention groups and parked thoughts expand in place with the reveal spring. Never animate a new decision over the user's focus.
- Settings enter from the navigation item using shared bounds. Section changes stay within the content pane. Full pages use the shared page transition, returning to the originating task on Escape.
- Reduced motion preserves the same final layout, focus and selection. No decorative loops or sound cues.
