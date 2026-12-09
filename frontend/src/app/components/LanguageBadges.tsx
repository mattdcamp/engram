import { SvBadge, sv } from "./synapse";

const languageNames = (() => {
  try {
    return new Intl.DisplayNames(["en"], { type: "language" });
  } catch {
    return null;
  }
})();

function languageName(code: string): string {
  try {
    return languageNames?.of(code) ?? code;
  } catch {
    return code;
  }
}

/**
 * One small box per audio language on the track ("EN", "FR"), in the order the
 * disc lists them, so a dubbed or foreign version stands out before it is
 * ripped. Nothing when the scan recorded no languages. The caller decides
 * whether to show it (the Track details preference).
 */
export function LanguageBadges({
  languages,
  testid,
}: {
  languages: string[] | undefined;
  testid?: string;
}) {
  if (!languages || languages.length === 0) return null;
  return (
    <span
      data-testid={testid}
      title={`Audio: ${languages.map(languageName).join(", ")}`}
      style={{ display: "inline-flex", gap: 3 }}
    >
      {languages.map((code) => (
        <SvBadge key={code} size="sm" tone={sv.inkDim}>
          {code.toUpperCase()}
        </SvBadge>
      ))}
    </span>
  );
}
