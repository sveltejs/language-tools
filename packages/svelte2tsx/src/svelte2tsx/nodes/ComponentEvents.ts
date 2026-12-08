import type ts from 'typescript';
import type { TsFacade } from '../../facade';
import { EventHandler } from './event-handler';
import {
    getVariableAtTopLevel,
    getLastLeadingDoc,
    isInterfaceOrTypeDeclaration
} from '../utils/tsAst';
import MagicString from 'magic-string';
import { mapCopy, SpanMapGenerator } from '../../utils/spanMap';
import type { HoistableInterfaces } from './HoistableInterfaces';

export function is$$EventsDeclaration(
    ts: TsFacade,
    node: ts.Node
): node is ts.TypeAliasDeclaration | ts.InterfaceDeclaration {
    return isInterfaceOrTypeDeclaration(ts, node) && node.name.text === '$$Events';
}

/**
 * This class accumulates all events that are dispatched from the component.
 * It also tracks bubbled/forwarded events.
 *
 * It can not track events which are not fired through a variable
 * which was not instantiated within the component with `createEventDispatcher`.
 * This means that event dispatchers which are defined outside of the component and then imported do not get picked up.
 *
 * The logic is as follows:
 * - If there exists a ComponentEvents interface definition, use that and skip the rest
 * - Else first try to find the `createEventDispatcher` import
 * - If it exists, try to find the variables where `createEventDispatcher()` is assigned to
 * - For each variable found, try to find out if it's typed.
 *   - If yes, extract the event names and the event types from it
 *   - If no, track all invocations of it to get the event names
 */
export class ComponentEvents {
    private componentEventsInterface: ComponentEventsFromInterface;
    private componentEventsFromEventsMap: ComponentEventsFromEventsMap;

    private get eventsClass() {
        return this.componentEventsInterface.isPresent()
            ? this.componentEventsInterface
            : this.componentEventsFromEventsMap;
    }

    constructor(
        ts: TsFacade,
        eventHandler: EventHandler,
        private strictEvents: boolean,
        private str: MagicString
    ) {
        this.componentEventsInterface = new ComponentEventsFromInterface(ts);
        this.componentEventsFromEventsMap = new ComponentEventsFromEventsMap(ts, eventHandler);
    }

    /**
     * Collect state and create the API which will be part
     * of the return object of the `svelte2tsx` function.
     */
    createAPI() {
        const entries: Array<{ name: string; type: string; doc?: string }> = [];

        const iterableEntries = this.eventsClass.events.entries();
        for (const entry of iterableEntries) {
            entries.push({ name: entry[0], ...entry[1] });
        }

        return {
            getAll(): Array<{ name: string; type?: string; doc?: string }> {
                return entries;
            }
        };
    }

    toDefString(): string {
        return this.eventsClass.toDefString();
    }

    registerPublicTypes(hoistableInterfaces: HoistableInterfaces, allowedGenerics: string[]): void {
        if (!this.componentEventsInterface.isPresent()) {
            this.componentEventsFromEventsMap.registerPublicTypes(
                hoistableInterfaces,
                allowedGenerics
            );
        }
    }

    toTypeString(
        hoistableInterfaces: HoistableInterfaces,
        isRunesMode: boolean,
        allowedGenerics: string[]
    ): string | undefined {
        if (this.componentEventsInterface.isPresent()) {
            return undefined;
        }
        return this.componentEventsFromEventsMap.toTypeString(
            hoistableInterfaces,
            this.hasStrictEvents() || isRunesMode,
            allowedGenerics
        );
    }

    setComponentEventsInterface(
        node: ts.InterfaceDeclaration | ts.TypeAliasDeclaration,
        astOffset: number
    ): void {
        this.componentEventsInterface.setComponentEventsInterface(node, this.str, astOffset);
    }

    hasEvents(): boolean {
        return this.eventsClass.events.size > 0;
    }

    hasStrictEvents(): boolean {
        return this.componentEventsInterface.isPresent() || this.strictEvents;
    }

    checkIfImportIsEventDispatcher(node: ts.ImportDeclaration): void {
        this.componentEventsFromEventsMap.checkIfImportIsEventDispatcher(node);
        this.componentEventsInterface.checkIfImportIsEventDispatcher(node);
    }

    checkIfIsStringLiteralDeclaration(node: ts.VariableDeclaration): void {
        this.componentEventsFromEventsMap.checkIfIsStringLiteralDeclaration(node);
    }

