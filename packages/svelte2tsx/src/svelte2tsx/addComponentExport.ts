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

export interface AddComponentExportPara {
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
    usesNamedSlots: boolean;
    isSvelte5: boolean;
    hasTopLevelAwait: boolean;
    noSvelteComponentTyped?: boolean;
    /**
     * If true, emits JSDoc annotations for types in JS files instead of TypeScript syntax.
     */
    emitJsDoc?: boolean;
    spanMapGenerator?: SpanMapGenerator;
}

/**
 * A component class name suffix is necessary to prevent class name clashes
 * like reported in https://github.com/sveltejs/language-tools/issues/294
 */
export const COMPONENT_SUFFIX = '__SvelteComponent_';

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

function addGenericsComponentExport({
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
    usesNamedSlots,
    isSvelte5,
    noSvelteComponentTyped,
    hasTopLevelAwait,
    emitJsDoc,
    spanMapGenerator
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
    const className = fileName && classNameFromFilename(fileName, mode !== 'dts');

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
    const [PropsName] = addTypeExport(str, className, 'Props');
    const [EventsName] = addTypeExport(str, className, 'Events');
    const [SlotsName] = addTypeExport(str, className, 'Slots');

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
        const componentProps =
            !canHaveAnyProp && !exportedNames.uses$$Props && exportedNames.hasNoProps()
                ? '{}'
                : returnType('props');
        const propsWithSnippets = usesNamedSlots
            ? `${componentProps} & ${snippetProps(componentProps, returnType('slots'))}`
            : returnType('props');
        const propsType =
            !usesNamedSlots && !canHaveAnyProp && exportedNames.hasNoProps()
                ? `{${eventsSlotsType.join(', ')}}`
                : `${propsWithSnippets} & {${eventsSlotsType.join(', ')}}`;
        const bindingsType = `ReturnType<__sveltets_Render${generics.toReferencesAnyString()}['bindings']>`;

        // Sadly, due to a combination of requirements and TypeScript limitations, we need to always create both a legacy class component and function component type.
        // - Constraints: Need to support Svelte 4 class component types, therefore we need to use __sveltets_2_ensureComponent to transform function components to classes
        // - Limitations: TypeScript is not able to preserve generics during said transformation (i.e. there's no way to express keeping the generic etc)
        // TODO Svelte 6/7: Switch this around and not use new Component in svelte2tsx anymore, which means we can remove the legacy class component. We need something like _ensureFnComponent then.
        if (useTSSyntax) {
            statement +=
                `\ninterface $$IsomorphicComponent {\n` +
                `    new ${genericsDef}(options: import('svelte').ComponentConstructorOptions<${propsWithSnippets + (usesSlots ? '& {children?: any}' : '')}>): import('svelte').SvelteComponent<${propsWithSnippets}, ${returnType('events')}, ${returnType('slots')}> & { $$bindings?: ${returnType('bindings')} } & ${returnType('exports')};\n` +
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
                `(new ${genericsDef}(options: import('svelte').ComponentConstructorOptions<${propsWithSnippets + (usesSlots ? '& {children?: any}' : '')}>) => import('svelte').SvelteComponent<${propsWithSnippets}, ${returnType('events')}, ${returnType('slots')}> & { $$bindings?: ${returnType('bindings')} } & ${returnType('exports')}) & ` +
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
    usesNamedSlots,
    noSvelteComponentTyped,
    isSvelte5,
    hasTopLevelAwait,
    emitJsDoc,
    spanMapGenerator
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
    const className = fileName && classNameFromFilename(fileName, mode !== 'dts');
    const componentName = className || '$$Component';
    const componentHelper = usesNamedSlots
        ? '__sveltets_3_isomorphic_component_slots'
        : `__sveltets_2_isomorphic_component${usesSlots ? '_slots' : ''}`;

    let statement: string;
    if (mode === 'dts') {
        if (isSvelte5 && exportedNames.isRunesMode() && !usesSlots && !events.hasEvents()) {
            statement =
                `\n${awaitDeclaration}${doc}${defaultExportAnchor(spanMapGenerator, `const ${componentName}`)} = __sveltets_2_fn_component(${renderCall});\n` +
                `type ${componentName} = ReturnType<typeof ${componentName}>;\n` +
                `export default ${componentName};`;
        } else if (isSvelte5) {
            // Inline definitions from Svelte shims; else dts files will reference the globals which will be unresolved
            statement =
                `\ninterface $$__sveltets_2_IsomorphicComponent<Props extends Record<string, any> = any, Events extends Record<string, any> = any, Slots extends Record<string, any> = any, Exports = {}, Bindings = string> {
    new (options: import('svelte').ComponentConstructorOptions<Props>): import('svelte').SvelteComponent<Props, Events, Slots> & { $$bindings?: Bindings } & Exports;
    (internal: unknown, props: ${!usesNamedSlots && !canHaveAnyProp && exportedNames.hasNoProps() ? '{$$events?: Events, $$slots?: Slots}' : 'Props & {$$events?: Events, $$slots?: Slots}'}): Exports & { $set?: any, $on?: any };
    z_$$bindings?: Bindings;
}\n` +
                (usesSlots
                    ? `type $$__sveltets_2_PropsWithChildren<Props, Slots> = ${
                          usesNamedSlots
                              ? `(Props extends Record<string, never> ? {} : Props) &
    (Slots extends { default: any } ? { children?: any } : {}) &
    ${snippetProps('Props', 'Slots')}`
                              : `Props &
    (Slots extends { default: any }
        ? Props extends Record<string, never>
        ? any
        : { children?: any }
        : {})`
                      };
        declare function $$__sveltets_2_isomorphic_component_slots<
            Props extends Record<string, any>, Events extends Record<string, any>, Slots extends Record<string, any>, Exports extends Record<string, any>, Bindings extends string
        >(klass: {props: Props, events: Events, slots: Slots, exports?: Exports, bindings?: Bindings }): $$__sveltets_2_IsomorphicComponent<$$__sveltets_2_PropsWithChildren<Props, Slots>, Events, Slots, Exports, Bindings>;\n`
                    : `
declare function $$__sveltets_2_isomorphic_component<
    Props extends Record<string, any>, Events extends Record<string, any>, Slots extends Record<string, any>, Exports extends Record<string, any>, Bindings extends string
>(klass: {props: Props, events: Events, slots: Slots, exports?: Exports, bindings?: Bindings }): $$__sveltets_2_IsomorphicComponent<Props, Events, Slots, Exports, Bindings>;\n`) +
                `${awaitDeclaration}${doc}${defaultExportAnchor(spanMapGenerator, `const ${componentName}`)} = $$__sveltets_2_isomorphic_component${usesSlots ? '_slots' : ''}(${propDef});\n` +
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
            const [PropsName, PropsExport] = addTypeExport(str, className, 'Props');
            const [EventsName, EventsExport] = addTypeExport(str, className, 'Events');
            const [SlotsName, SlotsExport] = addTypeExport(str, className, 'Slots');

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
                `/** @typedef {typeof __propDef.props}  ${className}Props */\n` +
                `/** @typedef {typeof __propDef.events}  ${className}Events */\n` +
                `/** @typedef {typeof __propDef.slots}  ${className}Slots */\n` +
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
            if (exportedNames.isRunesMode() && !usesSlots && !events.hasEvents()) {
                statement =
                    `\n${awaitDeclaration}${doc}${useTypeScriptSyntax ? '' : 'export '}${defaultExportAnchor(spanMapGenerator, `const ${componentName}`)} = __sveltets_2_fn_component(${renderCall});\n` +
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
                    `\n${awaitDeclaration}${doc}${useTypeScriptSyntax ? '' : 'export '}${defaultExportAnchor(spanMapGenerator, `const ${componentName}`)} = ${componentHelper}(${propDef});\n` +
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

function snippetProps(props: string, slots: string) {
    // Distribute over prop variants: keyof a union only includes their shared keys.
    // Record<string, never> represents a component without authored props.
    const propKeys = `${props} extends infer P ? P extends Record<string, never> ? never : keyof P : never`;
    return `{ [K in Exclude<keyof ${slots}, 'default' | (${propKeys})>]?: import('svelte').Snippet<[${slots}[K]]> }`;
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
