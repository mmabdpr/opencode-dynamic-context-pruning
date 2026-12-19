# Layer B narrow-width limitation (320/480)

Head: `e0ca142996185620d04399b3acd24fa0bbe4fe0e`
VM: Parallels Desktop `fedora-kde`
OS: Fedora Linux 44 KDE Plasma aarch64, kernel 7.2.15
Desktop: OpenCode Desktop 2.6.4 (`opencode-rune 2.6.4 (stable)`, Linux ARM64 AppImage)
Plugin: the repository `gui/` at the head above, loaded from an isolated fixture package.
Profile: isolated `HOME=/tmp/dcp-e2e-home-<pid>` with `XDG_*`, `RUNE_PREFS_DIR`, and
`OPENCODE_CONFIG_DIR` under it, plus a deterministic fixture server.

## Result

- The window manager enforces a **420 px minimum window width**. Requesting 320
  yields a real viewport of `[420,800]`; requesting 480 yields `[480,800]`.
- The Desktop switches to its narrow layout for every width **below 768 px**.
  The measured boundary:

  | requested | viewport | `side-region-wrap` | narrow tabs |
  | --------- | -------- | ------------------ | ----------- |
  | 420       | 420      | `[420,0,0,800]`    | yes         |
  | 480       | 480      | `[480,0,0,800]`    | yes         |
  | 540       | 540      | `[540,0,0,800]`    | yes         |
  | 600       | 600      | `[600,0,0,800]`    | yes         |
  | 640       | 640      | `[640,0,0,800]`    | yes         |
  | 700       | 700      | `[700,0,0,800]`    | yes         |
  | 767       | 767      | `[767,0,0,800]`    | yes         |
  | 768       | 768      | `[450.81,0,317.19,800]` | no     |

- In the narrow layout there is no review side panel and no `side-toggle`
  control. The DCP plugin panel is already mounted, but its entire side region
  has zero width and the panel sits **off-screen** at `x = viewport width`:

  ```
  side-region-wrap  [480,0,0,800]
  side-panel        [480,44,189.5,748]
  js:dcp:panel:...  [480,93,189.5,699]
  ```

  A window screenshot cannot contain it, and `snap` of the panel rect is
  outside the rendered surface.
- The `narrow-view-more` sheet exposes only Files, Terminal, Context, and
  Session details; it has no plugin-panel entry. The `/dcp-panel` command opens
  the tab but cannot widen the closed side region. Reopening the side panel at
  480 or 420 has no user-facing control; resizing from 1128 closes it
  automatically.
- The harness fails at 320 with the exact message in `run.log`:
  `timed out waiting for the review side-panel controls`, after the panel data
  is already present and clipped off-screen. No PNG is written because no DCP
  panel is on-screen.

## Consequence

There is no DCP-panel surface to capture at 320 or 480 with OpenCode Desktop
2.6.4. The 320 request is also below the host's 420 px minimum. Producing a
320/480 "DCP panel" PNG would require fabricating a panel or changing the host
layout; neither is allowed. The achievable, verified widths are **768 and 1128**;
the 14 PNGs and manifest in the parent directory cover both journeys at those
widths with all geometry checks passing.

Evidence files: `breakpoints.jsonl`, `tree-480.txt`, `run.log`.