    /**
     * `astOffset` and `spanMapGenerator`: in declaration mode, the copy of the dispatcher's type
     * argument in the events type maps to it
     */
    checkIfDeclarationInstantiatedEventDispatcher(
        node: ts.VariableDeclaration,
        astOffset = 0,
        spanMapGenerator?: SpanMapGenerator
    ): void {
        this.componentEventsFromEventsMap.checkIfDeclarationInstantiatedEventDispatcher(
            node,
            astOffset,
            spanMapGenerator
        );
        this.componentEventsInterface.checkIfDeclarationInstantiatedEventDispatcher(node);
    }

    checkIfCallExpressionIsDispatch(node: ts.CallExpression): void {
        this.componentEventsFromEventsMap.checkIfCallExpressionIsDispatch(node);
    }
}

class ComponentEventsFromInterface {
    events = new Map<string, { type: string; doc?: string }>();
    private eventDispatcherImport = '';
    private str?: MagicString;
    private astOffset?: number;

    constructor(private readonly ts: TsFacade) {}

    setComponentEventsInterface(
        node: ts.InterfaceDeclaration | ts.TypeAliasDeclaration,
        str: MagicString,
        astOffset: number
    ) {
        this.str = str;
        this.astOffset = astOffset;
        this.events = this.extractEvents(node);
    }

    checkIfImportIsEventDispatcher(node: ts.ImportDeclaration) {
        if (this.eventDispatcherImport) {
            return;
        }
        this.eventDispatcherImport = checkIfImportIsEventDispatcher(this.ts, node);
    }

    checkIfDeclarationInstantiatedEventDispatcher(node: ts.VariableDeclaration) {
        if (!this.isPresent()) {
            return;
        }
        const result = checkIfDeclarationInstantiatedEventDispatcher(
            this.ts,
            node,
            this.eventDispatcherImport
        );
        if (!result) {
            return;
        }

        const { dispatcherTyping, dispatcherCreationExpr } = result;

        if (!dispatcherTyping) {
            this.str.prependLeft(
                dispatcherCreationExpr.expression.getEnd() + this.astOffset,
                '<__sveltets_2_CustomEvents<$$Events>>'
            );
        }
    }

    toDefString() {
        return this.isPresent() ? '{} as unknown as $$Events' : undefined;
    }

    isPresent() {
        return !!this.str;
    }

    private extractEvents(node: ts.InterfaceDeclaration | ts.TypeAliasDeclaration) {
        const map = new Map<string, { type: string; doc?: string }>();

        if (this.ts.isInterfaceDeclaration(node)) {
            this.extractProperties(node.members, map);
        } else {
            if (this.ts.isTypeLiteralNode(node.type)) {
                this.extractProperties(node.type.members, map);
            } else if (this.ts.isIntersectionTypeNode(node.type)) {
                node.type.types.forEach((type) => {
                    if (this.ts.isTypeLiteralNode(type)) {
                        this.extractProperties(type.members, map);
                    }
                });
            }
        }
        return map;
    }

    private extractProperties(
        members: ts.NodeArray<ts.TypeElement>,
        map: Map<string, { type: string; doc?: string }>
    ) {
        members.filter(this.ts.isPropertySignature).forEach((member) => {
            map.set(getName(this.ts, member.name), {
                type: member.type?.getText() || 'Event',
                doc: getDoc(this.ts, member)
            });
        });
    }
}

class ComponentEventsFromEventsMap {
    events = new Map<string, { type: string; doc?: string }>();
    private dispatchedEvents = new Set();
    private stringVars = new Map<string, string>();
    private eventDispatcherImport = '';
    private eventDispatchers: Array<{
        name: string;
        typing?: string;
        typingNode?: ts.TypeNode;
    }> = [];

    constructor(
        private readonly ts: TsFacade,
        private eventHandler: EventHandler
    ) {
        this.events = this.extractEvents(eventHandler);
    }

    checkIfImportIsEventDispatcher(node: ts.ImportDeclaration) {
        if (this.eventDispatcherImport) {
            return;
        }
        this.eventDispatcherImport = checkIfImportIsEventDispatcher(this.ts, node);
    }

    checkIfIsStringLiteralDeclaration(node: ts.VariableDeclaration) {
        if (
            this.ts.isIdentifier(node.name) &&
            node.initializer &&
            this.ts.isStringLiteral(node.initializer)
        ) {
            this.stringVars.set(node.name.text, node.initializer.text);
        }
    }

