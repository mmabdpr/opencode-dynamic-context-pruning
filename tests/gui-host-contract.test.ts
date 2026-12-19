import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import ts from "typescript"

const root = process.cwd()

function read(relativePath: string): string {
    return readFileSync(path.join(root, relativePath), "utf8")
}

function parse(relativePath: string): ts.SourceFile {
    return parseText(relativePath, read(relativePath))
}

function parseText(relativePath: string, text: string): ts.SourceFile {
    return ts.createSourceFile(relativePath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
}

type InterfaceMember = ts.PropertySignature | ts.MethodSignature

function findInterface(source: ts.SourceFile, name: string): ts.InterfaceDeclaration {
    let found: ts.InterfaceDeclaration | undefined
    const visit = (node: ts.Node): void => {
        if (found === undefined && ts.isInterfaceDeclaration(node) && node.name.text === name) {
            found = node
        }
        ts.forEachChild(node, visit)
    }
    visit(source)
    assert.ok(found, `declaration ${name} is missing`)
    return found
}

function ownMembers(source: ts.SourceFile, name: string): Map<string, InterfaceMember> {
    const members = new Map<string, InterfaceMember>()
    for (const member of findInterface(source, name).members) {
        if (ts.isPropertySignature(member) || ts.isMethodSignature(member)) {
            members.set(member.name.getText(source), member)
        }
    }
    return members
}

function allMembers(
    source: ts.SourceFile,
    name: string,
    seen: Set<string> = new Set(),
): Map<string, InterfaceMember> {
    if (seen.has(name)) {
        return new Map()
    }
    seen.add(name)
    const members = ownMembers(source, name)
    for (const clause of findInterface(source, name).heritageClauses ?? []) {
        for (const parent of clause.types) {
            for (const [key, member] of allMembers(
                source,
                parent.expression.getText(source),
                seen,
            )) {
                if (!members.has(key)) {
                    members.set(key, member)
                }
            }
        }
    }
    return members
}

function member(source: ts.SourceFile, interfaceName: string, memberName: string): InterfaceMember {
    const found = allMembers(source, interfaceName).get(memberName)
    assert.ok(found, `${interfaceName}.${memberName} is missing`)
    return found
}

function typeText(memberNode: InterfaceMember): string {
    return (memberNode.type?.getText() ?? "").replace(/\s+/g, " ").trim()
}

function methodSignatures(
    source: ts.SourceFile,
    interfaceName: string,
    memberName: string,
): ts.MethodSignature[] {
    return findInterface(source, interfaceName).members.filter(
        (candidate): candidate is ts.MethodSignature =>
            ts.isMethodSignature(candidate) && candidate.name.getText(source) === memberName,
    )
}

function propertyName(node: ts.PropertyName): string {
    return node.getText()
}

interface RenderCall {
    factory: string
    props: Map<string, ts.ObjectLiteralElementLike>
}

function renderUiCalls(): RenderCall[] {
    const source = parse("gui/render.ts")
    const calls: RenderCall[] = []
    const visit = (node: ts.Node): void => {
        if (
            ts.isCallExpression(node) &&
            ts.isPropertyAccessExpression(node.expression) &&
            ts.isIdentifier(node.expression.expression) &&
            node.expression.expression.text === "ui"
        ) {
            const factory = node.expression.name.text
            const argument = node.arguments[factory === "text" ? 1 : 0]
            assert.ok(
                argument !== undefined && ts.isObjectLiteralExpression(argument),
                `ui.${factory} must be called with an object literal`,
            )
            const props = new Map<string, ts.ObjectLiteralElementLike>()
            for (const property of argument.properties) {
                if (
                    ts.isPropertyAssignment(property) ||
                    ts.isShorthandPropertyAssignment(property) ||
                    ts.isMethodDeclaration(property)
                ) {
                    props.set(propertyName(property.name), property)
                }
            }
            calls.push({ factory, props })
        }
        ts.forEachChild(node, visit)
    }
    visit(source)
    return calls
}

function findTypeAlias(name: string): ts.TypeAliasDeclaration {
    const source = parse("gui/host-plugin.d.ts")
    let found: ts.TypeAliasDeclaration | undefined
    const visit = (node: ts.Node): void => {
        if (found === undefined && ts.isTypeAliasDeclaration(node) && node.name.text === name) {
            found = node
        }
        ts.forEachChild(node, visit)
    }
    visit(source)
    assert.ok(found, `type alias ${name} is missing`)
    return found
}

/**
 * The static text of a string or template literal. Template expressions join
 * their pieces so `status-${tone}` is still visible as an unverifiable token.
 */
function literalText(node: ts.Node): string | undefined {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        return node.text
    }
    if (ts.isTemplateExpression(node)) {
        return [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join("")
    }
    return undefined
}

/**
 * Collect literals from a color-valued expression: direct strings and template
 * text, both conditional branches, and call arguments (a token may be passed
 * positionally to a color helper).
 */
function collectColorValueLiterals(node: ts.Node, literals: string[]): void {
    const text = literalText(node)
    if (text !== undefined) {
        if (text.length > 0) {
            literals.push(text)
        }
        return
    }
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) {
        collectColorValueLiterals(node.expression, literals)
        return
    }
    if (ts.isConditionalExpression(node)) {
        collectColorValueLiterals(node.whenTrue, literals)
        collectColorValueLiterals(node.whenFalse, literals)
        return
    }
    if (ts.isCallExpression(node)) {
        for (const argument of node.arguments) {
            collectColorValueLiterals(argument, literals)
        }
    }
}

