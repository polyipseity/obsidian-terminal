declare module "i18next" {
  interface CustomTypeOptions {
    readonly defaultNS: typeof PluginLocales.DEFAULT_NAMESPACE;
    readonly resources: PluginLocales.Resources;
    readonly returnNull: typeof PluginLocales.RETURN_NULL;
    readonly returnEmptyString: typeof PluginLocales.RETURN_EMPTY_STRING;
  }
}
import type {} from "i18next";
import type { PluginLocales } from "../../assets/locales.js";
