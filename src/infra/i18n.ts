import i18next from "i18next";

// Shared with the replay worker and modules run directly by Node.
import translationBrazilian from "./i18nMessages/Brazilian.ts";
import translationChinese from "./i18nMessages/Chinese.ts";
import translationEnglish from "./i18nMessages/English.ts";
import translationJapanese from "./i18nMessages/Japanese.ts";
import translationTraditionalChinese from "./i18nMessages/TraditionalChinese.ts";
import { getLanguage, type Language } from "./language.ts";

const resources = {
  cn: translationChinese,
  tw: translationTraditionalChinese,
  en: translationEnglish,
  br: translationBrazilian,
  ja: translationJapanese,
} satisfies Record<Language, object>;

i18next
  .init({
    resources,
    // Workers receive the selected language with the replay request.
    lng: typeof window === "undefined" ? "cn" : getLanguage(),
    initImmediate: false,
  })
  .catch((error: unknown) =>
    console.error("Unable to initialize translations", error),
  );

export default i18next;
