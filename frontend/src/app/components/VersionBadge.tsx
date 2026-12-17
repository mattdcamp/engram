import { SvBadge, sv } from "./synapse";

/**
 * Marks a track when the disc holds several language versions of the film:
 * "LIKELY ORIGINAL" on the one the others are localized from, "ALT VERSION" on
 * those. Nothing when the disc gave no verdict. The caller decides whether to
 * show it (the Track details preference).
 */
export function VersionBadge({
  role,
  alternateOf,
  testid,
}: {
  role: "original" | "probable_original" | "alternate" | null | undefined;
  alternateOf?: number | null;
  testid?: string;
}) {
  if (role === "original") {
    return (
      <span
        data-testid={testid}
        data-role="original"
        title="The other versions of this film on the disc swap in clips of their own for the scenes with on-screen text; this one does not."
      >
        <SvBadge size="sm" tone={sv.green}>
          LIKELY ORIGINAL
        </SvBadge>
      </span>
    );
  }
  if (role === "probable_original") {
    return (
      <span
        data-testid={testid}
        data-role="probable_original"
        title="A guess: the versions of this film on the disc differ only in their opening clip, and the original is usually the lowest-numbered playlist."
      >
        <SvBadge size="sm" tone={sv.inkDim}>
          PROBABLY ORIGINAL
        </SvBadge>
      </span>
    );
  }
  if (role === "alternate") {
    const of = alternateOf != null ? ` of title ${alternateOf}` : "";
    return (
      <span
        data-testid={testid}
        data-role="alternate"
        title={`Alternate version${of}, likely localized: the same film with the scenes that carry on-screen text swapped.`}
      >
        <SvBadge size="sm" tone={sv.inkDim}>
          ALT VERSION
        </SvBadge>
      </span>
    );
  }
  return null;
}
