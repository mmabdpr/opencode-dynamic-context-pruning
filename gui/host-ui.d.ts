// Type-only surface for the host-provided Desktop UI module. The render
// builder defines the narrow structural interface it needs; these declarations
// only let gui/init.ts type-check the default UI import.

export interface UiLibrary {
    readonly __hostUi?: unique symbol
}

declare const ui: UiLibrary
export default ui
