// Links the fixtures' node_modules (see `linkFixtures` in paths.mjs). Runs on install, so the
// fixtures can also be opened manually; run.mjs and lsp-dump.mjs link them again before each run.
import { linkFixtures } from './paths.mjs';

linkFixtures();
