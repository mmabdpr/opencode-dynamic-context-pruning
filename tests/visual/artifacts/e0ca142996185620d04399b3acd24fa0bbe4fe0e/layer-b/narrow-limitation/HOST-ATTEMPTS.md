# Narrow-width host attempts (head e0ca142)

The acceptance matrix requires real 320, 480, 768, and 1128 px DCP-panel
screenshots. The 768 and 1128 runs pass (`../manifest.json`). The 320 and 480
captures do not exist because no available host kept the DCP panel mounted at
those widths. This file records every host attempt and its result; no screenshot
was fabricated and no manifest entry claims a missing width.

## Environment

- Host: Parallels Desktop 27.1.0 on macOS arm64
- VM: `fedora-kde`, IP 10.211.55.3, SSH `ssh -i ~/.ssh/fedvm mm@10.211.55.3`
- Guest: Fedora Linux 44 KDE Plasma, aarch64, kernel 7.2.15-200.fc44.aarch64
- Display: Xvfb `:99` 1400x1100, openbox (X11, not Wayland)
- OpenCode Desktop 2.6.4 Linux ARM64 AppImage
  (`/home/mm/opencode-app/squashfs-root/usr/bin/opencode`,
  `opencode-rune 2.6.4 (stable)`)
- Plugin fixture: git archive of e0ca142 (`/home/mm/t0130-src3`), real `gui/`
  plus deterministic `dcp.status/snapshot/manual/compress`
- Isolated HOME and workspace per run; service password read from
  `<home>/.config/opencode/service.json`

## 1. Same Fedora VM: host capability probes

### 1.1 Side panel at 480

The narrow layout breakpoint is 768. At 480:

```text
narrow-view-tabs   [1,44,478,36]
side-region-wrap   [480,0,0,800]
side-panel         [480,44,189.5,748]
js:dcp:panel:...   [480,93,189.5,699]
no side-toggle, side-toggle-slot at x=629.5
```

The DCP tab is mounted in the side region but entirely to the right of the
480px viewport. The app auto-closes the side region when the window narrows and
does not expose a narrow-mode side-panel control.

### 1.2 `pane: "split"` at 480

Probe plugin changed the command to
`layout.OpenPanel("main", { pane: "split" })`. Close the DCP tab at 1128,
resize to 480, run `/dcp-panel`:

```text
pane-split         [480,44,189.5,748]
js:dcp:panel:...   [480,93,189.5,699]
context-card       [490,155,169.5,316.25]
```

The split pane is also mounted off-screen at x=480.

### 1.3 `pane: "bottom"` at 480 and 1128

At 480:

```text
bottom-dock-wrap   [0,800,480,0]     (height 0)
bottom-dock        [0,800,480,0]
pane-bottom        [8,808,464,280]
js:dcp:panel:...   [8,857,464,231]
context-card       [24,988.75,432,307.5]
```

At 1128 the same pane is visible:

```text
bottom-dock        [0,504,1128,296]
bottom-panel       [8,512,1112,280]
js:dcp:panel:...   [8,561,1112,231]
context-card       [24,677.75,1080,307.5]
```

Dragging `bottom-resize` at 1128 (xdotool mousedown/move/mouseup from y=508 to
y=208) grows the dock to `[0,224,1128,576]` and the panel to
`[8,281,1112,511]`. Resizing back to 480 returns the dock to height 0 and the
panel to y=857. The narrow layout intentionally hides the bottom dock.

### 1.4 Requested 320

`window.resize 320` yields `viewport=[420,800]`; `xdotool windowsize <id> 320
800` also yields `Geometry: 420x800`. The Desktop enforces a 420px minimum
window width.

### 1.5 Side panel toggle, command palette, layout seed

- `View > Toggle Sidebar` / `ctrl+shift+b` opens a narrow terminal view; the
  side region stays at width 0.
- `ctrl+k` command palette works; `terminal.toggle`/`bottom.toggle` do not open
  a panel dock at 480.
- `OPENCODE_RUNE_LAYOUT_SEED` and `OPENCODE_FLAGS` exist in the binary but no
  configuration or flag value produced a panel at 480. No layout/sidebar
  setting is present in `opencode.json`.
- SQLite state (`opencode.window.<id>.dat side`) records `open`, `bottomOpen`,
  `bottomHeight`, and `panes`, but the narrow layout still renders the dock at
  height 0 after a real bottom-pane drag at 1128.

## 2. Fedora VM under X11/Xvfb

All probes above already run under Xvfb `:99` with openbox and
`DISPLAY=:99`; `WAYLAND_DISPLAY` is unset. The same zero-width side region and
420px minimum occur. This is the app's responsive layout, not the Wayland
compositor.

## 3. QEMU macOS

QEMU 11.1.4 is installed (`qemu-system-aarch64`, `qemu-img`), but there is no
macOS disk image, installer, or QEMU profile on the host (`find /Users/mm
/Volumes ...` found no `.qcow2/.qcow/.img/.dmg/.iso`). The only macOS guest is
the Parallels `macOS` bundle used in the earlier attempt, which is not
QEMU-bootable. No QEMU macOS capture was possible.

## 4. QEMU Ubuntu + Xvfb

No Ubuntu (or other Linux) QEMU disk image exists either. Even with one, the
same OpenCode Desktop 2.6.4 Linux AppImage runs the same responsive web UI, so
the 768 breakpoint and 420px minimum would be identical; the missing factor is
the Desktop build's narrow layout, not the Linux distribution.

## 5. Older Desktop builds

- 2.5.1: extracted; binary is `squashfs-root/ai.opencode`. The
  `--inspect-socket` flag is absent from the binary and `app.asar`; launching
  with the harness produces no inspector socket (the app runs but the harness
  cannot attach). Not usable for screenshot capture.
- 2.6.3: `opencode-rune 2.6.3 (stable)`; `--inspect-socket` is present and the
  harness connects. The fixture server half loads, but the side panel has no
  `side-launch-dcp-main` launcher and the DCP GUI panel never mounts; the run
  fails waiting for the visible panel during `prepareContextSessions`. The
  GUI/plugin contract expected by this plugin is not available in 2.6.3.
  Not usable.

## Result

No available host mounts the DCP panel at 320 or 480 logical pixels. The exact
missing dependency is:

> an OpenCode Desktop build/host that keeps the DCP side panel (or a supported
> bottom/split/mobile pane) mounted and visible at 320 and 480 px. OpenCode
> Desktop 2.6.4 clamps a 320px request to 420px and zeroes the side, split, and
> bottom panel regions below its 768px narrow-layout breakpoint; 2.6.3 does not
> load this GUI plugin, and 2.5.1 has no inspector socket.

The 768/1128 PNGs and manifest remain the real-host evidence for this head.