/** Every literal the renderer can use as a color: color/fill/border values and status-* ink. */
function renderedColorLiterals(source: ts.SourceFile = parse("gui/render.ts")): string[] {
    const literals: string[] = []
    const visit = (node: ts.Node): void => {
        if (
            ts.isPropertyAssignment(node) &&
            ["color", "fill", "border"].includes(node.name.getText(source))
        ) {
            collectColorValueLiterals(node.initializer, literals)
        }
        const text = literalText(node)
        if (text !== undefined && text.startsWith("status-")) {
            literals.push(text)
        }
        ts.forEachChild(node, visit)
    }
    visit(source)
    return literals
}

function semanticTokens(): Set<string> {
    const alias = findTypeAlias("SemanticToken")
    assert.ok(ts.isUnionTypeNode(alias.type), "SemanticToken must be a union")
    const tokens = new Set<string>()
    for (const member of alias.type.types) {
        assert.ok(ts.isLiteralTypeNode(member), "SemanticToken members must be literal types")
        assert.ok(ts.isStringLiteral(member.literal), "SemanticToken members must be strings")
        tokens.add(member.literal.text)
    }
    return tokens
}

function assertRenderedColorsAreSemantic(source: ts.SourceFile = parse("gui/render.ts")): void {
    const tokens = semanticTokens()
    const literals = new Set(renderedColorLiterals(source))
    assert.ok(literals.size > 0, "the renderer must draw at least one semantic color")
    for (const literal of literals) {
        assert.ok(tokens.has(literal), `gui/render.ts renders unknown semantic token ${literal}`)
    }
}

function handlerEventFields(call: RenderCall, handler: string): string[] {
    const property = call.props.get(handler)
    assert.ok(property !== undefined && ts.isPropertyAssignment(property))
    const value = property.initializer
    assert.ok(ts.isArrowFunction(value) || ts.isFunctionExpression(value))
    const parameter = value.parameters[0]
    assert.ok(parameter?.type !== undefined)
    assert.ok(ts.isTypeLiteralNode(parameter.type) || ts.isTypeReferenceNode(parameter.type))
    const renderSource = parse("gui/render.ts")
    const members = ts.isTypeLiteralNode(parameter.type)
        ? parameter.type.members
        : findInterface(renderSource, parameter.type.typeName.getText(renderSource)).members
    return members.map((eventMember) => {
        assert.ok(ts.isPropertySignature(eventMember))
        assert.equal(eventMember.questionToken !== undefined, true)
        assert.equal(typeText(eventMember), "boolean")
        return eventMember.name.getText()
    })
}

const FACTORY_PROPS: Record<string, string> = {
    box: "UiBoxProps",
    row: "UiBoxProps",
    col: "UiBoxProps",
    text: "UiTextProps",
    badge: "UiBadgeProps",
    button: "UiButtonProps",
    switch: "UiSwitchProps",
    field: "UiFieldProps",
    progressBar: "UiProgressBarProps",
    collapsible: "UiCollapsibleProps",
}

test("host declarations document contract 1.22 and its published source", () => {
    const pluginHost = read("gui/host-plugin.d.ts")
    const uiHost = read("gui/host-ui.d.ts")
    for (const source of [pluginHost, uiHost]) {
        assert.match(source, /Contract: 1\.22/)
        assert.match(source, /opencode\.ai\/docs\/build\/plugins\/gui/)
        assert.match(source, /plugins\/opencode\.d\.ts|plugins\/types\/ui\.d\.ts/)
        assert.match(source, /tests\/gui-host-contract\.test\.ts/)
    }
    assert.match(pluginHost, /crates\/opencode-plugin-spec\/docs\/api\.md/)
})

