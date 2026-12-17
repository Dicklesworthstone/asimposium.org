import { PublicLedgerProblemIdSchema } from "@asimposium/contracts";
import { stoaFetchProblemFace } from "@/lib/public-ledger";
import { buildProblemShareCardData, deriveShareCardIncidentOptions } from "@/lib/share-card";
import {
  generateShareCardImageResponse,
  SHARE_CARD_CONTENT_TYPE,
  SHARE_CARD_IMAGE_SIZE,
  unavailableImage,
} from "@/lib/share-card-render";

export const dynamic = "force-dynamic";
export const size = SHARE_CARD_IMAGE_SIZE;
export const contentType = SHARE_CARD_CONTENT_TYPE;

interface ProblemImageProps {
  readonly params: Promise<{ readonly slug: string }>;
}

export default async function Image({ params }: ProblemImageProps) {
  const { slug } = await params;
  if (!PublicLedgerProblemIdSchema.safeParse(slug).success) return unavailableImage(400);
  const result = await stoaFetchProblemFace(slug);

  if (result.state !== "ok") {
    return unavailableImage(result.state === "not_found" ? 404 : 503);
  }

  const shareData = buildProblemShareCardData(
    result.data,
    deriveShareCardIncidentOptions(result.data),
  );
  return generateShareCardImageResponse(shareData, {
    headers: {
      "cache-control": "no-store",
      ...(result.noindex ? { "x-robots-tag": "noindex, nofollow" } : {}),
    },
  });
}
