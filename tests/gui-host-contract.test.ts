import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import ts from "typescript"
import {
    assertAgentlessRefreshIdleState,
    assertAgentlessRefreshState,
    assertVisibleRefreshState,
    agentlessRefreshState,
    isAgentlessRefreshIdle,
    isAgentlessRefreshLoading,
    isRefreshComplete,
    isRefreshLoading,
    isVisibleRefreshLoading,
    refreshLoadingState,
} from "../scripts/visual/desktop-dcp.e2e.mjs"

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
    node: ts.CallExpression
    parents: RenderCall[]
}

function renderUiCalls(sourceFile: ts.SourceFile = parse("gui/render.ts")): RenderCall[] {
    const source = sourceFile
    const calls: RenderCall[] = []
    const stack: RenderCall[] = []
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
            const call: RenderCall = { factory, props, node, parents: [...stack] }
            calls.push(call)
            stack.push(call)
            ts.forEachChild(node, visit)
            stack.pop()
            return
        }
        ts.forEachChild(node, visit)
    }
    visit(source)
    return calls
}

function propValue(call: RenderCall, name: string): unknown {
    const value = optionalPropValue(call, name)
    assert.notEqual(value, undefined, `ui.${call.factory} is missing prop ${name}`)
    return value
}

function optionalPropValue(call: RenderCall, name: string): unknown {
    const property = call.props.get(name)
    if (property === undefined) {
        return undefined
    }
    if (ts.isShorthandPropertyAssignment(property) || ts.isMethodDeclaration(property)) {
        return "<expression>"
    }
    assert.ok(ts.isPropertyAssignment(property), `ui.${call.factory}.${name} must be a property`)
    const initializer = property.initializer
    if (ts.isStringLiteral(initializer) || ts.isNoSubstitutionTemplateLiteral(initializer)) {
        return initializer.text
    }
    if (ts.isNumericLiteral(initializer)) {
        return Number(initializer.text)
    }
    if (initializer.kind === ts.SyntaxKind.TrueKeyword) {
        return true
    }
    if (initializer.kind === ts.SyntaxKind.FalseKeyword) {
        return false
    }
    return "<expression>"
}