test("every ui factory and prop the panel renders is declared for contract 1.22", () => {
    const calls = renderUiCalls()
    const factories = [...new Set(calls.map((call) => call.factory))].sort()
    assert.deepEqual(factories, Object.keys(FACTORY_PROPS).sort())

    const uiSource = parse("gui/host-ui.d.ts")
    const declaredFactories = [...ownMembers(uiSource, "UiLibrary").keys()].sort()
    assert.deepEqual(declaredFactories, factories)

    const hostSource = parse("gui/host-plugin.d.ts")
    for (const call of calls) {
        const interfaceName = FACTORY_PROPS[call.factory]
        assert.ok(interfaceName, `no props interface mapping for ui.${call.factory}`)
        const declared = allMembers(hostSource, interfaceName)
        for (const prop of call.props.keys()) {
            assert.ok(declared.has(prop), `ui.${call.factory} passes undeclared prop ${prop}`)
        }
        for (const [declaredName, declaredMember] of declared) {
            if (
                ts.isPropertySignature(declaredMember) &&
                declaredMember.questionToken === undefined
            ) {
                assert.ok(
                    call.props.has(declaredName),
                    `ui.${call.factory} omits required prop ${declaredName}`,
                )
            }
        }
    }
})

test("every color the renderer draws is a declared contract 1.22 semantic token", () => {
    assertRenderedColorsAreSemantic()
})

test("the color guard catches invalid tokens in call arguments and template text", () => {
    const source = read("gui/render.ts")
    const mutations = [
        source.replace('color: "text-base"', 'color: pickColor("text-bse")'),
        source.replace('color: "text-base"', "color: `status-warning-strong`"),
    ]
    for (const mutated of mutations) {
        assert.notEqual(mutated, source, "the mutation must change gui/render.ts")
        assert.throws(
            () => assertRenderedColorsAreSemantic(parseText("gui/render.ts", mutated)),
            /unknown semantic token/,
        )
    }
})

test("switch and collapsible handler payloads match the contract UiEvent fields", () => {
    const calls = renderUiCalls()
    const switchCall = calls.find((call) => call.factory === "switch")
    assert.ok(switchCall)
    const toggleCall = calls.find((call) => call.factory === "collapsible")
    assert.ok(toggleCall)
    assert.deepEqual(handlerEventFields(switchCall, "onChange"), ["checked"])
    assert.deepEqual(handlerEventFields(toggleCall, "onToggle"), ["open"])

    const hostSource = parse("gui/host-plugin.d.ts")
    for (const field of ["checked", "open"]) {
        const eventMember = member(hostSource, "UiEvent", field)
        assert.ok(ts.isPropertySignature(eventMember))
        assert.equal(eventMember.questionToken !== undefined, true)
        assert.equal(typeText(eventMember), "boolean")
    }
    assert.equal(typeText(member(hostSource, "UiSwitchProps", "onChange")), "UiHandler")
    assert.equal(typeText(member(hostSource, "UiCollapsibleProps", "onToggle")), "UiHandler")

    const renderSource = read("gui/render.ts")
    assert.match(renderSource, /event\.checked === true/)
    assert.match(renderSource, /event\.open === true/)
})

