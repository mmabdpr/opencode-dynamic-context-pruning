import { jsx } from "@opentui/solid/jsx-runtime"
import type { ElementFactory } from "./types"

/**
 * Resolve the element factory for a view. In the TUI the caller omits the
 * factory and the view renders through the OpenTUI JSX runtime; tests pass a
 * recording factory so every branch runs without a native renderer.
 */
export function resolveElementFactory(create?: ElementFactory): ElementFactory {
    return create ?? jsx
}