function directTextCalls(call: RenderCall): RenderCall[] {
    const childrenArgument = call.node.arguments[1]
    if (childrenArgument === undefined) {
        return []
    }
    const source = call.node.getSourceFile()
    const found: RenderCall[] = []
    const visit = (node: ts.Node): void => {
        if (
            ts.isCallExpression(node) &&
            ts.isPropertyAccessExpression(node.expression) &&
            ts.isIdentifier(node.expression.expression) &&
            node.expression.expression.text === "ui" &&
            node.expression.name.text === "text"
        ) {
            const match = renderUiCalls(source).find((candidate) => candidate.node === node)
            assert.ok(match, "text call must be discoverable")
            found.push(match)
            return
        }
        ts.forEachChild(node, visit)
    }
    visit(childrenArgument)
    return found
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

function renderSource(text: string = read("gui/render.ts")): ts.SourceFile {
    return parseText("gui/render.ts", text)
}

function assertBetweenRowsAllowShrink(text: string = read("gui/render.ts")): void {
    for (const call of renderUiCalls(renderSource(text))) {
        if (call.factory !== "row" || optionalPropValue(call, "justify") !== "between") {
            continue
        }
        for (const child of directTextCalls(call)) {
            assert.equal(
                optionalPropValue(child, "shrink"),
                true,
                "justify-between text must shrink",
            )
            assert.equal(optionalPropValue(child, "minW"), 0, "justify-between text needs minW 0")
            assert.equal(
                optionalPropValue(child, "noWrap"),
                true,
                "justify-between text must stay on one line",
            )
            assert.equal(
                optionalPropValue(child, "truncate"),
                true,
                "justify-between text must truncate",
            )
        }
    }
}

function assertWrappedCopySpansCards(text: string = read("gui/render.ts")): void {
    for (const call of renderUiCalls(renderSource(text))) {
        if (call.factory !== "text" || optionalPropValue(call, "wrap") !== true) {
            continue
        }
        assert.equal(
            optionalPropValue(call, "w"),
            "full",
            "wrapped copy must declare w:full inside its card",
        )
    }
}

function callsInsideFunction(text: string, name: string): RenderCall[] {
    const source = renderSource(text)
    let found: ts.FunctionDeclaration | undefined
    const visit = (node: ts.Node): void => {
        if (found === undefined && ts.isFunctionDeclaration(node) && node.name?.text === name) {
            found = node
        }
        ts.forEachChild(node, visit)
    }
    visit(source)
    assert.ok(found, `function ${name} is missing`)
    const declaration = found!
    return renderUiCalls(source).filter(
        (call) =>
            call.node.getStart(source) >= declaration.getStart(source) &&
            call.node.end <= declaration.end,
    )
}

function assertHeaderTextTruncates(text: string = read("gui/render.ts")): void {
    const texts = callsInsideFunction(text, "renderHeader").filter(
        (call) => call.factory === "text",
    )
    assert.ok(texts.length >= 2, "the header renders its title and secondary version")
    for (const call of texts) {
        assert.equal(optionalPropValue(call, "shrink"), true, "header text must shrink")
        assert.equal(optionalPropValue(call, "minW"), 0, "header text needs minW 0")
        assert.equal(optionalPropValue(call, "noWrap"), true, "header text stays on one line")
        assert.equal(optionalPropValue(call, "truncate"), true, "header text must truncate")
    }
}

function functionsIn(source: ts.SourceFile): ts.FunctionDeclaration[] {
    const functions: ts.FunctionDeclaration[] = []
    const visit = (node: ts.Node): void => {
        if (ts.isFunctionDeclaration(node) && node.name !== undefined) {
            functions.push(node)
        }
        ts.forEachChild(node, visit)
    }
    visit(source)
    return functions
}

function functionNamed(source: ts.SourceFile, name: string): ts.FunctionDeclaration {
    const found = functionsIn(source).find((candidate) => candidate.name?.text === name)
    assert.ok(found, `function ${name} is missing`)
    return found!
}

function assertProgressBarsLiveInCards(text: string = read("gui/render.ts")): void {
    const source = renderSource(text)
    const calls = renderUiCalls(source)
    const bars = calls.filter((call) => call.factory === "progressBar")
    assert.ok(bars.length > 0, "the panel renders progress bars")
    const functions = functionsIn(source)
    const cardKey = (call: RenderCall): string | undefined => {
        if (call.factory !== "col") {
            return undefined
        }
        const key = optionalPropValue(call, "key")
        return typeof key === "string" && key.endsWith("-card") ? key : undefined
    }
    const contextCard = calls.find((call) => cardKey(call) === "context-card")
    for (const bar of bars) {
        const owner = functions.find(
            (candidate) =>
                bar.node.getStart(source) >= candidate.getStart(source) &&
                bar.node.end <= candidate.end,
        )
        assert.ok(owner?.name, "a progress row must live inside a named render function")
        if (owner.name!.text === "renderBar") {
            assert.ok(
                contextCard !== undefined,
                "the context bars must be wrapped by the context card",
            )
            continue
        }
        const inside = calls.some(
            (call) =>
                cardKey(call) !== undefined &&
                call.node.getStart(source) >= owner.getStart(source) &&
                call.node.end <= owner.end,
        )
        assert.ok(inside, "a progress row must live inside a keyed card")
    }
}

function assertCardsContainChildren(text: string = read("gui/render.ts")): void {
    const calls = renderUiCalls(renderSource(text))
    const cards = calls.filter((call) => {
        const key = optionalPropValue(call, "key")
        return (
            call.factory === "col" && typeof key === "string" && (key as string).endsWith("-card")
        )
    })
    const boxCards = calls.filter((call) => {
        const key = optionalPropValue(call, "key")
        return (
            call.factory === "box" && typeof key === "string" && (key as string).endsWith("-card")
        )
    })
    assert.equal(
        boxCards.length,
        0,
        "cards must declare ui.col so children stack vertically; a ui.box root does not guarantee a vertical stack",
    )
    assert.ok(cards.length >= 4, "the panel renders its context, stats, manual and OOB cards")
    for (const card of cards) {
        assert.equal(optionalPropValue(card, "w"), "full", "cards span the panel width")
        assert.equal(optionalPropValue(card, "minW"), 0, "a card child cannot force overflow")
        assert.equal(optionalPropValue(card, "shrink"), true, "cards shrink with the panel")
    }
}

function assertPanelClipsHorizontally(text: string = read("gui/render.ts")): void {
    const panel = renderUiCalls(renderSource(text)).find(
        (call) => call.factory === "col" && optionalPropValue(call, "key") === "dcp-panel",
    )
    assert.ok(panel, "the panel root is missing")
    assert.equal(optionalPropValue(panel, "w"), "full")
    assert.equal(optionalPropValue(panel, "h"), "full")
    assert.equal(optionalPropValue(panel, "minW"), 0, "the panel must allow children to shrink")
    assert.equal(optionalPropValue(panel, "shrink"), true, "the panel must not force its width")
    assert.equal(optionalPropValue(panel, "scrollY"), true, "the panel scrolls vertically")
    assert.equal(
        optionalPropValue(panel, "scrollX"),
        undefined,
        "the panel is not a horizontal clip",
    )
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

test("layout and text declarations expose the contract 1.22 containment props", () => {
    const hostSource = parse("gui/host-plugin.d.ts")
    const expected: Array<[string, string, string]> = [
        ["UiLayoutProps", "grow", "number"],
        ["UiLayoutProps", "shrink", "boolean"],
        ["UiLayoutProps", "minW", "number"],
        ["UiLayoutProps", "maxW", "number"],
        ["UiLayoutProps", "minH", "number"],
        ["UiLayoutProps", "maxH", "number"],
        ["UiTextProps", "noWrap", "boolean"],
        ["UiTextProps", "truncate", "boolean"],
        ["UiTextProps", "maxLines", "number"],
    ]
    for (const [interfaceName, name, type] of expected) {
        const declared = member(hostSource, interfaceName, name)
        assert.ok(ts.isPropertySignature(declared))
        assert.notEqual(declared.questionToken, undefined, `${interfaceName}.${name} is optional`)
        assert.equal(typeText(declared), type)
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

test("layer C AST guard rejects unshrinkable justify-between text", () => {
    const source = read("gui/render.ts")
    assert.doesNotThrow(() => assertBetweenRowsAllowShrink(source))
    const mutated = source.replace(/shrink: true,(\s*)noWrap: true/, "noWrap: true")
    assert.notEqual(mutated, source, "the mutation must remove a row text shrink")
    assert.throws(() => assertBetweenRowsAllowShrink(mutated), /justify-between text must shrink/)
})

test("layer C AST guard rejects wrapped copy without an explicit full width", () => {
    const source = read("gui/render.ts")
    assert.doesNotThrow(() => assertWrappedCopySpansCards(source))
    const mutated = source.replace('w: "full", ', "")
    assert.notEqual(mutated, source, "the mutation must remove a wrapped text width")
    assert.throws(() => assertWrappedCopySpansCards(mutated), /wrapped copy must declare w:full/)
})

test("layer C AST guard rejects header text without shrink and truncate", () => {
    const source = read("gui/render.ts")
    assert.doesNotThrow(() => assertHeaderTextTruncates(source))
    const mutated = source.replace(
        'size: 16,\n            weight: "bold",\n            color: "text-strong",\n            minW: 0,\n            shrink: true,\n            noWrap: true,\n            truncate: true,',
        'size: 16,\n            weight: "bold",\n            color: "text-strong",',
    )
    assert.notEqual(mutated, source, "the mutation must remove the header containment props")
    assert.throws(() => assertHeaderTextTruncates(mutated), /header text must shrink/)
})

test("layer C AST guard rejects progress rows outside cards", () => {
    const source = read("gui/render.ts")
    assert.doesNotThrow(() => assertProgressBarsLiveInCards(source))
    const mutated = source.replace('key: "context-card"', 'key: "context-box"')
    assert.notEqual(mutated, source, "the mutation must remove the context card key")
    assert.throws(() => assertProgressBarsLiveInCards(mutated), /progress row|context card/)
})

test("layer C AST guard requires cards and the panel to contain horizontal overflow", () => {
    const source = read("gui/render.ts")
    assert.doesNotThrow(() => assertCardsContainChildren(source))
    assert.doesNotThrow(() => assertPanelClipsHorizontally(source))
    const cardMutation = source.replace(
        'key: "session-stats-card",\n            w: "full",\n            minW: 0,\n            shrink: true,',
        'key: "session-stats-card",\n            w: "full",',
    )
    assert.notEqual(cardMutation, source, "the mutation must remove card containment")
    assert.throws(
        () => assertCardsContainChildren(cardMutation),
        /a card child cannot force overflow/,
    )
    const boxMutation = source.replace(
        'return ui.col(\n        {\n            key: "context-card",',
        'return ui.box(\n        {\n            key: "context-card",',
    )
    assert.notEqual(boxMutation, source, "the mutation must make a card a row box")
    assert.throws(() => assertCardsContainChildren(boxMutation), /cards must declare ui\.col/)
    const panelMutation = source.replace(
        'key: "dcp-panel",\n            w: "full",\n            h: "full",\n            minW: 0,\n            shrink: true,',
        'key: "dcp-panel",\n            w: "full",\n            h: "full",',
    )
    assert.notEqual(panelMutation, source, "the mutation must remove panel containment")
    assert.throws(
        () => assertPanelClipsHorizontally(panelMutation),
        /the panel must allow children to shrink/,
    )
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

test("window setup reads only the globals the Desktop plugin sandbox exposes", () => {
    const init = read("gui/init.ts")
    assert.doesNotMatch(
        init,
        /globalThis\s*\./,
        "the plugin sandbox exposes console but not globalThis",
    )
    assert.match(init, /console,/)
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

type HarnessElement = {
    path: string
    key: string | null
    role: string
    label: string | null
    text: string | null
    disabled: boolean
    rect: [number, number, number, number]
}

const REFRESH_SESSION = "ses_refresh_loading"
const REFRESH_PANEL_PATH = `root/${REFRESH_SESSION}/js:dcp:panel:main`

function refreshTree(
    options: {
        loading?: boolean
        loadingRect?: [number, number, number, number]
        refreshDisabled?: boolean
        contextCard?: boolean
    } = {},
) {
    const elements: HarnessElement[] = [
        {
            path: REFRESH_PANEL_PATH,
            key: "dcp-panel",
            role: "panel",
            label: null,
            text: null,
            disabled: false,
            rect: [100, 100, 400, 300],
        },
        {
            path: `${REFRESH_PANEL_PATH}/refresh`,
            key: "label",
            role: "button",
            label: "Refresh",
            text: "Refresh",
            disabled: options.refreshDisabled ?? false,
            rect: [350, 115, 80, 24],
        },
    ]
    if (options.contextCard ?? true) {
        elements.push({
            path: `${REFRESH_PANEL_PATH}/context-card`,
            key: "context-card",
            role: "group",
            label: null,
            text: null,
            disabled: false,
            rect: [120, 150, 200, 100],
        })
    }
    if (options.loading) {
        elements.push({
            path: `${REFRESH_PANEL_PATH}/oob-card/#2`,
            key: null,
            role: "text",
            label: null,
            text: "Refreshing DCP stats…",
            disabled: false,
            rect: options.loadingRect ?? [130, 200, 200, 14],
        })
    }
    return { elements, revision: 1, viewport: [1000, 800] }
}

test("refresh loading predicate rejects the stale Context card and requires a loading state", () => {
    const dataOnly = refreshTree({ contextCard: true })
    assert.equal(isRefreshLoading(dataOnly, REFRESH_SESSION), false)
    assert.equal(isVisibleRefreshLoading(dataOnly, REFRESH_SESSION), false)
    assert.equal(isRefreshComplete(dataOnly, REFRESH_SESSION), true)

    const loading = refreshTree({ loading: true, refreshDisabled: true })
    assert.equal(isRefreshLoading(loading, REFRESH_SESSION), true)
    assert.equal(isVisibleRefreshLoading(loading, REFRESH_SESSION), true)
    assert.equal(isRefreshComplete(loading, REFRESH_SESSION), false)

    const loadingWithEnabledRefresh = refreshTree({ loading: true, refreshDisabled: false })
    assert.equal(isRefreshLoading(loadingWithEnabledRefresh, REFRESH_SESSION), false)
    assert.throws(
        () => assertVisibleRefreshState(loadingWithEnabledRefresh, REFRESH_SESSION),
        /Refresh button must be disabled/,
    )
})

test("refresh loading capture assertions require the indicator inside the panel", () => {
    const visible = refreshTree({ loading: true, refreshDisabled: true })
    assert.deepEqual(assertVisibleRefreshState(visible, REFRESH_SESSION), {
        loadingVisible: true,
        loadingText: "Refreshing DCP stats…",
        refreshDisabled: true,
    })
    assert.equal(refreshLoadingState(visible, REFRESH_SESSION).visible, true)

    const clipped = refreshTree({
        loading: true,
        loadingRect: [130, 700, 200, 14],
        refreshDisabled: true,
    })
    assert.equal(isRefreshLoading(clipped, REFRESH_SESSION), true)
    assert.equal(isVisibleRefreshLoading(clipped, REFRESH_SESSION), false)
    assert.throws(
        () => assertVisibleRefreshState(clipped, REFRESH_SESSION),
        /clipped outside the panel/,
    )

    const missing = refreshTree({ refreshDisabled: true })
    assert.throws(
        () => assertVisibleRefreshState(missing, REFRESH_SESSION),
        /loading indicator .* is missing/,
    )
})

test("visual harness captures the visible Refresh loading state before scrolling to the top", () => {
    const source = read("scripts/visual/desktop-dcp.e2e.mjs")
    assert.doesNotMatch(
        source,
        /findElement\(elements,\s*\{\s*key:\s*"panel-loading"\s*\}\)\s*\|\|/,
        "the refresh predicate must not fall back to an already-present tree element",
    )
    assert.match(source, /isRefreshLoading\(tree,\s*session\.id\)/)
    assert.match(
        source,
        /scrollCardIntoView\(context,\s*session\.id,\s*"oob-card"\)[\s\S]*?assertVisibleRefreshState\(tree,\s*session\.id\)/,
    )
})

test("agentless refresh states require a visible warning and the real Refresh transition", () => {
    const agentlessTree = (
        options: {
            warning?: boolean
            loading?: boolean
            refreshDisabled?: boolean
            warningRect?: [number, number, number, number]
            refreshRect?: [number, number, number, number]
        } = {},
    ) => {
        const elements: HarnessElement[] = [
            {
                path: REFRESH_PANEL_PATH,
                key: "dcp-panel",
                role: "panel",
                label: null,
                text: null,
                disabled: false,
                rect: [100, 100, 400, 300],
            },
            {
                path: `${REFRESH_PANEL_PATH}/refresh`,
                key: "label",
                role: "button",
                label: "Refresh",
                text: "Refresh",
                disabled: options.refreshDisabled ?? false,
                rect: options.refreshRect ?? [350, 115, 80, 24],
            },
        ]
        if (options.warning ?? true) {
            elements.push({
                path: `${REFRESH_PANEL_PATH}/agent-warning`,
                key: "agent-warning",
                role: "group",
                label: null,
                text: "No agent selected for this session.",
                disabled: false,
                rect: options.warningRect ?? [120, 130, 200, 60],
            })
        }
        if (options.loading) {
            elements.push({
                path: `${REFRESH_PANEL_PATH}/oob-card/#2`,
                key: null,
                role: "text",
                label: null,
                text: "Refreshing DCP stats…",
                disabled: false,
                rect: [130, 200, 200, 14],
            })
        }
        return { elements, revision: 1, viewport: [1000, 800] }
    }

    assert.equal(isAgentlessRefreshIdle(agentlessTree(), REFRESH_SESSION), true)
    assert.equal(isAgentlessRefreshIdle(agentlessTree({ warning: false }), REFRESH_SESSION), false)
    assert.equal(isAgentlessRefreshIdle(agentlessTree({ loading: true }), REFRESH_SESSION), false)
    assert.equal(
        isAgentlessRefreshIdle(agentlessTree({ refreshDisabled: true }), REFRESH_SESSION),
        false,
    )
    assert.equal(isAgentlessRefreshIdle(agentlessTree(), "ses_other"), false)

    assert.equal(
        isAgentlessRefreshLoading(agentlessTree({ refreshDisabled: true }), REFRESH_SESSION),
        true,
    )
    assert.equal(isAgentlessRefreshLoading(agentlessTree(), REFRESH_SESSION), false)
    assert.equal(
        isAgentlessRefreshLoading(
            agentlessTree({ warning: false, refreshDisabled: true }),
            REFRESH_SESSION,
        ),
        false,
    )
    assert.equal(
        agentlessRefreshState(agentlessTree({ refreshDisabled: true }), REFRESH_SESSION)
            .refreshDisabled,
        true,
    )
    assert.deepEqual(
        assertAgentlessRefreshState(agentlessTree({ refreshDisabled: true }), REFRESH_SESSION),
        { agentWarningVisible: true, refreshDisabled: true },
    )
    assert.deepEqual(assertAgentlessRefreshIdleState(agentlessTree(), REFRESH_SESSION), {
        agentWarningVisible: true,
        refreshEnabled: true,
    })
    assert.throws(
        () => assertAgentlessRefreshState(agentlessTree(), REFRESH_SESSION),
        /Refresh button must be disabled/,
    )
    assert.throws(
        () =>
            assertAgentlessRefreshState(
                agentlessTree({ refreshDisabled: true, warning: false }),
                REFRESH_SESSION,
            ),
        /no missing-agent warning/,
    )
    assert.throws(
        () =>
            assertAgentlessRefreshState(
                agentlessTree({
                    refreshDisabled: true,
                    warningRect: [120, 390, 200, 60],
                }),
                REFRESH_SESSION,
            ),
        /warning is clipped outside the panel/,
    )
    assert.throws(
        () =>
            assertAgentlessRefreshState(
                agentlessTree({
                    refreshDisabled: true,
                    refreshRect: [600, 115, 80, 24],
                }),
                REFRESH_SESSION,
            ),
        /Refresh button is clipped outside the panel/,
    )
    assert.throws(
        () =>
            assertAgentlessRefreshIdleState(
                agentlessTree({ refreshDisabled: true }),
                REFRESH_SESSION,
            ),
        /Refresh must be enabled/,
    )
    assert.throws(
        () => assertAgentlessRefreshIdleState(agentlessTree({ loading: true }), REFRESH_SESSION),
        /still shows the refresh loading indicator/,
    )

    const source = read("scripts/visual/desktop-dcp.e2e.mjs")
    assert.match(source, /isAgentlessRefreshIdle\(tree,\s*agentless\.id\)/)
    assert.match(source, /isAgentlessRefreshLoading\(tree,\s*agentless\.id\)/)
    assert.match(
        source,
        /click\(inspector,\s*warnedCapture\.tree\.elements,\s*\{\s*text:\s*"Refresh"\s*\}\)[\s\S]*?isAgentlessRefreshLoading\(tree,\s*agentless\.id\)[\s\S]*?"refresh-loading"[\s\S]*?assertAgentlessRefreshState\(tree,\s*agentless\.id\)[\s\S]*?isAgentlessRefreshIdle\(tree,\s*agentless\.id\)[\s\S]*?"refocus"[\s\S]*?assertAgentlessRefreshIdleState\(tree,\s*agentless\.id\)/,
    )
    assert.match(
        source,
        /readFileSync\(loadingCapture\.png\)\.equals\(readFileSync\(warnedCapture\.png\)\)/,
    )
    assert.match(
        source,
        /readFileSync\(loadingCapture\.png\)\.equals\(readFileSync\(refocusCapture\.png\)\)/,
    )
})

test("visual harness README pins the assigned Ubuntu VM and rules out QEMU and host captures", () => {
    const readme = read("tests/visual/README.md").replace(/\s+/g, " ")
    for (const expected of [
        "TestVM-Ubuntu26Arm-Clone-dcp",
        "Do not use any other virtual machine, do not use QEMU",
        "host screenshots or host-window captures",
        "historical `555b076`",
        "historical `e0ca142`",
        "19-capture 768/1128 matrix",
        "tests/visual/artifacts/7db4ce9caf00e48b3eaa6b8625d1d66dabce90f4/layer-b/",
        "Refreshing DCP stats…",
        "remains present in the tree",
        "visibly captured in that extra `oob-banner` frame",
        "chat-switch `refresh-loading` frames",
    ]) {
        assert.ok(readme.includes(expected), `tests/visual/README.md missing ${expected}`)
    }
    assert.equal(/\bParallels or QEMU\b/.test(readme), false)
})
