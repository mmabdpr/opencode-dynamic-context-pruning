export interface LayerANode {
    kind: string
    props: Record<string, unknown>
    content?: unknown
    children: LayerANode[]
}

export interface LayerATreeNode {
    kind: string
    props: Record<string, unknown>
    content?: unknown
    children?: LayerATreeNode[]
}

export function createFakeUi(): { ui: Record<string, (...args: never[]) => LayerANode> } {
    const make = (
        kind: string,
        props: Record<string, unknown> = {},
        content?: unknown,
        children: LayerANode[] = [],
    ): LayerANode => ({ kind, props, content, children })
    const ui = {
        col: (props: Record<string, unknown>, children: LayerANode[] = []) =>
            make("col", props, undefined, children),
        row: (props: Record<string, unknown>, children: LayerANode[] = []) =>
            make("row", props, undefined, children),
        box: (props: Record<string, unknown>, children: LayerANode[] = []) =>
            make("box", props, undefined, children),
        text: (content: string | number, props: Record<string, unknown> = {}) =>
            make("text", props, content),
        badge: (props: Record<string, unknown>) => make("badge", props, props.text),
        button: (props: Record<string, unknown>) => make("button", props, props.text),
        switch: (props: Record<string, unknown>) => make("switch", props),
        field: (props: Record<string, unknown>) => make("field", props),
        progressBar: (props: Record<string, unknown>) => make("progressBar", props),
        collapsible: (props: Record<string, unknown>, children: LayerANode[] = []) =>
            make("collapsible", props, undefined, children),
    }
    return { ui: ui as unknown as Record<string, (...args: never[]) => LayerANode> }
}

function jsonValue(value: unknown): unknown {
    if (value === null) return null
    if (value === undefined) return "undefined"
    if (["string", "number", "boolean"].includes(typeof value)) return value
    if (typeof value === "function") return "<handler>"
    if (typeof value === "object") return "<object>"
    return String(value)
}

export function toTreeJson(root: LayerANode): LayerATreeNode {
    const props: Record<string, unknown> = {}
    for (const key of Object.keys(root.props).sort()) {
        props[key] = jsonValue(root.props[key])
    }
    const result: LayerATreeNode = { kind: root.kind, props }
    if (root.content !== undefined) result.content = jsonValue(root.content)
    if (root.children.length > 0) {
        result.children = root.children.map(toTreeJson)
    }
    return result
}

export function walkTree(root: LayerATreeNode): LayerATreeNode[] {
    const list: LayerATreeNode[] = []
    const visit = (node: LayerATreeNode): void => {
        list.push(node)
        for (const child of node.children ?? []) visit(child)
    }
    visit(root)
    return list
}

export function walkNodes(root: LayerANode): LayerANode[] {
    const list: LayerANode[] = []
    const visit = (node: LayerANode): void => {
        list.push(node)
        for (const child of node.children) visit(child)
    }
    visit(root)
    return list
}

export function treeTexts(root: LayerATreeNode): string[] {
    return walkTree(root)
        .filter((node) => node.kind === "text")
        .map((node) => String(node.content ?? ""))
}