    checkIfDeclarationInstantiatedEventDispatcher(
        node: ts.VariableDeclaration,
        astOffset: number,
        spanMapGenerator: SpanMapGenerator | undefined
    ) {
        const result = checkIfDeclarationInstantiatedEventDispatcher(
            this.ts,
            node,
            this.eventDispatcherImport
        );
        if (!result) {
            return;
        }

        const { dispatcherTyping, dispatcherName } = result;

        if (dispatcherTyping) {
            this.eventDispatchers.push({
                name: dispatcherName,
                typingNode: dispatcherTyping,
                typing: mapCopy(
                    spanMapGenerator,
                    dispatcherTyping.getText(),
                    astOffset + dispatcherTyping.getStart()
                )
            });

            if (this.ts.isTypeLiteralNode(dispatcherTyping)) {
                dispatcherTyping.members.filter(this.ts.isPropertySignature).forEach((member) => {
                    this.addToEvents(getName(this.ts, member.name), {
                        type: `CustomEvent<${member.type?.getText() || 'any'}>`,
                        doc: getDoc(this.ts, member)
                    });
                });
            }
        } else {
            this.eventDispatchers.push({ name: dispatcherName });
            this.eventHandler
                .getDispatchedEventsForIdentifier(dispatcherName)
                .forEach((evtName) => {
                    this.addToEvents(evtName);
                    this.dispatchedEvents.add(evtName);
                });
        }
    }

    checkIfCallExpressionIsDispatch(node: ts.CallExpression) {
        if (
            this.eventDispatchers.some(
                (dispatcher) =>
                    !dispatcher.typing &&
                    this.ts.isIdentifier(node.expression) &&
                    node.expression.text === dispatcher.name
            )
        ) {
            const firstArg = node.arguments[0];
            if (this.ts.isStringLiteral(firstArg)) {
                this.addToEvents(firstArg.text);
                this.dispatchedEvents.add(firstArg.text);
            } else if (this.ts.isIdentifier(firstArg)) {
                const str = this.stringVars.get(firstArg.text);
                if (str) {
                    this.addToEvents(str);
                    this.dispatchedEvents.add(str);
                }
            }
        }
    }

    private addToEvents(
        eventName: string,
        info: { type: string; doc?: string } = { type: 'CustomEvent<any>' }
    ) {
        if (this.events.has(eventName)) {
            // If there are multiple definitions, merge them by falling back to any-typing
            this.events.set(eventName, { type: 'CustomEvent<any>' });
            this.dispatchedEvents.add(eventName);
        } else {
            this.events.set(eventName, info);
        }
    }

    toDefString() {
        return (
            '{' +
            [
                ...this.eventDispatchers
                    .map(
                        (dispatcher) =>
                            dispatcher.typing &&
                            `...__sveltets_2_toEventTypings<${dispatcher.typing}>()`
                    )
                    .filter((str) => !!str),
                ...this.eventHandler.bubbledEventsAsStrings(),
                ...[...this.dispatchedEvents.keys()].map((e) => `'${e}': __sveltets_2_customEvent`)
            ].join(', ') +
            '}'
        );
    }

    registerPublicTypes(hoistableInterfaces: HoistableInterfaces, allowedGenerics: string[]) {
        for (const dispatcher of this.eventDispatchers) {
            if (dispatcher.typingNode) {
                hoistableInterfaces.addPublicTypeNodes([dispatcher.typingNode], allowedGenerics);
            }
        }
    }

    toTypeString(
        hoistableInterfaces: HoistableInterfaces,
        strict: boolean,
        allowedGenerics: string[]
    ): string | undefined {
        const typedDispatchers = this.eventDispatchers.filter((d) => d.typingNode);
        const bubbled = this.eventHandler.getBubbledEvents();
        let baseType: string | undefined;

        if (typedDispatchers.length > 0) {
            // Multiple typed dispatchers or mixing with bubbled/dispatched events uses object
            // spread overwrite semantics rather than intersection; fall back to inference.
            if (typedDispatchers.length > 1 || bubbled.size > 0 || this.dispatchedEvents.size > 0) {
                return undefined;
            }
            const dispatcher = typedDispatchers[0];
            if (
                !hoistableInterfaces.canReferenceTypeNodeAtModuleLevel(
                    dispatcher.typingNode!,
                    allowedGenerics
                )
            ) {
                return undefined;
            }
            baseType = `{ [Key in keyof (${dispatcher.typing})]: CustomEvent<(${dispatcher.typing})[Key]> }`;
        } else {
            const objEntries: string[] = [];
            for (const [eventName, expr] of bubbled.entries()) {
                if (this.dispatchedEvents.has(eventName)) {
                    return undefined;
                }
                const exprs = Array.isArray(expr) ? expr : [expr];
                const mappedTypes: string[] = [];
                for (const item of exprs) {
                    const mapped = mapNonComponentEventExprToType(item);
                    if (!mapped) {
                        return undefined;
                    }
                    mappedTypes.push(mapped);
                }
                objEntries.push(`'${eventName}': ${mappedTypes.join(' | ')}`);
            }
            for (const eventName of this.dispatchedEvents.keys()) {
                objEntries.push(`'${eventName}': CustomEvent<any>`);
            }
            if (objEntries.length > 0) {
                baseType = `{ ${objEntries.join(', ')} }`;
            }
        }

        if (!strict) {
            const anyEvent = '{ [evt: string]: CustomEvent<any> }';
            return baseType ? `${baseType} & ${anyEvent}` : anyEvent;
        }

        return baseType ?? '{}';
    }

