import { commands, Disposable, ExtensionContext, extensions, window, workspace } from 'vscode';

export class TsPlugin implements Disposable {
    private enabled: boolean;
    private readonly configListener: Disposable;
    private readonly trustListener: Disposable;

    constructor(context: ExtensionContext) {
        this.enabled = TsPlugin.isEnabled();
        this.toggleTsPlugin(this.enabled);

        this.configListener = workspace.onDidChangeConfiguration(() => {
            const enabled = TsPlugin.isEnabled();
            if (enabled !== this.enabled) {
                this.enabled = enabled;
                this.toggleTsPlugin(this.enabled);
            }
        });
        this.trustListener = workspace.onDidGrantWorkspaceTrust(() => {
            this.enabled = TsPlugin.isEnabled();
            this.toggleTsPlugin(this.enabled);
        });
        context.subscriptions.push(this);
    }

    dispose() {
        this.configListener.dispose();
        this.trustListener.dispose();
        this.toggleTsPlugin(false);
    }

    static isEnabled(): boolean {
        return (
            workspace.isTrusted &&
            (workspace.getConfiguration('svelte').get<boolean>('enable-ts-plugin') ?? false)
        );
    }

    private async toggleTsPlugin(enable: boolean) {
        const extension = extensions.getExtension('vscode.typescript-language-features');

        if (!extension) {
            return;
        }

        // This somewhat semi-public command configures our TypeScript plugin.
        // The plugin itself is always present, but enabled/disabled depending on this config.
        // It is done this way because it allows us to toggle the plugin without restarting VS Code
        // and without having to do hacks like updating the extension's package.json.
        commands.executeCommand('_typescript.configurePlugin', 'typescript-svelte-plugin', {
            enable
        });
    }

    async askToEnable() {
        const shouldAsk = workspace
            .getConfiguration('svelte')
            .get<boolean>('ask-to-enable-ts-plugin');
        if (!workspace.isTrusted || this.enabled || !shouldAsk) {
            return;
        }

        const answers = ['Enable', 'Later', 'Do not show again'];
        const response = await window.showInformationMessage(
            'The Svelte for VS Code extension now contains a TypeScript plugin. ' +
                'Enabling it will provide intellisense for Svelte files from TS/JS files. ' +
                'Would you like to enable it? ' +
                'You can always enable/disable it later on through the extension settings.',
            ...answers
        );

        if (response === answers[0]) {
            workspace.getConfiguration('svelte').update('enable-ts-plugin', true, true);
        } else if (response === answers[2]) {
            workspace.getConfiguration('svelte').update('ask-to-enable-ts-plugin', false, true);
        }
    }
}
