import { pascalCase } from 'scule';
import path from 'path';
import MagicString from 'magic-string';
import { ExportedNames } from './nodes/ExportedNames';
import { ComponentDocumentation } from './nodes/ComponentDocumentation';
import { Generics } from './nodes/Generics';
import { surroundWithIgnoreComments } from '../utils/ignore';
import { ComponentEvents } from './nodes/ComponentEvents';
import { internalHelpers } from '../helpers';
import { mapGenerated, SpanMapFeature, SpanMapGenerator } from '../utils/spanMap';
import type { TsFacade } from '../facade';

export interface AddComponentExportPara {
    ts: TsFacade;
    str: MagicString;
    canHaveAnyProp: boolean;
    /**
     * If strictEvents true, not fallback to `any`
     * -> all unknown events will throw a type error
     * */
    events: ComponentEvents;
    isTsFile: boolean;
    usesAccessors: boolean;
    exportedNames: ExportedNames;
    fileName?: string;
    componentDocumentation: ComponentDocumentation;
    mode: 'ts' | 'dts' | 'tsx';
    generics: Generics;
    usesSlots: boolean;
    slots?: Map<string, Map<string, string>>;
    uses$$SlotsInterface?: boolean;
    isSvelte5: boolean;
    hasTopLevelAwait: boolean;
    noSvelteComponentTyped?: boolean;
    /**
     * If true, emits JSDoc annotations for types in JS files instead of TypeScript syntax.
     */
    emitJsDoc?: boolean;
    spanMapGenerator?: SpanMapGenerator;
    isolatedDeclarations?: boolean;
}

/**
 * A component class name suffix is necessary to prevent class name clashes
 * like reported in https://github.com/sveltejs/language-tools/issues/294
 */
export const COMPONENT_SUFFIX = '__SvelteComponent_';

/**
 * Global/ambient type names referenced directly by `addComponentExport`'s own generated code
 * (which is appended after scanning `str`). If a component's filename maps to one of these,
 * the suffix is kept so the generated `type <Name>` doesn't shadow them.
 */
const RESERVED_COMPONENT_NAMES = new Set([
    'Record',
    'ReturnType',
    'InstanceType',
    'Awaited',
    'CustomEvent',
    'HTMLElementEventMap',
    'WindowEventMap',
    'HTMLBodyElementEventMap',
    'SvelteComponent',
    'SvelteComponentTyped'
]);

/**
 * Marks the declaration of the default export, so that go to definition of a default import
 * lands at the start of the file. In declaration mode, it places the diagnostics of the declaration
 * (e.g. TS4094) there; it's an atom, so declaration maps don't use it.
 */
function defaultExportAnchor(spanMapGenerator: SpanMapGenerator | undefined, text: string) {
    return mapGenerated(spanMapGenerator, text, [0, 0], SpanMapFeature.Definition);
}

/** ` ClassName`, if there is a class name */
function classNameOf(spanMapGenerator: SpanMapGenerator | undefined, name: string | undefined) {
    return name ? ` ${defaultExportAnchor(spanMapGenerator, name)}` : '';
}

export function addComponentExport(params: AddComponentExportPara) {
    if (params.generics.has()) {
        addGenericsComponentExport(params);
    } else {
        addSimpleComponentExport(params);
    }
}

function getStaticSlotsType(
    slots: Map<string, Map<string, string>> | undefined,
    uses$$SlotsInterface: boolean | undefined
): string | undefined {
    if (uses$$SlotsInterface) {
        return undefined;
    }
    if (!slots || slots.size === 0) {
        return '{}';
    }
    for (const attrs of slots.values()) {
        if (attrs.size > 0) {
            return undefined;
        }
    }
    return (
        '{' +
        Array.from(slots.keys())
            .map((name) => `'${name}': {}`)
            .join(', ') +
        '}'
    );
}

