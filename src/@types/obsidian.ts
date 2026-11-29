declare module "obsidian" {
  // Host hooks present in Obsidian 1.15.1 but absent from the public typings.
  interface ItemView {
    onTabMenu?(menu: Menu): void;
  }
  interface Scope {
    tabFocusContainerEl?: HTMLElement | null;
  }

  interface PluginManifest {
    readonly fundingUrl?: string | Record<string, string>;
  }

  // Inlined `Private<$X, typeof PRIVATE_KEY>`: an interface that only extends it is empty.
  interface App {
    readonly [PRIVATE_KEY]?: $App;
  }
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- `T` must stay declared to match the augmented class signature.
  interface SuggestModal<T> {
    readonly [PRIVATE_KEY]?: $SuggestModal;
  }
}

declare global {
  // In Obsidian's public typings (1.4.11) but absent from `@polyipseity/obsidian`
  // 1.8.7, which `tsconfig.json` maps `obsidian` to.
  interface HTMLElement {
    /**
     * @param listener - the callback to call when this node is inserted into the DOM.
     * @param once - if true, this will only fire once and then unhook itself.
     * @returns destroy - a function to remove the event handler to avoid memory leaks.
     */
    onNodeInserted(
      this: HTMLElement,
      listener: () => unknown,
      once?: boolean,
    ): () => void;
  }
}
import type {} from "obsidian";

declare const PRIVATE_KEY: unique symbol;
declare module "@polyipseity/obsidian-plugin-library" {
  interface PrivateKeys {
    readonly [PRIVATE_KEY]: never;
  }
}

export interface $App {
  readonly setAccentColor: (color?: string) => void;
}

export interface $SuggestModal {
  readonly selectActiveSuggestion: (evt: KeyboardEvent | MouseEvent) => void;
}