test("session, service and contribution shapes match the published host contract", () => {
    const hostSource = parse("gui/host-plugin.d.ts")

    for (const field of ["id", "serverId", "directory"]) {
        const sessionMember = member(hostSource, "Session", field)
        assert.ok(ts.isPropertySignature(sessionMember))
        assert.equal(sessionMember.questionToken, undefined)
        assert.equal(typeText(sessionMember), "string")
    }
    const agent = member(hostSource, "Session", "agent")
    assert.ok(ts.isPropertySignature(agent))
    assert.notEqual(agent.questionToken, undefined)

    const get = member(hostSource, "SessionsService", "Get")
    assert.ok(ts.isMethodSignature(get))
    assert.equal(get.parameters.length, 2)
    assert.equal(get.parameters[0]?.type?.getText(), "string")
    assert.notEqual(get.parameters[1]?.questionToken, undefined)
    assert.equal(typeText(get), "Session | null")
    const routed = member(hostSource, "SessionsService", "Routed")
    assert.ok(ts.isMethodSignature(routed))
    assert.equal(typeText(routed), "Session | null")
    assert.equal(
        typeText(member(hostSource, "SessionsService", "RoutedChanged")),
        "Signal<[Session | undefined]>",
    )

    assert.equal(typeText(member(hostSource, "ServerService", "IsLive")), "boolean")
    assert.equal(typeText(member(hostSource, "ServerService", "Connected")), "Signal<[boolean]>")
    const rpc = member(hostSource, "ServerService", "RpcAsync")
    assert.ok(ts.isMethodSignature(rpc))
    assert.equal(rpc.parameters.length, 4)
    assert.match(typeText(rpc), /^Promise<ServerResponse<T>>$/)

    const openPanel = member(hostSource, "LayoutService", "OpenPanel")
    assert.ok(ts.isMethodSignature(openPanel))
    assert.equal(openPanel.parameters.length, 2)
    assert.equal(openPanel.parameters[0]?.type?.getText(), "string")
    assert.notEqual(openPanel.parameters[1]?.questionToken, undefined)
    assert.equal(typeText(openPanel), "void")
    assert.equal(typeText(member(hostSource, "SystemService", "Now")), "number")

    const context = findInterface(hostSource, "WindowContext")
    const contextMethods = context.members
        .filter((candidate): candidate is ts.MethodSignature => ts.isMethodSignature(candidate))
        .map((candidate) => candidate.name.getText(hostSource))
    for (const expected of ["CreateSignal", "AddPanel", "AddCommand"]) {
        assert.ok(contextMethods.includes(expected), `WindowContext.${expected} is missing`)
    }
    const serviceNames = methodSignatures(hostSource, "WindowContext", "GetService").map(
        (signature) => signature.parameters[0]?.type?.getText(),
    )
    assert.deepEqual(serviceNames.sort(), ['"Layout"', '"Server"', '"Sessions"', '"System"'])

    const panelRender = member(hostSource, "PanelSpec", "render")
    assert.equal(
        typeText(panelRender),
        "(view: View, props: PanelProps) => UiNode | null | undefined",
    )
    const focus = member(hostSource, "PanelSpec", "onFocus")
    assert.ok(ts.isPropertySignature(focus))
    assert.notEqual(focus.questionToken, undefined)
    for (const field of ["sessionId", "directory", "width", "height"]) {
        const panelMember = member(hostSource, "PanelProps", field)
        assert.ok(ts.isPropertySignature(panelMember))
        assert.equal(panelMember.questionToken, undefined)
        const expectedType = field === "sessionId" || field === "directory" ? "string" : "number"
        assert.equal(typeText(panelMember), expectedType)
    }
    assert.equal(typeText(member(hostSource, "PanelProps", "active")), "boolean")
    assert.equal(typeText(member(hostSource, "PanelProps", "placement")), '"side" | "mobile"')

    assert.equal(typeText(member(hostSource, "CommandSpec", "run")), "(input?: string) => any")
    assert.equal(typeText(member(hostSource, "CommandSlash", "arguments")), "boolean")
    assert.equal(typeText(member(hostSource, "PluginLibrary", "contract")), "string")
    const createEditor = member(hostSource, "WindowContext", "CreateEditor")
    assert.ok(ts.isMethodSignature(createEditor))
    assert.equal(typeText(createEditor), "Editor")
    assert.equal(typeText(member(hostSource, "UiFieldProps", "editor")), "Editor")
    assert.equal(typeText(member(hostSource, "Editor", "Changed")), "Signal<[string]>")
    assert.ok(ts.isMethodSignature(member(hostSource, "PluginLibrary", "defineWindow")))
    assert.equal(typeText(member(hostSource, "View", "dark")), "boolean")
    assert.equal(typeText(member(hostSource, "View", "reducedMotion")), "boolean")
    assert.ok(ts.isMethodSignature(member(hostSource, "View", "Memo")))
    assert.equal(typeText(member(hostSource, "UiNode", "__opencodeBrand")), '"UiNode"')
})

test("composition root uses the declared Session and PanelProps surfaces", () => {
    const init = read("gui/init.ts")
    assert.match(init, /session\.serverId/)
    assert.match(init, /session\.directory/)
    assert.match(init, /session\.id/)
    assert.match(init, /Session \| null \| undefined/)
    assert.match(init, /props: PanelProps/)
    assert.equal(init.includes("interface SessionLike"), false)
    assert.match(init, /ui as unknown as GuiUi/)
})

test("README records the verified host contract and its remaining caveat", () => {
    const readme = read("README.md").replace(/\s+/g, " ")
    for (const expected of [
        "Desktop host contract",
        "Contract `1.22`",
        "opencode-plugin-spec/docs/api.md",
        "plugins/opencode.d.ts",
        "plugins/types/ui.d.ts",
        "tests/gui-host-contract.test.ts",
        "do not install `@opencode/ui` or run a Desktop 1.22 host",
        "source-level against the published contract",
    ]) {
        assert.ok(readme.includes(expected), `README missing ${expected}`)
    }
})