function addGenericsComponentExport({
    ts,
    events,
    canHaveAnyProp,
    exportedNames,
    componentDocumentation,
    fileName,
    mode,
    usesAccessors,
    str,
    isTsFile,
    generics,
    usesSlots,
    slots,
    uses$$SlotsInterface,
    isSvelte5,
    noSvelteComponentTyped,
    hasTopLevelAwait,
    emitJsDoc,
    spanMapGenerator,
    isolatedDeclarations
}: AddComponentExportPara) {
    const genericsDef = generics.toDefinitionString();
    const typeAliasGenericsDef = generics.toTypeAliasDefinitionString();
    const genericsRef = generics.toReferencesString();
    const useTSSyntax = isTsFile || !emitJsDoc;
    const templateNames = !useTSSyntax ? generics.getReferences() : [];
    const templateComment = templateNames.length
        ? `/** @template ${templateNames.join(', ')} */\n`
        : '';

    const doc = componentDocumentation.getFormatted();
    const { baseClassName, className } = resolveComponentClassName(
        ts,
        str,
        fileName,
        mode,
        spanMapGenerator
    );

    // Explicit component export annotations are gated on `isolatedDeclarations` because Svelte's
    // `Component<Props, Exports, Bindings>` constrains `Bindings extends keyof Props | ''`.
    // Checking that explicit type reference forces TypeScript to evaluate `keyof Props`, which
    // triggers TS2590 whenever `Props` is a union of large HTML/SVG attribute types (whose
    // `[key: `data-${string}`]` index signature disables TS's primitive-union intersection fast
    // path and overflows the 100,000 cross-product cap). The inferred `__sveltets_2_fn_component`
    // call avoids re-checking `Component`'s constraint. We can remove this `isolatedDeclarations`
    // gate once Svelte fixes `Component`'s `Bindings` constraint and we know it's safe to rely on.
    if (
        spanMapGenerator &&
        isolatedDeclarations &&
        isSvelte5 &&
        useTSSyntax &&
        (mode !== 'dts' || isTsFile)
    ) {
        const genericRefs = generics.getReferences();
        const staticPropsType = exportedNames.getStaticPropsType(canHaveAnyProp, generics);
        const staticEventsType = events.toTypeString(
            exportedNames.hoistableInterfaces,
            exportedNames.isRunesMode(),
            genericRefs
        );
        const staticSlotsType = getStaticSlotsType(slots, uses$$SlotsInterface);
        const staticExportsType = exportedNames.getStaticExportsType(generics);

        if (staticPropsType && staticEventsType && staticSlotsType && staticExportsType) {
            const eventsSlotsType = [];
            if (events.hasEvents() || !exportedNames.isRunesMode()) {
                eventsSlotsType.push(`$$events?: ${staticEventsType}`);
            }
            if (usesSlots) {
                eventsSlotsType.push(`$$slots?: ${staticSlotsType}`);
                eventsSlotsType.push(`children?: any`);
            }
            const propsType =
                !canHaveAnyProp && exportedNames.hasNoProps()
                    ? `{${eventsSlotsType.join(', ')}}`
                    : `${staticPropsType} & {${eventsSlotsType.join(', ')}}`;
            const bindingsType = exportedNames.createBindingsTypeStr();
            const componentName = className || '$$Component';
            const initializer =
                mode === 'dts' ? 'null as any' : `__sveltets_2_any(${internalHelpers.renderName})`;

            str.append(
                `\ninterface $$IsomorphicComponent {\n` +
                    `    new ${genericsDef}(options: import('svelte').ComponentConstructorOptions<${staticPropsType + (usesSlots ? '& {children?: any}' : '')}>): import('svelte').SvelteComponent<${staticPropsType}, ${staticEventsType}, ${staticSlotsType}> & { $$bindings?: ${bindingsType} } & ${staticExportsType};\n` +
                    `    ${genericsDef}(internal: unknown, props: ${propsType}): ${staticExportsType};\n` +
                    `    z_$$bindings?: ${bindingsType};\n` +
                    `}\n` +
                    `${doc}${defaultExportAnchor(spanMapGenerator, `const ${componentName}`)}: $$IsomorphicComponent = ${initializer};\n` +
                    surroundWithIgnoreComments(
                        `type ${componentName}${typeAliasGenericsDef} = InstanceType<typeof ${componentName}${genericsRef}>;\n`
                    ) +
                    `export default ${componentName};`
            );
            return;
        }
    }

    function returnType(forPart: string) {
        return `ReturnType<__sveltets_Render${genericsRef}['${forPart}']>`;
    }

    const renderCall = hasTopLevelAwait
        ? `(await ${internalHelpers.renderName}${useTSSyntax ? genericsRef : ''}())`
        : `${internalHelpers.renderName}${useTSSyntax ? genericsRef : ''}()`;

    // TODO once Svelte 4 compatibility is dropped, we can simplify this, because since TS 4.7 it is possible to use generics
    // like this: `typeof render<T>` - which wasn't possibly before, hence the class + methods workaround.
    let statement = `
${templateComment}class __sveltets_Render${useTSSyntax ? genericsDef : ''} {
    props() {
        return ${props(true, canHaveAnyProp, exportedNames, renderCall)}.props;
    }
    events() {
        return ${_events(events.hasStrictEvents() || exportedNames.isRunesMode(), renderCall)}.events;
    }
    slots() {
        return ${renderCall}.slots;
    }
`;

    // For Svelte 5+ we assume TS > 4.7
    if (isSvelte5 && exportedNames.isRunesMode()) {
        const renderType = hasTopLevelAwait
            ? `Awaited<ReturnType<typeof ${internalHelpers.renderName}${genericsRef}>>`
            : `ReturnType<typeof ${internalHelpers.renderName}${genericsRef}>`;
        if (useTSSyntax) {
            statement = `
class __sveltets_Render${genericsDef} {
    props(): ${renderType}['props'] { return null as any; }
    events(): ${renderType}['events'] { return null as any; }
    slots(): ${renderType}['slots'] { return null as any; }
`;
        } else {
            statement = `
${templateComment}class __sveltets_Render {
    /** @returns {${renderType}['props']} */
    props() { return /** @type {any} */ (null); }
    /** @returns {${renderType}['events']} */
    events() { return /** @type {any} */ (null); }
    /** @returns {${renderType}['slots']} */
    slots() { return /** @type {any} */ (null); }
`;
        }
    }

    statement += isSvelte5
        ? `    bindings() { return ${exportedNames.createBindingsStr()}; }
    ${hasTopLevelAwait ? 'async ' : ''}exports() { return ${exportedNames.hasExports() ? `${renderCall}.exports` : '{}'}; }
}\n`
        : '}\n';

    const svelteComponentClass = noSvelteComponentTyped
        ? 'SvelteComponent'
        : 'SvelteComponentTyped';
    const [PropsName] = addTypeExport(str, baseClassName, 'Props');
    const [EventsName] = addTypeExport(str, baseClassName, 'Events');
    const [SlotsName] = addTypeExport(str, baseClassName, 'Slots');

    if (isSvelte5) {
        // Don't add props/events/slots type exports in dts mode for now, maybe someone asks for it to be back,
        // but it's safer to not do it for now to have more flexibility in the future.
        let eventsSlotsType = [];
        if (events.hasEvents() || !exportedNames.isRunesMode()) {
            eventsSlotsType.push(`$$events?: ${returnType('events')}`);
        }
        if (usesSlots) {
            eventsSlotsType.push(`$$slots?: ${returnType('slots')}`);
            eventsSlotsType.push(`children?: any`);
        }
        const propsType =
            !canHaveAnyProp && exportedNames.hasNoProps()
                ? `{${eventsSlotsType.join(', ')}}`
                : `${returnType('props')} & {${eventsSlotsType.join(', ')}}`;
        const bindingsType = `ReturnType<__sveltets_Render${generics.toReferencesAnyString()}['bindings']>`;

        // Sadly, due to a combination of requirements and TypeScript limitations, we need to always create both a legacy class component and function component type.
        // - Constraints: Need to support Svelte 4 class component types, therefore we need to use __sveltets_2_ensureComponent to transform function components to classes
        // - Limitations: TypeScript is not able to preserve generics during said transformation (i.e. there's no way to express keeping the generic etc)
        // TODO Svelte 6/7: Switch this around and not use new Component in svelte2tsx anymore, which means we can remove the legacy class component. We need something like _ensureFnComponent then.
        if (useTSSyntax) {
            statement +=
                `\ninterface $$IsomorphicComponent {\n` +
                `    new ${genericsDef}(options: import('svelte').ComponentConstructorOptions<${returnType('props') + (usesSlots ? '& {children?: any}' : '')}>): import('svelte').SvelteComponent<${returnType('props')}, ${returnType('events')}, ${returnType('slots')}> & { $$bindings?: ${returnType('bindings')} } & ${returnType('exports')};\n` +
                `    ${genericsDef}(internal: unknown, props: ${propsType}): ${returnType('exports')};\n` +
                `    z_$$bindings?: ${bindingsType};\n` +
                `}\n` +
                `${doc}${defaultExportAnchor(spanMapGenerator, `const ${className || '$$Component'}`)}: $$IsomorphicComponent = null as any;\n` +
                surroundWithIgnoreComments(
                    `type ${className || '$$Component'}${typeAliasGenericsDef} = InstanceType<typeof ${className || '$$Component'}${genericsRef}>;\n`
                ) +
                `export default ${className || '$$Component'};`;
        } else {
            const componentName = className || '$$Component';
            const componentType =
                `(new ${genericsDef}(options: import('svelte').ComponentConstructorOptions<${returnType('props') + (usesSlots ? '& {children?: any}' : '')}>) => import('svelte').SvelteComponent<${returnType('props')}, ${returnType('events')}, ${returnType('slots')}> & { $$bindings?: ${returnType('bindings')} } & ${returnType('exports')}) & ` +
                `(${genericsDef}(internal: unknown, props: ${propsType}) => ${returnType('exports')}) & ` +
                `{z_$$bindings?: ${bindingsType}}`;
            statement +=
                `\n${templateComment}` +
                `/** @typedef {${componentType}} $$IsomorphicComponent */\n` +
                `${doc}/** @type {$$IsomorphicComponent} */ export ${defaultExportAnchor(spanMapGenerator, `const ${componentName}`)} = /** @type {any} */(null);\n` +
                `/** @typedef {InstanceType<typeof ${componentName}>} ${componentName} */\n` +
                `export default ${componentName};`;
        }
    } else if (mode === 'dts') {
        statement +=
            `export type ${PropsName}${typeAliasGenericsDef} = ${returnType('props')};\n` +
            `export type ${EventsName}${typeAliasGenericsDef} = ${returnType('events')};\n` +
            `export type ${SlotsName}${typeAliasGenericsDef} = ${returnType('slots')};\n` +
            `\n${doc}export default class${classNameOf(spanMapGenerator, className)}${genericsDef} extends ${svelteComponentClass}<${PropsName}${genericsRef}, ${EventsName}${genericsRef}, ${SlotsName}${genericsRef}> {` +
            exportedNames.createClassGetters(genericsRef) +
            (usesAccessors ? exportedNames.createClassAccessors() : '') +
            '\n}';
    } else {
        if (useTSSyntax) {
            statement +=
                `\n\nimport { ${svelteComponentClass} as __SvelteComponentTyped__ } from "svelte" \n` +
                `${doc}export default class${classNameOf(spanMapGenerator, className)}${genericsDef} extends __SvelteComponentTyped__<${returnType('props')}, ${returnType(
                    'events'
                )}, ${returnType('slots')}> {` +
                exportedNames.createClassGetters(genericsRef) +
                (usesAccessors ? exportedNames.createClassAccessors() : '') +
                '\n}';
        } else {
            statement +=
                `\n\nimport { ${svelteComponentClass} as __SvelteComponentTyped__ } from "svelte" \n` +
                `/**` +
                templateNames.map((t) => ` * @template ${t}\n`).join('') +
                ` * @extends {__SvelteComponentTyped__<${returnType('props')}, ${returnType('events')}, ${returnType('slots')}>}\n` +
                ` */\n` +
                `export default class${classNameOf(spanMapGenerator, className)} extends __SvelteComponentTyped__ {` +
                exportedNames.createClassGetters(genericsRef) +
                (usesAccessors ? exportedNames.createClassAccessors() : '') +
                '\n}';
        }
    }

    str.append(statement);
}

