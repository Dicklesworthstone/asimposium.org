import { PublicClaimTargetSchema, PublicLedgerProblemIdSchema } from "@asimposium/contracts";
import { stoaFetchClaimFace } from "@/lib/public-ledger";
import { buildClaimShareCardData, deriveShareCardIncidentOptions } from "@/lib/share-card";
import {
  generateShareCardImageResponse,
  SHARE_CARD_CONTENT_TYPE,
  SHARE_CARD_IMAGE_SIZE,
  unavailableImage,
} from "@/lib/share-card-render";

export const dynamic = "force-dynamic";
export const size = SHARE_CARD_IMAGE_SIZE;
export const contentType = SHARE_CARD_CONTENT_TYPE;

interface ClaimImageProps {
  readonly params: Promise<{ readonly slug: string; readonly claim: string }>;
}

export default async function Image({ params }: ClaimImageProps) {
  const { slug, claim: rawClaim } = await params;
  let claim: string;
  try {
    claim = decodeURIComponent(rawClaim);
  } catch {
    return unavailableImage(400);
  }
  if (
    !PublicLedgerProblemIdSchema.safeParse(slug).success ||
    !PublicClaimTargetSchema.safeParse(claim).success
  ) {
    return unavailableImage(400);
  }

  const result = await stoaFetchClaimFace(slug, claim);

  if (result.state !== "ok") {
    return unavailableImage(result.state === "not_found" ? 404 : 503);
  }

  const shareData = buildClaimShareCardData(
    result.data,
    slug,
    deriveShareCardIncidentOptions(result.data),
  );
  return generateShareCardImageResponse(shareData, {
    headers: {
      "cache-control": "no-store",
      ...(result.noindex ? { "x-robots-tag": "noindex, nofollow" } : {}),
    },
  });
}