    private extractEvents(eventHandler: EventHandler) {
        const map = new Map();
        for (const name of eventHandler.getBubbledEvents().keys()) {
            map.set(name, { type: 'Event' });
        }
        return map;
    }
}

function getName(ts: TsFacade, prop: ts.PropertyName) {
    if (ts.isIdentifier(prop) || ts.isStringLiteral(prop)) {
        return prop.text;
    }

    if (ts.isComputedPropertyName(prop)) {
        if (ts.isIdentifier(prop.expression)) {
            const identifierName = prop.expression.text;
            const identifierValue = getIdentifierValue(ts, prop, identifierName);
            if (!identifierValue) {
                throwError(prop);
            }
            return identifierValue;
        }
    }

    throwError(prop);
}

function getIdentifierValue(ts: TsFacade, prop: ts.ComputedPropertyName, identifierName: string) {
    const variable = getVariableAtTopLevel(ts, prop.getSourceFile(), identifierName);
    if (variable && ts.isStringLiteral(variable.initializer)) {
        return variable.initializer.text;
    }
}

function throwError(prop: ts.PropertyName) {
    const error: any = new Error(
        'The ComponentEvents interface can only have properties of type ' +
            'Identifier, StringLiteral or ComputedPropertyName. ' +
            'In case of ComputedPropertyName, ' +
            'it must be a const declared within the component and initialized with a string.'
    );
    error.start = toLineColumn(prop.getStart());
    error.end = toLineColumn(prop.getEnd());
    throw error;

    function toLineColumn(pos: number) {
        const lineChar = prop.getSourceFile().getLineAndCharacterOfPosition(pos);
        return {
            line: lineChar.line + 1,
            column: lineChar.character
        };
    }
}

function getDoc(ts: TsFacade, member: ts.PropertySignature) {
    let doc = undefined;
    const comment = getLastLeadingDoc(ts, member);

    if (comment) {
        doc = comment
            .split('\n')
            .map((line) =>
                // Remove /** */
                line
                    .replace(/\s*\/\*\*/, '')
                    .replace(/\s*\*\//, '')
                    .replace(/\s*\*/, '')
                    .trim()
            )
            .join('\n');
    }

    return doc;
}

function checkIfImportIsEventDispatcher(
    ts: TsFacade,
    node: ts.ImportDeclaration
): string | undefined {
    if (ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text !== 'svelte') {
        return;
    }

    const namedImports = node.importClause?.namedBindings;
    if (namedImports && ts.isNamedImports(namedImports)) {
        const eventDispatcherImport = namedImports.elements.find(
            // If it's an aliased import, propertyName is set
            (el) => (el.propertyName || el.name).text === 'createEventDispatcher'
        );
        if (eventDispatcherImport) {
            return eventDispatcherImport.name.text;
        }
    }
}

function checkIfDeclarationInstantiatedEventDispatcher(
    ts: TsFacade,
    node: ts.VariableDeclaration,
    eventDispatcherImport: string | undefined
):
    | {
          dispatcherName: string;
          dispatcherTyping: ts.TypeNode | undefined;
          dispatcherCreationExpr: ts.CallExpression;
      }
    | undefined {
    if (!ts.isIdentifier(node.name) || !node.initializer) {
        return;
    }

    if (
        ts.isCallExpression(node.initializer) &&
        ts.isIdentifier(node.initializer.expression) &&
        node.initializer.expression.text === eventDispatcherImport
    ) {
        const dispatcherName = node.name.text;
        const dispatcherTyping = node.initializer.typeArguments?.[0];

        return {
            dispatcherName,
            dispatcherTyping,
            dispatcherCreationExpr: node.initializer
        };
    }
}

function mapNonComponentEventExprToType(expr: string): string | undefined {
    const match = /^__sveltets_2_map(Element|Body|Window)Event\('([^']*)'\)$/.exec(expr);
    if (!match) {
        return undefined;
    }
    const [, kind, eventName] = match;
    if (kind === 'Element') {
        return `HTMLElementEventMap['${eventName}']`;
    }
    if (kind === 'Body') {
        return `WindowEventMap['${eventName}']`;
    }
    return `HTMLBodyElementEventMap['${eventName}']`;
}