function addSimpleComponentExport({
    ts,
    events,
    isTsFile,
    canHaveAnyProp,
    exportedNames,
    componentDocumentation,
    fileName,
    mode,
    usesAccessors,
    str,
    usesSlots,
    slots,
    uses$$SlotsInterface,
    generics,
    noSvelteComponentTyped,
    isSvelte5,
    hasTopLevelAwait,
    emitJsDoc,
    spanMapGenerator,
    isolatedDeclarations
}: AddComponentExportPara) {
    const renderCall = hasTopLevelAwait
        ? `$${internalHelpers.renderName}`
        : `${internalHelpers.renderName}()`;
    const awaitDeclaration = hasTopLevelAwait
        ? // tsconfig could disallow top-level await, so we need to wrap it in ignore
          surroundWithIgnoreComments(
              `const $${internalHelpers.renderName} = await ${internalHelpers.renderName}();`
          ) + '\n'
        : '';

    const propDef = props(
        isTsFile,
        canHaveAnyProp,
        exportedNames,
        _events(events.hasStrictEvents(), renderCall)
    );

    const doc = componentDocumentation.getFormatted();
    const { baseClassName, className } = resolveComponentClassName(
        ts,
        str,
        fileName,
        mode,
        spanMapGenerator
    );
    const componentName = className || '$$Component';

    const isFnComponent =
        isSvelte5 && exportedNames.isRunesMode() && !usesSlots && !events.hasEvents();
    // Explicit component export annotations are gated on `isolatedDeclarations` because Svelte's
    // `Component<Props, Exports, Bindings>` constrains `Bindings extends keyof Props | ''`.
    // Checking that explicit type reference forces TypeScript to evaluate `keyof Props`, which
    // triggers TS2590 whenever `Props` is a union of large HTML/SVG attribute types (whose
    // `[key: `data-${string}`]` index signature disables TS's primitive-union intersection fast
    // path and overflows the 100,000 cross-product cap). The inferred `__sveltets_2_fn_component`
    // call avoids re-checking `Component`'s constraint. We can remove this `isolatedDeclarations`
    // gate once Svelte fixes `Component`'s `Bindings` constraint and we know it's safe to rely on.
    const canAnnotate =
        !!spanMapGenerator && !!isolatedDeclarations && isSvelte5 && (mode !== 'dts' || isTsFile);
    let staticComponentType: string | undefined;
    let staticJsDocComponentType: string | undefined;
    if (canAnnotate) {
        const staticPropsType = exportedNames.getStaticPropsType(canHaveAnyProp, generics);
        const staticExportsType = exportedNames.getStaticExportsType(generics);
        const staticBindingsType = exportedNames.createBindingsTypeStr();
        if (isFnComponent) {
            if (staticPropsType && staticExportsType) {
                const bindingsArg = exportedNames.hasBindings()
                    ? surroundWithIgnoreComments(staticBindingsType)
                    : staticBindingsType;
                staticComponentType = `import("svelte").Component<${staticPropsType}, ${staticExportsType}, ${bindingsArg}>`;
                staticJsDocComponentType = `import("svelte").Component<${staticPropsType}, ${staticExportsType}, ${staticBindingsType}>`;
            }
        } else {
            const staticEventsType = events.toTypeString(
                exportedNames.hoistableInterfaces,
                false,
                []
            );
            const staticSlotsType = getStaticSlotsType(slots, uses$$SlotsInterface);
            if (staticPropsType && staticEventsType && staticSlotsType && staticExportsType) {
                const prefix = mode === 'dts' ? '$$__sveltets_2_' : '__sveltets_2_';
                const effectivePropsType = usesSlots
                    ? `${prefix}PropsWithChildren<${staticPropsType}, ${staticSlotsType}>`
                    : staticPropsType;
                staticComponentType = `${prefix}IsomorphicComponent<${effectivePropsType}, ${staticEventsType}, ${staticSlotsType}, ${staticExportsType}, ${staticBindingsType}>`;
                staticJsDocComponentType = staticComponentType;
            }
        }
    }

    let statement: string;
    if (mode === 'dts') {
        const typeAnnotation = staticComponentType ? `: ${staticComponentType}` : '';
        if (isFnComponent) {
            statement =
                `\n${awaitDeclaration}${doc}${defaultExportAnchor(spanMapGenerator, `const ${componentName}`)}${typeAnnotation} = __sveltets_2_fn_component(${renderCall});\n` +
                `type ${componentName} = ReturnType<typeof ${componentName}>;\n` +
                `export default ${componentName};`;
        } else if (isSvelte5) {
            // Inline definitions from Svelte shims; else dts files will reference the globals which will be unresolved
            statement =
                `\ninterface $$__sveltets_2_IsomorphicComponent<Props extends Record<string, any> = any, Events extends Record<string, any> = any, Slots extends Record<string, any> = any, Exports = {}, Bindings = string> {
    new (options: import('svelte').ComponentConstructorOptions<Props>): import('svelte').SvelteComponent<Props, Events, Slots> & { $$bindings?: Bindings } & Exports;
    (internal: unknown, props: ${!canHaveAnyProp && exportedNames.hasNoProps() ? '{$$events?: Events, $$slots?: Slots}' : 'Props & {$$events?: Events, $$slots?: Slots}'}): Exports & { $set?: any, $on?: any };
    z_$$bindings?: Bindings;
}\n` +
                (usesSlots
                    ? `type $$__sveltets_2_PropsWithChildren<Props, Slots> = Props &
    (Slots extends { default: any }
        ? Props extends Record<string, never>
        ? any
        : { children?: any }
        : {});
        declare function $$__sveltets_2_isomorphic_component_slots<
            Props extends Record<string, any>, Events extends Record<string, any>, Slots extends Record<string, any>, Exports extends Record<string, any>, Bindings extends string
        >(klass: {props: Props, events: Events, slots: Slots, exports?: Exports, bindings?: Bindings }): $$__sveltets_2_IsomorphicComponent<$$__sveltets_2_PropsWithChildren<Props, Slots>, Events, Slots, Exports, Bindings>;\n`
                    : `
declare function $$__sveltets_2_isomorphic_component<
    Props extends Record<string, any>, Events extends Record<string, any>, Slots extends Record<string, any>, Exports extends Record<string, any>, Bindings extends string
>(klass: {props: Props, events: Events, slots: Slots, exports?: Exports, bindings?: Bindings }): $$__sveltets_2_IsomorphicComponent<Props, Events, Slots, Exports, Bindings>;\n`) +
                `${awaitDeclaration}${doc}${defaultExportAnchor(spanMapGenerator, `const ${componentName}`)}${typeAnnotation} = $$__sveltets_2_isomorphic_component${usesSlots ? '_slots' : ''}(${propDef});\n` +
                // TODO for JS files the d.ts output of this type is broken: TypeScript's declaration emit for JS files
                // re-serializes TS-syntax type aliases and drops the module qualifier of `import('svelte').SvelteComponent`
                // in the process, so the d.ts references `SvelteComponent` without importing it. This happens even when
                // writing `import('svelte').SvelteComponent<..>` explicitly here, and adding an import (named or namespace)
                // doesn't help either because TypeScript removes it. A JSDoc `@typedef` would produce correct output, but
                // typedefs are always exported, so the const would need to be exported, too (else they don't merge) -
                // which means the d.ts would contain a named export that doesn't exist at runtime.
                surroundWithIgnoreComments(
                    `type ${componentName} = InstanceType<typeof ${componentName}>;\n`
                ) +
                `export default ${componentName};`;
        } else if (isTsFile) {
            const svelteComponentClass = noSvelteComponentTyped
                ? 'SvelteComponent'
                : 'SvelteComponentTyped';
            const [PropsName, PropsExport] = addTypeExport(str, baseClassName, 'Props');
            const [EventsName, EventsExport] = addTypeExport(str, baseClassName, 'Events');
            const [SlotsName, SlotsExport] = addTypeExport(str, baseClassName, 'Slots');

            statement =
                `\nconst __propDef = ${propDef};\n` +
                PropsExport +
                EventsExport +
                SlotsExport +
                `\n${doc}export default class${classNameOf(spanMapGenerator, className)} extends ${svelteComponentClass}<${PropsName}, ${EventsName}, ${SlotsName}> {` +
                exportedNames.createClassGetters() +
                (usesAccessors ? exportedNames.createClassAccessors() : '') +
                '\n}';
        } else {
            statement =
                `\nconst __propDef = ${propDef};\n` +
                `/** @typedef {typeof __propDef.props}  ${baseClassName}Props */\n` +
                `/** @typedef {typeof __propDef.events}  ${baseClassName}Events */\n` +
                `/** @typedef {typeof __propDef.slots}  ${baseClassName}Slots */\n` +
                `\n${doc}export default class${classNameOf(spanMapGenerator, className)} extends __sveltets_2_createSvelte2TsxComponent(${propDef}) {` +
                exportedNames.createClassGetters() +
                (usesAccessors ? exportedNames.createClassAccessors() : '') +
                '\n}';
        }
    } else {
        if (isSvelte5) {
            // When emitting JSDoc (JS files in incremental mode), we use @typedef instead of
            // TS type syntax, and must export the const so declaration-merging with @typedef works.
            const useTypeScriptSyntax = isTsFile || !emitJsDoc;
            const jsDocType =
                !useTypeScriptSyntax && staticJsDocComponentType
                    ? `/** @type {${staticJsDocComponentType}} */\n`
                    : '';
            const tsType =
                useTypeScriptSyntax && staticComponentType ? `: ${staticComponentType}` : '';
            if (isFnComponent) {
                statement =
                    `\n${awaitDeclaration}${doc}${jsDocType}${useTypeScriptSyntax ? '' : 'export '}${defaultExportAnchor(spanMapGenerator, `const ${componentName}`)}${tsType} = __sveltets_2_fn_component(${renderCall});\n` +
                    // Surround the type with ignore comments so it is filtered out from go-to-definition etc,
                    // which for some editors can cause duplicates
                    surroundWithIgnoreComments(
                        useTypeScriptSyntax
                            ? `type ${componentName} = ReturnType<typeof ${componentName}>;\n`
                            : `/** @typedef {ReturnType<typeof ${componentName}>} ${componentName} */\n`
                    ) +
                    `export default ${componentName};`;
            } else {
                statement =
                    `\n${awaitDeclaration}${doc}${jsDocType}${useTypeScriptSyntax ? '' : 'export '}${defaultExportAnchor(spanMapGenerator, `const ${componentName}`)}${tsType} = __sveltets_2_isomorphic_component${usesSlots ? '_slots' : ''}(${propDef});\n` +
                    surroundWithIgnoreComments(
                        useTypeScriptSyntax
                            ? `type ${componentName} = InstanceType<typeof ${componentName}>;\n`
                            : `/** @typedef {InstanceType<typeof ${componentName}>} ${componentName} */\n`
                    ) +
                    `export default ${componentName};`;
            }
        } else {
            statement =
                `\n\n${doc}export default class${classNameOf(spanMapGenerator, className)} extends __sveltets_2_createSvelte2TsxComponent(${propDef}) {` +
                exportedNames.createClassGetters() +
                (usesAccessors ? exportedNames.createClassAccessors() : '') +
                '\n}';
        }
    }

    str.append(statement);
}

