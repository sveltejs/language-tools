import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { getPackageInfo } from '../../../../../src/importPackage';
import { deprecatedEventDirectives } from '../../../typescript/test-utils';

const { major } = getPackageInfo('svelte', __dirname).version;
export const contentMapperExpected = 'expected_tsgo_content_mapper.json';
export const deprecatedEventsOverride = 'expected_tsgo_content_mapper_deprecated_events.json';

export function expectedFiles(dir: string) {
    const events = join(dir, 'expected_tsgo_deprecated_events.json');
    if (deprecatedEventDirectives && existsSync(events)) {
        return { shared: events, override: join(dir, deprecatedEventsOverride) };
    }

    const shared =
        [
            join(dir, `expected_tsgo_svelte_${major}.json`),
            join(dir, `expected_svelte_${major}.json`),
            join(dir, 'expected_tsgo.json')
        ].find(existsSync) ?? join(dir, 'expectedv2.json');
    return { shared, override: join(dir, contentMapperExpected) };
}