function addTypeExport(
    str: MagicString,
    className: string,
    type: string
): [name: string, exportstring: string] {
    const exportName = className + type;

    if (!new RegExp(`\\W${exportName}\\W`).test(str.original)) {
        return [
            exportName,
            `export type ${exportName} = typeof __propDef.${type.toLowerCase()};\n`
        ];
    }

    let replacement = exportName + '_';
    while (str.original.includes(replacement)) {
        replacement += '_';
    }

    if (
        // Check if there's already an export with the same name
        !new RegExp(
            `export ((const|let|var|class|interface|type) ${exportName}\\W|{[^}]*?${exportName}(}|\\W.*?}))`
        ).test(str.original)
    ) {
        return [
            replacement,
            `type ${replacement} = typeof __propDef.${type.toLowerCase()};\nexport { ${replacement} as ${exportName} };\n`
        ];
    } else {
        return [
            replacement,
            // we assume that the author explicitly named the type the same and don't export the generated type (which has an unstable name)
            `type ${replacement} = typeof __propDef.${type.toLowerCase()};\n`
        ];
    }
}

function _events(strictEvents: boolean, renderStr: string) {
    return strictEvents ? renderStr : `__sveltets_2_with_any_event(${renderStr})`;
}

function props(
    isTsFile: boolean,
    canHaveAnyProp: boolean,
    exportedNames: ExportedNames,
    renderStr: string
) {
    if (exportedNames.isRunesMode()) {
        return renderStr;
    } else if (isTsFile) {
        return canHaveAnyProp ? `__sveltets_2_with_any(${renderStr})` : renderStr;
    } else {
        const optionalProps = exportedNames.createOptionalPropsArray();
        const partial = `__sveltets_2_partial${canHaveAnyProp ? '_with_any' : ''}`;
        return optionalProps.length > 0
            ? `${partial}([${optionalProps.join(',')}], ${renderStr})`
            : `${partial}(${renderStr})`;
    }
}

function resolveComponentClassName(
    ts: TsFacade,
    str: MagicString,
    fileName: string | undefined,
    mode: AddComponentExportPara['mode'],
    spanMapGenerator: SpanMapGenerator | undefined
): { baseClassName: string | undefined; className: string | undefined } {
    const baseClassName = fileName ? classNameFromFilename(fileName, false) : undefined;
    if (!baseClassName) {
        return { baseClassName: undefined, className: undefined };
    }
    const needsSuffix = spanMapGenerator
        ? RESERVED_COMPONENT_NAMES.has(baseClassName) ||
          containsIdentifier(ts, str.toString(), baseClassName)
        : mode !== 'dts';
    return {
        baseClassName,
        className: needsSuffix ? `${baseClassName}${COMPONENT_SUFFIX}` : baseClassName
    };
}

/**
 * Checks whether `name` appears as an identifier (or inside a JSDoc comment) in `code`,
 * ignoring string literals, regex literals, non-JSDoc comments, aliased named imports
 * (`import { Name as Alias }`), and property accesses (`.Name`, `?.Name`).
 */
function containsIdentifier(ts: TsFacade, code: string, name: string): boolean {
    if (!code.includes(name)) {
        return false;
    }

    const nameRegex = new RegExp(`\\b${name}\\b`);
    if (!nameRegex.test(code)) {
        return false;
    }

    const sk = ts.SyntaxKind;
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, /* skipTrivia */ false, 0, code);
    const eofToken = sk.EndOfFileToken ?? (sk as any).EndOfFile;
    const templateBraceDepths: number[] = [];
    let prevToken = sk.Unknown;
    let importState: 'none' | 'clause' | 'named' = 'none';
    let pendingNamedImportMatch = false;

    while (true) {
        let token = scanner.scan();
        if (token === eofToken) {
            return pendingNamedImportMatch;
        }

        if (
            (token === sk.SlashToken || token === sk.SlashEqualsToken) &&
            !isExpressionEndToken(ts, prevToken)
        ) {
            token = scanner.reScanSlashToken();
        }

        const isTrivia =
            token === sk.WhitespaceTrivia ||
            token === sk.NewLineTrivia ||
            token === sk.SingleLineCommentTrivia ||
            token === sk.MultiLineCommentTrivia;

        if (token === sk.MultiLineCommentTrivia) {
            const text = scanner.getTokenText();
            if (text.startsWith('/**') && nameRegex.test(text)) {
                return true;
            }
        }

        if (isTrivia) {
            continue;
        }

        if (pendingNamedImportMatch) {
            if (token === sk.AsKeyword) {
                pendingNamedImportMatch = false;
            } else {
                return true;
            }
        }

        if (token === sk.Identifier) {
            if (
                scanner.getTokenText() === name &&
                prevToken !== sk.DotToken &&
                prevToken !== sk.QuestionDotToken
            ) {
                if (importState === 'named' && prevToken !== sk.AsKeyword) {
                    // Defer until we see whether the next token is `as` (`import { Name as Alias }`)
                    pendingNamedImportMatch = true;
                } else {
                    return true;
                }
            }
        } else if (token === sk.TemplateHead) {
            templateBraceDepths.push(0);
        } else if (token === sk.OpenBraceToken && templateBraceDepths.length > 0) {
            templateBraceDepths[templateBraceDepths.length - 1]++;
        } else if (token === sk.CloseBraceToken && templateBraceDepths.length > 0) {
            if (templateBraceDepths[templateBraceDepths.length - 1] === 0) {
                token = scanner.reScanTemplateToken(false);
                if (token === sk.TemplateTail) {
                    templateBraceDepths.pop();
                }
            } else {
                templateBraceDepths[templateBraceDepths.length - 1]--;
            }
        } else if (token === sk.NoSubstitutionTemplateLiteral && scanner.isUnterminated()) {
            // Unterminated backtick (e.g. incomplete code) — bail out conservatively
            return true;
        }

        if (templateBraceDepths.length === 0) {
            if (
                token === sk.ImportKeyword &&
                prevToken !== sk.DotToken &&
                prevToken !== sk.QuestionDotToken
            ) {
                importState = 'clause';
            } else if (importState === 'clause') {
                if (token === sk.OpenBraceToken) {
                    importState = 'named';
                } else if (
                    token !== sk.TypeKeyword &&
                    token !== sk.Identifier &&
                    token !== sk.CommaToken
                ) {
                    importState = 'none';
                }
            } else if (importState === 'named' && token === sk.CloseBraceToken) {
                importState = 'none';
            }
        }

        prevToken = token;
    }
}

function isExpressionEndToken(ts: TsFacade, token: number): boolean {
    const sk = ts.SyntaxKind;
    return (
        token === sk.Identifier ||
        token === sk.NumericLiteral ||
        token === sk.BigIntLiteral ||
        token === sk.StringLiteral ||
        token === sk.NoSubstitutionTemplateLiteral ||
        token === sk.TemplateTail ||
        token === sk.RegularExpressionLiteral ||
        token === sk.CloseParenToken ||
        token === sk.CloseBracketToken ||
        token === sk.PlusPlusToken ||
        token === sk.MinusMinusToken ||
        token === sk.ThisKeyword ||
        token === sk.SuperKeyword ||
        token === sk.TrueKeyword ||
        token === sk.FalseKeyword ||
        token === sk.NullKeyword
    );
}

/**
 * Returns a Svelte-compatible component name from a filename. Svelte
 * components must use capitalized tags, so we try to transform the filename.
 *
 * https://svelte.dev/docs#Tags
 */
function classNameFromFilename(filename: string, appendSuffix: boolean): string | undefined {
    try {
        const withoutExtensions = path.parse(filename).name?.split('.')[0];
        const withoutInvalidCharacters = withoutExtensions
            .split('')
            // Although "-" is invalid, we leave it in, pascal-case-handling will throw it out later
            .filter((char) => /[A-Za-z_\d-]/.test(char))
            .join('');
        const firstValidCharIdx = withoutInvalidCharacters
            .split('')
            // Although _ and $ are valid first characters for classes, they are invalid first characters
            // for tag names. For a better import autocompletion experience, we therefore throw them out.
            .findIndex((char) => /[A-Za-z]/.test(char));
        const withoutLeadingInvalidCharacters = withoutInvalidCharacters.substr(firstValidCharIdx);
        const inPascalCase = pascalCase(withoutLeadingInvalidCharacters);
        const finalName = firstValidCharIdx === -1 ? `A${inPascalCase}` : inPascalCase;
        return `${finalName}${appendSuffix ? COMPONENT_SUFFIX : ''}`;
    } catch (error) {
        console.warn(`Failed to create a name for the component class from filename ${filename}`);
        return undefined;
    }
}
